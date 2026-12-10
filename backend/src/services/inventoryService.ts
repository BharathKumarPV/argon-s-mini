/**
 * Canonical Integer Base-Unit Inventory & Atomic FarmerDailyCapacity Engine (Revision 2.1).
 *
 * Global Deterministic Lock Ordering:
 *   Level 1: OrderGroup (by id)
 *   Level 2: Order (sorted by order.id ASC)
 *   Level 3: OrderItem & InventoryReservation (sorted by id ASC)
 *   Level 4: Product (sorted by productId ASC)
 *   Level 5: FarmerDailyCapacity (sorted by farmerId ASC, serviceZoneId ASC, serviceDate ASC)
 *   Level 6: Payment -> PaymentAttempt -> OrderPaymentAllocation -> Refund
 */
import { HttpError } from '../lib/httpError';
import {
  BaseUnitType,
  resolveCanonicalUnitMetadata,
  syncLegacyStockFromBaseUnits,
} from '../lib/units';
import type { Db } from '../lib/dbTypes';

type Tx = Db;

export interface ProductStockSnapshot {
  id: string;
  unit: string;
  baseUnitType: BaseUnitType;
  saleUnitSizeBase: number;
  transportWeightGramsPerSaleUnit: number;
  onHandBaseUnits: number;
  reservedBaseUnits: number;
  availableBaseUnits: number;
  lowStockThresholdBaseUnits: number;
  isLowStock: boolean;
  isOutOfStock: boolean;
  quantity: number;
  quantityKg: number | null;
}

export function computeProductStockSnapshot(product: {
  id: string;
  unit: string;
  baseUnitType?: string | null;
  saleUnitSizeBase?: number | null;
  transportWeightGramsPerSaleUnit?: number | null;
  onHandBaseUnits?: number | null;
  reservedBaseUnits?: number | null;
  lowStockThresholdBaseUnits?: number | null;
  quantity: number;
  quantityKg?: number | null;
}): ProductStockSnapshot {
  const meta = resolveCanonicalUnitMetadata(product.unit, {
    saleUnitSizeBase: product.saleUnitSizeBase ?? undefined,
    transportWeightGramsPerSaleUnit: product.transportWeightGramsPerSaleUnit ?? undefined,
    lowStockThresholdBaseUnits: product.lowStockThresholdBaseUnits ?? undefined,
  });

  const onHandBaseUnits =
    product.onHandBaseUnits != null && (product.onHandBaseUnits > 0 || product.quantity === 0)
      ? Math.max(0, Math.round(product.onHandBaseUnits))
      : Math.max(0, Math.round(product.quantity * meta.saleUnitSizeBase));
  const reservedBaseUnits = Math.max(0, Math.round(product.reservedBaseUnits ?? 0));
  const synced = syncLegacyStockFromBaseUnits({
    unit: product.unit,
    baseUnitType: meta.baseUnitType,
    saleUnitSizeBase: meta.saleUnitSizeBase,
    onHandBaseUnits,
    reservedBaseUnits,
  });

  return {
    id: product.id,
    unit: product.unit,
    baseUnitType: meta.baseUnitType,
    saleUnitSizeBase: meta.saleUnitSizeBase,
    transportWeightGramsPerSaleUnit: meta.defaultTransportWeightGramsPerSaleUnit,
    onHandBaseUnits,
    reservedBaseUnits,
    availableBaseUnits: synced.availableBaseUnits,
    lowStockThresholdBaseUnits: meta.defaultLowStockThresholdBaseUnits,
    isLowStock:
      synced.availableBaseUnits > 0 && synced.availableBaseUnits <= meta.defaultLowStockThresholdBaseUnits,
    isOutOfStock: synced.availableBaseUnits === 0,
    quantity: synced.quantity,
    quantityKg: synced.quantityKg,
  };
}

/**
 * Enforces immutability of fundamental unit fields (unit, baseUnitType, saleUnitSizeBase)
 * once ANY OrderItem, InventoryReservation, or InventoryLedger exists for the product.
 */
export async function assertUnitChangeAllowed(
  tx: Tx,
  product: {
    id: string;
    unit: string;
    baseUnitType?: string | null;
    saleUnitSizeBase?: number | null;
    hasTransactions?: boolean | null;
  },
  proposed: {
    unit?: string;
    baseUnitType?: string;
    saleUnitSizeBase?: number;
  }
): Promise<void> {
  const unitChanged = proposed.unit !== undefined && proposed.unit !== product.unit;
  const baseTypeChanged =
    proposed.baseUnitType !== undefined &&
    product.baseUnitType != null &&
    proposed.baseUnitType !== product.baseUnitType;
  const sizeChanged =
    proposed.saleUnitSizeBase !== undefined &&
    product.saleUnitSizeBase != null &&
    proposed.saleUnitSizeBase !== product.saleUnitSizeBase;

  if (!unitChanged && !baseTypeChanged && !sizeChanged) return;

  let hasHistory = Boolean(product.hasTransactions);
  if (!hasHistory) {
    const [orderItemsCount, resCount, ledgerCount] = await Promise.all([
      tx.orderItem?.count ? tx.orderItem.count({ where: { productId: product.id } }) : Promise.resolve(0),
      tx.inventoryReservation?.count
        ? tx.inventoryReservation.count({ where: { productId: product.id } })
        : Promise.resolve(0),
      tx.inventoryLedger?.count
        ? tx.inventoryLedger.count({ where: { productId: product.id, eventType: { not: 'INITIAL_STOCK' } } })
        : Promise.resolve(0),
    ]);
    hasHistory = orderItemsCount + resCount + ledgerCount > 0;
  }

  if (hasHistory) {
    throw new HttpError(
      409,
      'UNIT_CHANGE_FORBIDDEN_AFTER_TRANSACTIONS',
      'Cannot change product unit, baseUnitType, or saleUnitSizeBase after orders or reservations exist. Archive this listing and create a new product.'
    );
  }
}

export interface ReservationLineRequest {
  orderId: string;
  orderItemId: string;
  productId: string;
  baseUnits: number;
  idempotencyKey: string;
}

export interface CapacityReservationRequest {
  farmerId: string;
  serviceZoneId: string;
  serviceDate: string; // YYYY-MM-DD
  ordersDelta: number;
  weightGramsDelta: number;
  maxOrdersDefault?: number;
  maxWeightGramsDefault?: number;
}

/**
 * Atomically reserves product base units AND farmer daily capacity in deterministic lock order:
 *   Level 4: Product sorted by productId ASC
 *   Level 5: FarmerDailyCapacity sorted by (farmerId, serviceZoneId, serviceDate) ASC
 * Must be called AFTER OrderItem rows have been created in the transaction.
 */
export async function reserveInventoryAndCapacityTx(
  tx: Tx,
  lines: ReservationLineRequest[],
  capacities: CapacityReservationRequest[],
  expiresAt: Date,
  actorId?: string
): Promise<void> {
  // 1. Aggregate product reservation demand and sort by productId ASC (Level 4 Lock Order)
  const sortedLines = [...lines].sort((a, b) => a.productId.localeCompare(b.productId) || a.orderItemId.localeCompare(b.orderItemId));
  const demandByProduct = new Map<string, number>();
  for (const line of sortedLines) {
    if (!Number.isInteger(line.baseUnits) || line.baseUnits <= 0) {
      throw new HttpError(400, 'INVALID_BASE_UNITS', `Invalid reservation baseUnits for product ${line.productId}`);
    }
    demandByProduct.set(line.productId, (demandByProduct.get(line.productId) ?? 0) + line.baseUnits);
  }

  const sortedProductIds = [...demandByProduct.keys()].sort((a, b) => a.localeCompare(b));

  for (const productId of sortedProductIds) {
    const requestedBase = demandByProduct.get(productId)!;
    const product = await tx.product.findUnique({ where: { id: productId } });
    if (!product || !product.isActive) {
      throw new HttpError(404, 'PRODUCT_NOT_FOUND', `Product ${productId} not found or inactive`);
    }

    const snap = computeProductStockSnapshot(product);
    if (snap.availableBaseUnits < requestedBase) {
      throw new HttpError(
        409,
        'OUT_OF_STOCK',
        `Not enough stock for "${product.title}". Available: ${snap.availableBaseUnits} ${snap.baseUnitType.toLowerCase()}, requested: ${requestedBase}.`,
        {
          productId,
          availableBaseUnits: snap.availableBaseUnits,
          requestedBaseUnits: requestedBase,
        }
      );
    }

    const nextReserved = snap.reservedBaseUnits + requestedBase;
    const synced = syncLegacyStockFromBaseUnits({
      unit: product.unit,
      baseUnitType: snap.baseUnitType,
      saleUnitSizeBase: snap.saleUnitSizeBase,
      onHandBaseUnits: snap.onHandBaseUnits,
      reservedBaseUnits: nextReserved,
    });

    const cas = await tx.product.updateMany({
      where: {
        id: productId,
        isActive: true,
        version: product.version ?? 1,
      },
      data: {
        baseUnitType: snap.baseUnitType,
        saleUnitSizeBase: snap.saleUnitSizeBase,
        transportWeightGramsPerSaleUnit: snap.transportWeightGramsPerSaleUnit,
        onHandBaseUnits: snap.onHandBaseUnits,
        reservedBaseUnits: nextReserved,
        quantity: synced.quantity,
        quantityKg: synced.quantityKg,
        hasTransactions: true,
        version: { increment: 1 },
      },
    });

    if (cas.count !== 1) {
      throw new HttpError(409, 'OUT_OF_STOCK', 'Stock changed concurrently while placing your order. Please retry.');
    }

    // Create InventoryReservation and InventoryLedger rows for each line belonging to this product
    const productLines = sortedLines.filter((l) => l.productId === productId);
    let runningReserved = snap.reservedBaseUnits;
    for (const line of productLines) {
      runningReserved += line.baseUnits;
      const resRow = await tx.inventoryReservation.create({
        data: {
          orderId: line.orderId,
          orderItemId: line.orderItemId,
          productId: line.productId,
          baseUnits: line.baseUnits,
          status: 'ACTIVE',
          idempotencyKey: line.idempotencyKey,
          expiresAt,
        },
      });
      await tx.inventoryLedger.create({
        data: {
          productId: line.productId,
          orderId: line.orderId,
          reservationId: resRow.id,
          eventType: 'RESERVE',
          deltaOnHandBase: 0,
          deltaReservedBase: line.baseUnits,
          balanceOnHandBase: snap.onHandBaseUnits,
          balanceReservedBase: runningReserved,
          actorId: actorId ?? null,
          note: `Soft-reserved ${line.baseUnits} ${snap.baseUnitType} for orderItem ${line.orderItemId}`,
        },
      });
    }
  }

  // 2. Level 5 Lock Order: FarmerDailyCapacity sorted by (farmerId, serviceZoneId, serviceDate) ASC
  const sortedCapacities = [...capacities].sort(
    (a, b) =>
      a.farmerId.localeCompare(b.farmerId) ||
      a.serviceZoneId.localeCompare(b.serviceZoneId) ||
      a.serviceDate.localeCompare(b.serviceDate)
  );

  for (const capReq of sortedCapacities) {
    const existing = await tx.farmerDailyCapacity.findUnique({
      where: {
        farmerId_serviceZoneId_serviceDate: {
          farmerId: capReq.farmerId,
          serviceZoneId: capReq.serviceZoneId,
          serviceDate: capReq.serviceDate,
        },
      },
    });

    const fp = await tx.farmerProfile.findUnique({
      where: { userId: capReq.farmerId },
    });
    const effectiveMaxOrders = capReq.maxOrdersDefault ?? fp?.maxDailyOrders ?? existing?.maxOrders ?? 50;
    const effectiveMaxWeightGrams =
      capReq.maxWeightGramsDefault ?? fp?.maxDailyWeightGrams ?? existing?.maxWeightGrams ?? 500_000;

    const capRow =
      existing ??
      (await tx.farmerDailyCapacity.create({
        data: {
          farmerId: capReq.farmerId,
          serviceZoneId: capReq.serviceZoneId,
          serviceDate: capReq.serviceDate,
          maxOrders: effectiveMaxOrders,
          maxWeightGrams: effectiveMaxWeightGrams,
          reservedOrders: 0,
          committedOrders: 0,
          reservedWeightGrams: 0,
          committedWeightGrams: 0,
          version: 1,
        },
      }));

    const totalOrdersAfter = capRow.reservedOrders + capRow.committedOrders + capReq.ordersDelta;
    const totalWeightAfter = capRow.reservedWeightGrams + capRow.committedWeightGrams + capReq.weightGramsDelta;

    if (totalOrdersAfter > capRow.maxOrders || totalWeightAfter > capRow.maxWeightGrams) {
      throw new HttpError(
        409,
        'FARMER_DAILY_CAPACITY_EXCEEDED',
        `Farmer daily delivery capacity exceeded for ${capReq.serviceDate}.`,
        {
          farmerId: capReq.farmerId,
          serviceZoneId: capReq.serviceZoneId,
          serviceDate: capReq.serviceDate,
          maxOrders: capRow.maxOrders,
          maxWeightGrams: capRow.maxWeightGrams,
        }
      );
    }

    const capCas = await tx.farmerDailyCapacity.updateMany({
      where: {
        id: capRow.id,
        version: capRow.version,
      },
      data: {
        reservedOrders: capRow.reservedOrders + capReq.ordersDelta,
        reservedWeightGrams: capRow.reservedWeightGrams + capReq.weightGramsDelta,
        version: { increment: 1 },
      },
    });

    if (capCas.count !== 1) {
      throw new HttpError(
        409,
        'FARMER_DAILY_CAPACITY_EXCEEDED',
        'Concurrent capacity reservation conflict. Please retry.'
      );
    }
  }
}

/**
 * Commits ACTIVE reservations for one or more orderIds when payment is CAPTURED.
 * Follows deterministic lock ordering: Product (id ASC) -> FarmerDailyCapacity ((farmerId, serviceZoneId, serviceDate) ASC).
 * Note: Both onHandBaseUnits and reservedBaseUnits decrement by baseUnits, so availableBaseUnits
 * (and therefore legacy quantity & quantityKg) remain unchanged!
 */
export async function commitReservationsForOrdersTx(
  tx: Tx,
  orderIds: string[],
  actorId?: string
): Promise<{ committedCount: number }> {
  if (orderIds.length === 0) return { committedCount: 0 };

  const activeReservations = await tx.inventoryReservation.findMany({
    where: {
      orderId: { in: orderIds },
      status: 'ACTIVE',
    },
  });

  if (activeReservations.length === 0) return { committedCount: 0 };

  // Sort reservations by productId ASC, then id ASC (Level 3 & 4 Lock Order)
  const sortedRes = [...activeReservations].sort(
    (a, b) => a.productId.localeCompare(b.productId) || a.id.localeCompare(b.id)
  );
  const byProduct = new Map<string, typeof sortedRes>();
  for (const r of sortedRes) {
    const list = byProduct.get(r.productId) ?? [];
    list.push(r);
    byProduct.set(r.productId, list);
  }

  const sortedProductIds = [...byProduct.keys()].sort((a, b) => a.localeCompare(b));
  let committedCount = 0;

  for (const productId of sortedProductIds) {
    const productRes = byProduct.get(productId)!;
    const totalCommitBase = productRes.reduce((acc, r) => acc + r.baseUnits, 0);
    const product = await tx.product.findUnique({ where: { id: productId } });
    if (!product) continue;

    const snap = computeProductStockSnapshot(product);
    if (snap.onHandBaseUnits < totalCommitBase || snap.reservedBaseUnits < totalCommitBase) {
      throw new HttpError(409, 'INVENTORY_INVARIANT_VIOLATION', `Cannot commit more than reserved for product ${productId}`);
    }

    const nextOnHand = snap.onHandBaseUnits - totalCommitBase;
    const nextReserved = snap.reservedBaseUnits - totalCommitBase;
    const synced = syncLegacyStockFromBaseUnits({
      unit: product.unit,
      baseUnitType: snap.baseUnitType,
      saleUnitSizeBase: snap.saleUnitSizeBase,
      onHandBaseUnits: nextOnHand,
      reservedBaseUnits: nextReserved,
    });

    await tx.product.update({
      where: { id: productId },
      data: {
        onHandBaseUnits: nextOnHand,
        reservedBaseUnits: nextReserved,
        quantity: synced.quantity,
        quantityKg: synced.quantityKg,
        hasTransactions: true,
        version: { increment: 1 },
      },
    });

    let runningOnHand = snap.onHandBaseUnits;
    let runningReserved = snap.reservedBaseUnits;
    for (const r of productRes) {
      const upd = await tx.inventoryReservation.updateMany({
        where: { id: r.id, status: 'ACTIVE' },
        data: { status: 'COMMITTED', committedAt: new Date() },
      });
      if (upd.count === 1) {
        committedCount++;
        runningOnHand -= r.baseUnits;
        runningReserved -= r.baseUnits;
        await tx.inventoryLedger.create({
          data: {
            productId,
            orderId: r.orderId,
            reservationId: r.id,
            eventType: 'COMMIT',
            deltaOnHandBase: -r.baseUnits,
            deltaReservedBase: -r.baseUnits,
            balanceOnHandBase: runningOnHand,
            balanceReservedBase: runningReserved,
            actorId: actorId ?? null,
            note: `Committed reservation ${r.id} on payment capture`,
          },
        });
      }
    }
  }

  // Commit FarmerDailyCapacity for these orders in deterministic order
  const orders = await tx.order.findMany({
    where: { id: { in: orderIds } },
    select: {
      id: true,
      farmerId: true,
      serviceZoneId: true,
      serviceDate: true,
      transportWeightGrams: true,
    },
  });

  const capOrders = orders
    .filter((o) => o.serviceZoneId && o.serviceDate)
    .sort(
      (a, b) =>
        a.farmerId.localeCompare(b.farmerId) ||
        String(a.serviceZoneId).localeCompare(String(b.serviceZoneId)) ||
        String(a.serviceDate).localeCompare(String(b.serviceDate))
    );

  for (const o of capOrders) {
    const cap = await tx.farmerDailyCapacity.findUnique({
      where: {
        farmerId_serviceZoneId_serviceDate: {
          farmerId: o.farmerId,
          serviceZoneId: o.serviceZoneId!,
          serviceDate: o.serviceDate!,
        },
      },
    });
    if (cap && cap.reservedOrders >= 1) {
      const weight = Math.min(cap.reservedWeightGrams, o.transportWeightGrams ?? 0);
      await tx.farmerDailyCapacity.update({
        where: { id: cap.id },
        data: {
          reservedOrders: Math.max(0, cap.reservedOrders - 1),
          committedOrders: cap.committedOrders + 1,
          reservedWeightGrams: Math.max(0, cap.reservedWeightGrams - weight),
          committedWeightGrams: cap.committedWeightGrams + weight,
          version: { increment: 1 },
        },
      });
    }
  }

  return { committedCount };
}

/**
 * Releases ACTIVE reservations for one or more orderIds (on 15-min timeout, gateway failure compensation,
 * or pre-payment cancellation). Restores sellable stock (quantity & quantityKg) and releases FarmerDailyCapacity.
 */
export async function releaseReservationsForOrdersTx(
  tx: Tx,
  orderIds: string[],
  options: {
    targetStatus: 'RELEASED' | 'EXPIRED';
    reason: string;
    actorId?: string;
  }
): Promise<{ releasedCount: number }> {
  if (orderIds.length === 0) return { releasedCount: 0 };

  const activeReservations = await tx.inventoryReservation.findMany({
    where: {
      orderId: { in: orderIds },
      status: 'ACTIVE',
    },
  });

  if (activeReservations.length === 0) return { releasedCount: 0 };

  const sortedRes = [...activeReservations].sort(
    (a, b) => a.productId.localeCompare(b.productId) || a.id.localeCompare(b.id)
  );
  const byProduct = new Map<string, typeof sortedRes>();
  for (const r of sortedRes) {
    const list = byProduct.get(r.productId) ?? [];
    list.push(r);
    byProduct.set(r.productId, list);
  }

  const sortedProductIds = [...byProduct.keys()].sort((a, b) => a.localeCompare(b));
  let releasedCount = 0;

  for (const productId of sortedProductIds) {
    const productRes = byProduct.get(productId)!;
    const totalReleaseBase = productRes.reduce((acc, r) => acc + r.baseUnits, 0);
    const product = await tx.product.findUnique({ where: { id: productId } });
    if (!product) continue;

    const snap = computeProductStockSnapshot(product);
    const nextReserved = Math.max(0, snap.reservedBaseUnits - totalReleaseBase);
    const synced = syncLegacyStockFromBaseUnits({
      unit: product.unit,
      baseUnitType: snap.baseUnitType,
      saleUnitSizeBase: snap.saleUnitSizeBase,
      onHandBaseUnits: snap.onHandBaseUnits,
      reservedBaseUnits: nextReserved,
    });

    await tx.product.update({
      where: { id: productId },
      data: {
        onHandBaseUnits: snap.onHandBaseUnits,
        reservedBaseUnits: nextReserved,
        quantity: synced.quantity,
        quantityKg: synced.quantityKg,
        version: { increment: 1 },
      },
    });

    let runningReserved = snap.reservedBaseUnits;
    for (const r of productRes) {
      const upd = await tx.inventoryReservation.updateMany({
        where: { id: r.id, status: 'ACTIVE' },
        data: {
          status: options.targetStatus,
          releasedAt: new Date(),
          releaseReason: options.reason,
        },
      });
      if (upd.count === 1) {
        releasedCount++;
        runningReserved = Math.max(0, runningReserved - r.baseUnits);
        await tx.inventoryLedger.create({
          data: {
            productId,
            orderId: r.orderId,
            reservationId: r.id,
            eventType: options.targetStatus === 'EXPIRED' ? 'RELEASE_EXPIRED' : 'RELEASE_FAILED',
            deltaOnHandBase: 0,
            deltaReservedBase: -r.baseUnits,
            balanceOnHandBase: snap.onHandBaseUnits,
            balanceReservedBase: runningReserved,
            actorId: options.actorId ?? null,
            note: options.reason,
          },
        });
      }
    }
  }

  // Release reserved FarmerDailyCapacity in deterministic order
  const orders = await tx.order.findMany({
    where: { id: { in: orderIds } },
    select: {
      id: true,
      farmerId: true,
      serviceZoneId: true,
      serviceDate: true,
      transportWeightGrams: true,
    },
  });

  const capOrders = orders
    .filter((o) => o.serviceZoneId && o.serviceDate)
    .sort(
      (a, b) =>
        a.farmerId.localeCompare(b.farmerId) ||
        String(a.serviceZoneId).localeCompare(String(b.serviceZoneId)) ||
        String(a.serviceDate).localeCompare(String(b.serviceDate))
    );

  for (const o of capOrders) {
    const cap = await tx.farmerDailyCapacity.findUnique({
      where: {
        farmerId_serviceZoneId_serviceDate: {
          farmerId: o.farmerId,
          serviceZoneId: o.serviceZoneId!,
          serviceDate: o.serviceDate!,
        },
      },
    });
    if (cap && cap.reservedOrders >= 1) {
      const weight = Math.min(cap.reservedWeightGrams, o.transportWeightGrams ?? 0);
      await tx.farmerDailyCapacity.update({
        where: { id: cap.id },
        data: {
          reservedOrders: Math.max(0, cap.reservedOrders - 1),
          reservedWeightGrams: Math.max(0, cap.reservedWeightGrams - weight),
          version: { increment: 1 },
        },
      });
    }
  }

  return { releasedCount };
}

/**
 * Restocks committed inventory (or logs a damaged write-off) on pre-dispatch cancellation
 * or post-dispatch Return QC approval.
 * Perishable Return QC Policy:
 * - qcOutcome === 'RESTOCKABLE' (or CANCEL_RESTOCK before dispatch): increments onHandBaseUnits and sellable stock.
 * - qcOutcome === 'DAMAGED_WRITEOFF': does NOT increment onHandBaseUnits; records WRITE_OFF in InventoryLedger.
 */
export async function restockOrWriteOffCommittedItemTx(
  tx: Tx,
  params: {
    productId: string;
    orderId: string;
    baseUnits: number;
    eventType: 'CANCEL_RESTOCK' | 'RETURN_RESTOCK' | 'WRITE_OFF';
    actorId?: string;
    note?: string;
  }
): Promise<void> {
  if (params.baseUnits <= 0) return;
  const product = await tx.product.findUnique({ where: { id: params.productId } });
  if (!product) return;

  const snap = computeProductStockSnapshot(product);

  if (params.eventType === 'WRITE_OFF') {
    await tx.inventoryLedger.create({
      data: {
        productId: params.productId,
        orderId: params.orderId,
        eventType: 'WRITE_OFF',
        deltaOnHandBase: 0,
        deltaReservedBase: 0,
        balanceOnHandBase: snap.onHandBaseUnits,
        balanceReservedBase: snap.reservedBaseUnits,
        actorId: params.actorId ?? null,
        note: params.note ?? `Perishable write-off (${params.baseUnits} ${snap.baseUnitType})`,
      },
    });
    return;
  }

  const nextOnHand = snap.onHandBaseUnits + params.baseUnits;
  const synced = syncLegacyStockFromBaseUnits({
    unit: product.unit,
    baseUnitType: snap.baseUnitType,
    saleUnitSizeBase: snap.saleUnitSizeBase,
    onHandBaseUnits: nextOnHand,
    reservedBaseUnits: snap.reservedBaseUnits,
  });

  await tx.product.update({
    where: { id: params.productId },
    data: {
      onHandBaseUnits: nextOnHand,
      reservedBaseUnits: snap.reservedBaseUnits,
      quantity: synced.quantity,
      quantityKg: synced.quantityKg,
      version: { increment: 1 },
    },
  });

  await tx.inventoryLedger.create({
    data: {
      productId: params.productId,
      orderId: params.orderId,
      eventType: params.eventType,
      deltaOnHandBase: params.baseUnits,
      deltaReservedBase: 0,
      balanceOnHandBase: nextOnHand,
      balanceReservedBase: snap.reservedBaseUnits,
      actorId: params.actorId ?? null,
      note: params.note ?? `Restocked ${params.baseUnits} ${snap.baseUnitType}`,
    },
  });
}
