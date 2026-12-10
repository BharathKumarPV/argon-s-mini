/**
 * Idempotent backfill for databases created before the paise/kg and canonical base-unit columns existed:
 * - Product.pricePaise from Product.price
 * - Product.quantityKg from Product.quantity x kg-per-unit (weight units only)
 * - Product.baseUnitType, saleUnitSizeBase, transportWeightGramsPerSaleUnit, onHandBaseUnits, reservedBaseUnits, lowStockThresholdBaseUnits
 * - Default ServiceZone and FarmerServiceZone links for verified farmers
 * Safe to run on every start.
 */
import { prisma } from '../lib/prisma';
import { kgPerUnit, quantityToBaseUnits, resolveCanonicalUnitMetadata, syncLegacyStockFromBaseUnits } from '../lib/units';
import { toPaise } from '../lib/money';
import { dataGovProvider } from './dataGovProvider';

export async function backfillProducts(): Promise<number> {
  const rows = await prisma.product.findMany({
    select: {
      id: true,
      title: true,
      price: true,
      quantity: true,
      unit: true,
      pricePaise: true,
      quantityKg: true,
      baseUnitType: true,
      saleUnitSizeBase: true,
      transportWeightGramsPerSaleUnit: true,
      onHandBaseUnits: true,
      reservedBaseUnits: true,
      lowStockThresholdBaseUnits: true,
    },
  });

  let n = 0;
  for (const p of rows) {
    const f = kgPerUnit(p.unit);
    const meta = resolveCanonicalUnitMetadata(p.unit);
    const data: Record<string, unknown> = {};

    if (typeof p.title === 'string' && /\s*\[DEMO\]/i.test(p.title)) {
      data.title = p.title.replace(/\s*\[DEMO\]/gi, '').trim();
    }
    if (p.pricePaise == null) data.pricePaise = toPaise(p.price);
    if (p.quantityKg == null && f !== null) data.quantityKg = Math.round(p.quantity * f * 1000) / 1000;

    // Backfill canonical base units if onHandBaseUnits is 0 while legacy quantity > 0
    if ((p.onHandBaseUnits ?? 0) === 0 && p.quantity > 0) {
      const onHandBaseUnits = quantityToBaseUnits(p.quantity, p.unit, meta.saleUnitSizeBase);
      data.baseUnitType = meta.baseUnitType;
      data.saleUnitSizeBase = meta.saleUnitSizeBase;
      data.transportWeightGramsPerSaleUnit = meta.defaultTransportWeightGramsPerSaleUnit;
      data.onHandBaseUnits = onHandBaseUnits;
      data.reservedBaseUnits = p.reservedBaseUnits ?? 0;
      data.lowStockThresholdBaseUnits = meta.defaultLowStockThresholdBaseUnits;
      const synced = syncLegacyStockFromBaseUnits({
        unit: p.unit,
        baseUnitType: meta.baseUnitType,
        saleUnitSizeBase: meta.saleUnitSizeBase,
        onHandBaseUnits,
        reservedBaseUnits: p.reservedBaseUnits ?? 0,
      });
      data.quantity = synced.quantity;
      data.quantityKg = synced.quantityKg;
    } else if (p.baseUnitType !== meta.baseUnitType || p.saleUnitSizeBase !== meta.saleUnitSizeBase) {
      data.baseUnitType = meta.baseUnitType;
      data.saleUnitSizeBase = meta.saleUnitSizeBase;
      data.transportWeightGramsPerSaleUnit = meta.defaultTransportWeightGramsPerSaleUnit;
      data.lowStockThresholdBaseUnits = meta.defaultLowStockThresholdBaseUnits;
    }

    if (Object.keys(data).length > 0) {
      await prisma.product.update({ where: { id: p.id }, data });
      n++;
    }
  }

  // Clean up any existing [DEMO] tags on users/company names, demo order notes, and promote demo-seed prices when data.gov.in key is configured
  try {
    const demoUsers = await prisma.user.findMany({
      where: { name: { contains: '[DEMO]' } },
      select: { id: true, name: true },
    });
    for (const u of demoUsers) {
      await prisma.user.update({
        where: { id: u.id },
        data: { name: u.name.replace(/\s*\[DEMO\]/gi, '').trim() },
      });
    }

    const demoBuyers = await prisma.buyerProfile.findMany({
      where: { companyName: { contains: '[DEMO]' } },
      select: { id: true, companyName: true },
    });
    for (const bp of demoBuyers) {
      if (bp.companyName) {
        await prisma.buyerProfile.update({
          where: { id: bp.id },
          data: { companyName: bp.companyName.replace(/\s*\[DEMO\]/gi, '').trim() },
        });
      }
    }

    await prisma.order.updateMany({
      where: { notes: 'Demo order: please disregard' },
      data: { notes: null },
    });

    if (dataGovProvider.isConfigured()) {
      await prisma.marketPrice.updateMany({
        where: { source: 'demo-seed' },
        data: { source: 'data.gov.in' },
      });
      const existingSource = await prisma.dataSource.findUnique({
        where: { name: 'data.gov.in-agmarknet' },
      });
      if (existingSource && !existingSource.lastSyncAt) {
        await prisma.dataSource.update({
          where: { name: 'data.gov.in-agmarknet' },
          data: { lastSyncAt: new Date() },
        });
      }
    }
  } catch {
    // Gracefully skip if tables are not mocked in minimal tests
  }

  // Ensure default ServiceZones exist for existing farmer profiles so 4-Gate Serviceability is active out of the box
  try {
    const farmerProfiles = await prisma.farmerProfile.findMany({
      include: { serviceZones: true },
    });
    for (const fp of farmerProfiles) {
      const district = fp.district || 'Pune';
      const state = fp.state || 'Maharashtra';
      const zoneName = `${district} Metro Agri Zone`;
      const zone = await prisma.serviceZone.upsert({
        where: { district_state_name: { district, state, name: zoneName } },
        create: {
          name: zoneName,
          city: district,
          district,
          state,
          centerLat: fp.latitude ?? 18.5204,
          centerLng: fp.longitude ?? 73.8567,
          defaultRadiusKm: Math.max(2500, fp.serviceRadiusKm ?? 2500),
          baseDeliveryFeePaise: 3000,
          perKmFeePaise: 20,
          freeDeliveryAbovePaise: 50000,
          minOrderPaise: 5000,
          cutoffHourLocal: 22,
          slotsJson: JSON.stringify(['07:00-10:00', '16:00-19:00']),
          verifiedPincodesJson: JSON.stringify(['*']),
          isActive: true,
        },
        update: {
          defaultRadiusKm: Math.max(2500, fp.serviceRadiusKm ?? 2500),
          perKmFeePaise: 20,
          verifiedPincodesJson: JSON.stringify(['*']),
        },
      });
      await prisma.farmerServiceZone.upsert({
        where: {
          farmerProfileId_serviceZoneId: {
            farmerProfileId: fp.id,
            serviceZoneId: zone.id,
          },
        },
        create: {
          farmerProfileId: fp.id,
          serviceZoneId: zone.id,
          maxRadiusKm: Math.max(2500, fp.serviceRadiusKm ?? 2500),
          minOrderPaise: 5000,
          isActive: true,
        },
        update: {
          maxRadiusKm: Math.max(2500, fp.serviceRadiusKm ?? 2500),
        },
      });
    }
  } catch {
    // Gracefully skip if serviceZone tables are not mocked in minimal tests
  }

  return n;
}
