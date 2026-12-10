import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, optionalAuth, AuthRequest } from '../middleware/auth';
import { requireFarmer } from '../middleware/roles';
import {
  canonicalUnit,
  isWeightUnit,
  kgPerUnit,
  quantityToBaseUnits,
  resolveCanonicalUnitMetadata,
  syncLegacyStockFromBaseUnits,
  toKg,
} from '../lib/units';
import { toPaise } from '../lib/money';
import { resolveLocation, isValidLatLng } from '../lib/geo';
import { HttpError } from '../lib/httpError';
import { round3 } from '../services/quantity';
import { ratingsFor } from '../services/ratings';
import { findLocalMandiPrice, buildPriceComparison } from '../services/marketReference';
import { computeOffers } from '../services/offers';
import { assertUnitChangeAllowed, computeProductStockSnapshot } from '../services/inventoryService';

const router = Router();

const UnitSchema = z
  .string()
  .refine(
    (u) => canonicalUnit(u) !== null,
    'Unsupported unit (use KG, Quintal, Tonne, Box, Dozen, Piece, Liter, 500ml or 250ml)'
  )
  .transform((u) => canonicalUnit(u) as string);

export const ProductSchema = z.object({
  commodityId: z.string().min(1),
  title: z.string().min(3).max(120),
  description: z.string().max(1000).optional(),
  quantity: z.number().positive(),
  unit: UnitSchema.default('Quintal'),
  price: z.number().positive(),
  images: z.array(z.string()).max(10).optional(),
  location: z.string().min(2).max(200),
  saleUnitSizeBase: z.number().int().positive().optional(),
  transportWeightGramsPerSaleUnit: z.number().int().positive().optional(),
  lowStockThresholdBaseUnits: z.number().int().nonnegative().optional(),
  minOrderSaleUnits: z.number().int().positive().optional(),
  maxOrderSaleUnits: z.number().int().positive().optional(),
  stepSaleUnits: z.number().int().positive().optional(),
  gstRateBps: z.number().int().min(0).max(2800).optional(),
  organicCertified: z.boolean().optional(),
  gradeLabel: z.string().max(40).optional(),
  harvestDate: z.string().optional(),
  shelfLifeDays: z.number().int().positive().optional(),
});

/** Whitelist for PATCH: farmerId / isDemo / commodityId are never accepted. */
export const ProductUpdateSchema = ProductSchema.pick({
  title: true,
  description: true,
  quantity: true,
  unit: true,
  price: true,
  images: true,
  location: true,
  saleUnitSizeBase: true,
  transportWeightGramsPerSaleUnit: true,
  lowStockThresholdBaseUnits: true,
  minOrderSaleUnits: true,
  maxOrderSaleUnits: true,
  stepSaleUnits: true,
  gstRateBps: true,
  organicCertified: true,
  gradeLabel: true,
  harvestDate: true,
  shelfLifeDays: true,
})
  .partial()
  .extend({
    isActive: z.boolean().optional(),
    baseUnitType: z.enum(['GRAM', 'PIECE', 'MILLILITER']).optional(),
    onHandBaseUnits: z.number().int().nonnegative().optional(),
  });

const CATEGORY_ALIASES: Record<string, string> = {
  VEGETABLE: 'VEGETABLE',
  VEGETABLES: 'VEGETABLE',
  FRUIT: 'FRUIT',
  FRUITS: 'FRUIT',
  GRAIN: 'GRAIN',
  GRAINS: 'GRAIN',
  CEREAL: 'GRAIN',
  CEREALS: 'GRAIN',
  PULSE: 'PULSE',
  PULSES: 'PULSE',
  SPICE: 'SPICE',
  SPICES: 'SPICE',
  OILSEED: 'OILSEED',
  OILSEEDS: 'OILSEED',
  FIBRE: 'FIBRE',
  DAIRY: 'DAIRY',
  OTHER: 'OTHER',
};

function normalizeCategoryFilter(raw: string): string {
  const upper = raw.trim().toUpperCase();
  return CATEGORY_ALIASES[upper] ?? upper;
}

function withDerived<
  T extends {
    id: string;
    price: number;
    unit: string;
    quantity: number;
    quantityKg?: number | null;
    baseUnitType?: string | null;
    saleUnitSizeBase?: number | null;
    transportWeightGramsPerSaleUnit?: number | null;
    onHandBaseUnits?: number | null;
    reservedBaseUnits?: number | null;
    lowStockThresholdBaseUnits?: number | null;
  }
>(p: T) {
  const f = kgPerUnit(p.unit);
  const stockSnap = computeProductStockSnapshot(p);
  return {
    ...p,
    quantity: stockSnap.quantity,
    quantityKg: stockSnap.quantityKg,
    baseUnitType: stockSnap.baseUnitType,
    saleUnitSizeBase: stockSnap.saleUnitSizeBase,
    transportWeightGramsPerSaleUnit: stockSnap.transportWeightGramsPerSaleUnit,
    onHandBaseUnits: stockSnap.onHandBaseUnits,
    reservedBaseUnits: stockSnap.reservedBaseUnits,
    availableBaseUnits: stockSnap.availableBaseUnits,
    lowStockThresholdBaseUnits: stockSnap.lowStockThresholdBaseUnits,
    isLowStock: stockSnap.isLowStock,
    isOutOfStock: stockSnap.isOutOfStock,
    pricePerKg: f === null ? null : Math.round((p.price / f) * 100) / 100,
  };
}

// GET /api/marketplace/products
router.get('/products', optionalAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  const {
    commodity,
    category,
    state,
    search,
    minPrice,
    maxPrice,
    inStockOnly,
    sort = 'newest',
    page = '1',
    limit = '20',
    farmerOnly,
  } = req.query;

  const pageNum = Math.max(1, parseInt(String(page)) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(String(limit)) || 20));
  const skip = (pageNum - 1) * limitNum;

  const where: Record<string, unknown> = { isActive: true };

  if (farmerOnly === 'true') {
    if (!req.user) {
      res.status(401).json({ error: 'Sign in to view your own listings' });
      return;
    }
    where.farmerId = req.user.id;
  }

  // PHASE 0 BUG FIX: Support both ?category=VEGETABLE and ?commodity=VEGETABLE matching commodity.category
  if (category) {
    const normCat = normalizeCategoryFilter(String(category));
    where.commodity = {
      category: { contains: normCat },
    };
  } else if (commodity) {
    const rawComm = String(commodity).trim();
    const normCat = normalizeCategoryFilter(rawComm);
    where.commodity = {
      OR: [
        { name: { contains: rawComm } },
        { normalizedName: { contains: rawComm.toLowerCase().replace(/\s+/g, '_') } },
        { category: { contains: normCat } },
      ],
    };
  }

  if (state) where.location = { contains: String(state) };
  if (search) {
    where.OR = [
      { title: { contains: String(search) } },
      { description: { contains: String(search) } },
      { location: { contains: String(search) } },
    ];
  }

  if (minPrice !== undefined || maxPrice !== undefined) {
    const priceCond: Record<string, number> = {};
    if (minPrice !== undefined && !Number.isNaN(Number(minPrice))) priceCond.gte = Number(minPrice);
    if (maxPrice !== undefined && !Number.isNaN(Number(maxPrice))) priceCond.lte = Number(maxPrice);
    if (Object.keys(priceCond).length > 0) where.price = priceCond;
  }

  if (inStockOnly === 'true') {
    where.quantity = { gt: 0 };
  }

  let orderBy: Record<string, 'asc' | 'desc'> = { createdAt: 'desc' };
  const sortStr = String(sort);
  if (sortStr === 'price_asc') orderBy = { price: 'asc' };
  else if (sortStr === 'price_desc') orderBy = { price: 'desc' };

  const [products, total] = await Promise.all([
    prisma.product.findMany({
      where,
      skip,
      take: limitNum,
      orderBy,
      include: {
        commodity: { select: { id: true, name: true, category: true, unit: true } },
        farmer: { select: { id: true, name: true } },
        _count: { select: { favorites: true } },
      },
    }),
    prisma.product.count({ where }),
  ]);

  const ratings = await ratingsFor([...new Set(products.map((p: (typeof products)[number]) => p.farmerId))] as string[]);
  let enriched = products.map((p: (typeof products)[number]) => ({
    ...withDerived(p),
    farmerRating: ratings[p.farmerId],
  }));

  if (sortStr === 'rating') {
    enriched = [...enriched].sort(
      (a, b) => (b.farmerRating?.avg ?? 0) - (a.farmerRating?.avg ?? 0)
    );
  }

  res.json({
    data: enriched,
    pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
  });
});

const OffersQuery = z.object({
  commodityId: z.string().min(1),
  qtyKg: z.coerce.number().positive().max(1_000_000),
  buyerLat: z.coerce.number().optional(),
  buyerLng: z.coerce.number().optional(),
  state: z.string().optional(),
  district: z.string().optional(),
  radiusKm: z.coerce.number().positive().max(5000).optional(),
  fulfilment: z.enum(['SINGLE', 'BATCH']).optional(),
  lastMile: z.enum(['DOORSTEP', 'COMMUNITY_DROP']).optional(),
  referencePricePerKg: z.coerce.number().positive().optional(),
});

// GET /api/marketplace/offers?commodityId=&qtyKg=&buyerLat=&buyerLng=&radiusKm=
router.get('/offers', optionalAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = OffersQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const q = parsed.data;

  let state = q.state ?? null;
  let district = q.district ?? null;
  let profile: { state?: string | null; district?: string | null; latitude?: number | null; longitude?: number | null } | null = null;
  if (req.user && !(q.buyerLat !== undefined && q.buyerLng !== undefined && q.state && q.district)) {
    profile = await prisma.buyerProfile.findUnique({ where: { userId: req.user.id } });
    state = state ?? profile?.state ?? null;
    district = district ?? profile?.district ?? null;
  }

  let buyerLoc = null as ReturnType<typeof resolveLocation>;
  if (q.buyerLat !== undefined || q.buyerLng !== undefined) {
    if (!isValidLatLng(q.buyerLat, q.buyerLng)) {
      res.status(400).json({ error: 'buyerLat and buyerLng must both be valid coordinates' });
      return;
    }
    buyerLoc = { lat: q.buyerLat as number, lng: q.buyerLng as number, source: 'coordinates' };
  } else {
    buyerLoc = resolveLocation({ latitude: profile?.latitude, longitude: profile?.longitude, state, district });
  }
  if (!buyerLoc) {
    res.status(400).json({
      error: 'Buyer location required: pass buyerLat & buyerLng, or state & district, or sign in with a saved location.',
      code: 'LOCATION_REQUIRED',
    });
    return;
  }

  const commodity = await prisma.commodity.findUnique({ where: { id: q.commodityId }, select: { id: true, name: true } });
  if (!commodity) {
    res.status(404).json({ error: 'Commodity not found' });
    return;
  }

  const result = await computeOffers({
    commodityId: q.commodityId,
    qtyKg: q.qtyKg,
    buyerLoc,
    buyerState: state,
    buyerDistrict: district,
    radiusKm: q.radiusKm,
    fulfilment: q.fulfilment,
    lastMile: q.lastMile,
    referencePricePerKg: q.referencePricePerKg,
  });
  res.json({
    commodity,
    qtyKg: q.qtyKg,
    buyerLocationSource: buyerLoc.source,
    rankedBy: 'landed all-in price per kg (not listing price)',
    ...result,
  });
});

// GET /api/marketplace/farmers/:id
router.get('/farmers/:id', async (req, res: Response): Promise<void> => {
  const farmer = await prisma.user.findFirst({
    where: { id: req.params.id, role: 'FARMER', isActive: true },
    select: {
      id: true,
      name: true,
      createdAt: true,
      farmerProfile: { select: { village: true, district: true, state: true, bio: true } },
    },
  });
  if (!farmer) {
    res.status(404).json({ error: 'Farmer not found' });
    return;
  }
  const [ratings, reviews, products] = await Promise.all([
    ratingsFor([farmer.id]),
    prisma.review.findMany({
      where: { revieweeId: farmer.id },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, rating: true, comment: true, createdAt: true, reviewer: { select: { name: true } } },
    }),
    prisma.product.findMany({
      where: { farmerId: farmer.id, isActive: true },
      orderBy: { createdAt: 'desc' },
      include: {
        commodity: { select: { id: true, name: true, category: true, unit: true } },
        farmer: { select: { id: true, name: true } },
      },
    }),
  ]);
  res.json({
    farmer,
    rating: ratings[farmer.id],
    reviews: reviews.map((r: (typeof reviews)[number]) => ({ ...r, reviewer: { name: String(r.reviewer.name).split(' ')[0] } })),
    products: products.map(withDerived),
  });
});

// GET /api/marketplace/products/:id
router.get('/products/:id', optionalAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  const product = await prisma.product.findUnique({
    where: { id: req.params.id },
    include: {
      commodity: { select: { id: true, name: true, category: true, unit: true } },
      farmer: {
        select: { id: true, name: true, farmerProfile: { select: { village: true, district: true, state: true } } },
      },
      _count: { select: { favorites: true } },
    },
  });

  if (!product) {
    res.status(404).json({ error: 'Product not found' });
    return;
  }

  let buyerPlace: { state?: string | null; district?: string | null } = {
    state: typeof req.query.state === 'string' ? req.query.state : null,
    district: typeof req.query.district === 'string' ? req.query.district : null,
  };
  if (!buyerPlace.state && !buyerPlace.district && req.user) {
    const bp = await prisma.buyerProfile.findUnique({ where: { userId: req.user.id } });
    if (bp) buyerPlace = { state: bp.state, district: bp.district };
  }

  const found = await findLocalMandiPrice(product.commodityId, buyerPlace, product.farmer.farmerProfile ?? undefined);
  const priceComparison = buildPriceComparison({ price: product.price, unit: product.unit }, found);
  const ratings = await ratingsFor([product.farmerId]);

  res.json({
    product: withDerived(product),
    farmerRating: ratings[product.farmerId],
    priceComparison,
    latestMarketPrice: found?.price ?? null,
  });
});

// POST /api/marketplace/products - create product (farmer only)
router.post('/products', authenticate, requireFarmer, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = ProductSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }

  const {
    images,
    saleUnitSizeBase,
    transportWeightGramsPerSaleUnit,
    lowStockThresholdBaseUnits,
    harvestDate,
    ...data
  } = parsed.data;
  const commodity = await prisma.commodity.findUnique({ where: { id: data.commodityId }, select: { id: true } });
  if (!commodity) {
    res.status(400).json({ error: 'Unknown commodity' });
    return;
  }

  const unitMeta = resolveCanonicalUnitMetadata(data.unit, {
    saleUnitSizeBase,
    transportWeightGramsPerSaleUnit,
    lowStockThresholdBaseUnits,
  });
  const onHandBaseUnits = quantityToBaseUnits(data.quantity, data.unit, unitMeta.saleUnitSizeBase);
  const synced = syncLegacyStockFromBaseUnits({
    unit: data.unit,
    baseUnitType: unitMeta.baseUnitType,
    saleUnitSizeBase: unitMeta.saleUnitSizeBase,
    onHandBaseUnits,
    reservedBaseUnits: 0,
  });
  const kg = toKg(data.quantity, data.unit);

  const product = await prisma.product.create({
    data: {
      ...data,
      quantity: synced.quantity,
      pricePaise: toPaise(data.price),
      quantityKg: synced.quantityKg ?? (kg === null ? null : round3(kg)),
      baseUnitType: unitMeta.baseUnitType,
      saleUnitSizeBase: unitMeta.saleUnitSizeBase,
      transportWeightGramsPerSaleUnit: unitMeta.defaultTransportWeightGramsPerSaleUnit,
      onHandBaseUnits,
      reservedBaseUnits: 0,
      lowStockThresholdBaseUnits: unitMeta.defaultLowStockThresholdBaseUnits,
      version: 1,
      hasTransactions: false,
      ...(harvestDate ? { harvestDate: new Date(harvestDate) } : {}),
      images: images ? JSON.stringify(images) : null,
      farmerId: req.user!.id,
      isDemo: false,
    },
    include: { commodity: { select: { id: true, name: true } } },
  });

  if (prisma.inventoryLedger?.create) {
    await prisma.inventoryLedger
      .create({
        data: {
          productId: product.id,
          eventType: 'INITIAL_STOCK',
          deltaOnHandBase: onHandBaseUnits,
          deltaReservedBase: 0,
          balanceOnHandBase: onHandBaseUnits,
          balanceReservedBase: 0,
          actorId: req.user!.id,
          note: `Initial listing stock: ${data.quantity} ${data.unit}`,
        },
      })
      .catch(() => undefined);
  }

  res.status(201).json({ product: withDerived(product) });
});

// PATCH /api/marketplace/products/:id
router.patch('/products/:id', authenticate, requireFarmer, async (req: AuthRequest, res: Response): Promise<void> => {
  const product = await prisma.product.findUnique({ where: { id: req.params.id } });
  if (!product) {
    res.status(404).json({ error: 'Product not found' });
    return;
  }
  if (product.farmerId !== req.user!.id && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Not authorized to update this product' });
    return;
  }

  // Fast reject if client explicitly attempts to change baseUnitType or saleUnitSizeBase after transactions exist
  const rawBody = (req.body ?? {}) as Record<string, unknown>;
  try {
    await assertUnitChangeAllowed(prisma, product, {
      unit: typeof rawBody.unit === 'string' ? (canonicalUnit(rawBody.unit) ?? rawBody.unit) : undefined,
      baseUnitType: typeof rawBody.baseUnitType === 'string' ? rawBody.baseUnitType : undefined,
      saleUnitSizeBase: typeof rawBody.saleUnitSizeBase === 'number' ? rawBody.saleUnitSizeBase : undefined,
    });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  const parsed = ProductUpdateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;
  if (Object.keys(d).length === 0) {
    res.status(400).json({
      error: 'No updatable fields supplied (allowed: title, description, quantity, unit, price, images, location, isActive)',
    });
    return;
  }
  if (d.unit !== undefined && d.unit !== product.unit && (d.quantity === undefined || d.price === undefined)) {
    res.status(400).json({ error: 'Changing the unit also requires quantity and price in the new unit' });
    return;
  }

  try {
    await assertUnitChangeAllowed(prisma, product, {
      unit: d.unit,
      baseUnitType: d.baseUnitType,
      saleUnitSizeBase: d.saleUnitSizeBase,
    });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  const { images, harvestDate, onHandBaseUnits: explicitOnHand, ...rest } = d;
  const data: Record<string, unknown> = { ...rest };
  if (images !== undefined) data.images = JSON.stringify(images);
  if (harvestDate !== undefined) data.harvestDate = new Date(harvestDate);
  if (d.price !== undefined) data.pricePaise = toPaise(d.price);

  const snap = computeProductStockSnapshot(product);
  const nextUnit = d.unit ?? product.unit;
  const unitMeta = resolveCanonicalUnitMetadata(nextUnit, {
    saleUnitSizeBase: d.saleUnitSizeBase ?? snap.saleUnitSizeBase,
    transportWeightGramsPerSaleUnit: d.transportWeightGramsPerSaleUnit ?? snap.transportWeightGramsPerSaleUnit,
    lowStockThresholdBaseUnits: d.lowStockThresholdBaseUnits ?? snap.lowStockThresholdBaseUnits,
  });

  if (d.quantity !== undefined || d.unit !== undefined || explicitOnHand !== undefined || d.saleUnitSizeBase !== undefined) {
    const requestedOnHandBaseUnits =
      explicitOnHand !== undefined
        ? explicitOnHand
        : quantityToBaseUnits(d.quantity ?? product.quantity, nextUnit, unitMeta.saleUnitSizeBase);

    // Reserved Stock Floor Guard: cannot reduce onHandBaseUnits below active reservedBaseUnits
    if (requestedOnHandBaseUnits < snap.reservedBaseUnits) {
      res.status(409).json({
        error: `Cannot reduce stock below active customer reservations (${snap.reservedBaseUnits} ${unitMeta.baseUnitType.toLowerCase()} currently reserved).`,
        code: 'CANNOT_REDUCE_BELOW_RESERVED',
        reservedBaseUnits: snap.reservedBaseUnits,
        requestedOnHandBaseUnits,
      });
      return;
    }

    const synced = syncLegacyStockFromBaseUnits({
      unit: nextUnit,
      baseUnitType: unitMeta.baseUnitType,
      saleUnitSizeBase: unitMeta.saleUnitSizeBase,
      onHandBaseUnits: requestedOnHandBaseUnits,
      reservedBaseUnits: snap.reservedBaseUnits,
    });

    data.baseUnitType = unitMeta.baseUnitType;
    data.saleUnitSizeBase = unitMeta.saleUnitSizeBase;
    data.transportWeightGramsPerSaleUnit = unitMeta.defaultTransportWeightGramsPerSaleUnit;
    data.lowStockThresholdBaseUnits = unitMeta.defaultLowStockThresholdBaseUnits;
    data.onHandBaseUnits = requestedOnHandBaseUnits;
    data.quantity = synced.quantity;
    data.quantityKg =
      synced.quantityKg ?? (isWeightUnit(nextUnit) ? round3(toKg(synced.quantity, nextUnit) as number) : null);
    data.version = (product.version ?? 1) + 1;

    const deltaOnHand = requestedOnHandBaseUnits - snap.onHandBaseUnits;
    if (deltaOnHand !== 0 && prisma.inventoryLedger?.create) {
      await prisma.inventoryLedger
        .create({
          data: {
            productId: product.id,
            eventType: 'FARMER_ADJUST',
            deltaOnHandBase: deltaOnHand,
            deltaReservedBase: 0,
            balanceOnHandBase: requestedOnHandBaseUnits,
            balanceReservedBase: snap.reservedBaseUnits,
            actorId: req.user!.id,
            note: `Farmer adjusted stock to ${requestedOnHandBaseUnits} ${unitMeta.baseUnitType}`,
          },
        })
        .catch(() => undefined);
    }
  }

  const updated = await prisma.product.update({ where: { id: req.params.id }, data });
  res.json({ product: withDerived(updated) });
});

// DELETE /api/marketplace/products/:id
router.delete('/products/:id', authenticate, requireFarmer, async (req: AuthRequest, res: Response): Promise<void> => {
  const product = await prisma.product.findUnique({ where: { id: req.params.id } });
  if (!product) {
    res.status(404).json({ error: 'Product not found' });
    return;
  }
  if (product.farmerId !== req.user!.id && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Not authorized' });
    return;
  }
  await prisma.product.update({ where: { id: req.params.id }, data: { isActive: false } });
  res.json({ success: true });
});

// POST /api/marketplace/products/:id/favorite
router.post('/products/:id/favorite', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const product = await prisma.product.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!product) {
    res.status(404).json({ error: 'Product not found' });
    return;
  }
  const existing = await prisma.favorite.findUnique({
    where: { userId_productId: { userId: req.user!.id, productId: req.params.id } },
  });
  if (existing) {
    await prisma.favorite.delete({ where: { id: existing.id } });
    res.json({ favorited: false });
  } else {
    await prisma.favorite.create({ data: { userId: req.user!.id, productId: req.params.id } });
    res.json({ favorited: true });
  }
});

export default router;
