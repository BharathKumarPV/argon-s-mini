/**
 * Order creation, two-phase multi-farmer grouped checkout, partial line-item cancellation,
 * and status changes. All stock/capacity/batch mutations happen inside ACID transactions
 * following global deterministic lock ordering.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { HttpError } from '../lib/httpError';
import { getPaymentGatewayConfig } from '../config/env';
import { pricing } from '../config/pricing';
import { clusterKey, resolveLocation } from '../lib/geo';
import { isWeightUnit, kgPerUnit, quantityToBaseUnits, resolveCanonicalUnitMetadata } from '../lib/units';
import { toPaise } from '../lib/money';
import { validateOrderQuantity, round3 } from './quantity';
import { buildQuote, Fulfilment, QuoteResult } from './quote';
import { findReferencePrice, buyerReference, ReferenceResult } from './referencePrice';
import { afterOrderCancelledTx, lockBatchTx } from './batching';
import { checkTransition } from './orderStateMachine';
import { LastMileMode } from './landedPrice';
import {
  createGatewayOrderId,
  createRefundAndEnqueueOutboxTx,
  getPublicGatewayConfig,
  refundOrderPaymentsTx,
  sanitizePayment,
} from './paymentService';
import {
  CapacityReservationRequest,
  computeProductStockSnapshot,
  releaseReservationsForOrdersTx,
  ReservationLineRequest,
  reserveInventoryAndCapacityTx,
  restockOrWriteOffCommittedItemTx,
} from './inventoryService';
import { evaluateMultiSellerServiceability } from './serviceabilityService';
import { buildMultiFarmerFinancialBreakdown, QuoteInputItem } from './feeAllocationService';
import { issueOrResendOtpTx, revokeOrderDeliveryOtpTx } from './otpService';
import {
  enqueueSqliteWrite,
  getSqliteQueueTimeoutMs,
  isSqliteUrl,
  isTxBusyOrTimeoutError,
  waitWithTimeout,
} from '../lib/sqliteQueue';
import type { Db } from '../lib/dbTypes';

type Tx = Db;

interface QuoteProduct {
  farmerId: string;
  commodityId: string;
  unit: string;
  price: number;
  pricePaise?: number | null;
  [k: string]: unknown;
}
interface QuoteBuyerProfile {
  state: string;
  district: string;
  latitude?: number | null;
  longitude?: number | null;
  [k: string]: unknown;
}
interface QuoteBatch {
  id: string;
  totalKg: number;
  distanceKm?: number | null;
  [k: string]: unknown;
}

export const CreateOrderSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        quantity: z.number().finite(),
        unit: z.string().optional(),
      })
    )
    .length(1, 'v1 supports exactly one product per order (landed price and batching are per product)'),
  notes: z.string().max(500).optional(),
  fulfilment: z.enum(['SINGLE', 'BATCH']).default('SINGLE'),
  lastMile: z.enum(['DOORSTEP', 'COMMUNITY_DROP']).default('DOORSTEP'),
  acknowledgeAboveReference: z.boolean().default(false),
  referencePricePerKg: z.number().positive().max(100000).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});
export type CreateOrderInput = z.infer<typeof CreateOrderSchema>;

export const CreateOrderGroupSchema = z.object({
  addressId: z.string().min(1),
  serviceDate: z.string().optional(),
  slotLabel: z.string().max(60).optional(),
  couponCode: z.string().max(32).optional(),
  notes: z.string().max(500).optional(),
  paymentMethod: z.enum(['UPI', 'CARD', 'NETBANKING']).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        saleUnits: z.number().int().positive(),
      })
    )
    .min(1)
    .max(50)
    .optional(),
});
export type CreateOrderGroupInput = z.infer<typeof CreateOrderGroupSchema>;

export const QuoteSchema = z.object({
  productId: z.string().min(1),
  quantity: z.number().finite(),
  unit: z.string().optional(),
  fulfilment: z.enum(['SINGLE', 'BATCH']).default('BATCH'),
  lastMile: z.enum(['DOORSTEP', 'COMMUNITY_DROP']).default('DOORSTEP'),
  referencePricePerKg: z.number().positive().max(100000).optional(),
});

interface QuoteContext {
  quote: QuoteResult;
  reference: ReferenceResult | null;
  buyerProfile: QuoteBuyerProfile | null;
  openBatch: QuoteBatch | null;
  clusterKey: string | null;
}

export async function loadQuoteContext(
  db: Tx,
  a: {
    product: QuoteProduct;
    buyerId: string;
    orderKg: number;
    fulfilment: Fulfilment;
    lastMile: LastMileMode;
    referencePricePerKg?: number;
  }
): Promise<QuoteContext> {
  const [farmerProfile, buyerProfile] = await Promise.all([
    db.farmerProfile.findUnique({ where: { userId: a.product.farmerId } }),
    db.buyerProfile.findUnique({ where: { userId: a.buyerId } }),
  ]);
  const key = buyerProfile ? clusterKey(buyerProfile.state, buyerProfile.district) : null;
  const openBatch =
    a.fulfilment === 'BATCH' && key
      ? await db.batch.findFirst({
          where: {
            commodityId: a.product.commodityId,
            farmerId: a.product.farmerId,
            clusterKey: key,
            status: 'OPEN',
          },
        })
      : null;
  const reference = a.referencePricePerKg
    ? buyerReference(a.referencePricePerKg)
    : await findReferencePrice(a.product.commodityId, buyerProfile?.state, buyerProfile?.district, db);

  let quote: QuoteResult;
  if (a.fulfilment === 'BATCH' && !key) {
    quote = {
      ok: false,
      code: 'LOCATION_UNKNOWN',
      error: 'Set your delivery state and district to calculate delivery pricing.',
    };
  } else {
    quote = buildQuote({
      pricePaisePerListingUnit: a.product.pricePaise ?? toPaise(a.product.price),
      listingUnit: a.product.unit,
      orderKg: a.orderKg,
      farmerLoc: resolveLocation(farmerProfile),
      buyerLoc: resolveLocation(buyerProfile),
      fulfilment: a.fulfilment,
      lastMile: a.lastMile,
      currentBatchKg: openBatch?.totalKg ?? 0,
      existingBatchDistanceKm: openBatch?.distanceKm ?? null,
      referencePricePerKgPaise: reference?.pricePerKgPaise ?? null,
    });
  }
  return { quote, reference, buyerProfile, openBatch, clusterKey: key };
}

function syncDisplayQuantity(product: { unit: string }, quantityKg: number): number {
  const f = kgPerUnit(product.unit) as number;
  return round3(quantityKg / f);
}

const ORDER_IDEMPOTENCY_TTL_MS = 15 * 60_000;
const ORDER_IDEMPOTENCY_MAX_ENTRIES = 1000;

const ORDER_INCLUDE = {
  items: {
    include: {
      product: {
        select: { id: true, title: true, isDemo: true, commodity: { select: { name: true } } },
      },
    },
  },
  batch: true,
  buyer: { select: { id: true, name: true } },
  farmer: { select: { id: true, name: true } },
} as const;

type CreatedOrderResult = NonNullable<
  Awaited<ReturnType<typeof prisma.order.findUnique<{ where: { id: string }; include: typeof ORDER_INCLUDE }>>>
>;

type IdempotencyEntry =
  | { status: 'pending'; sig: string; taskPromise: Promise<CreatedOrderResult | null>; createdAt: number }
  | { status: 'done'; sig: string; orderId: string; createdAt: number };

const orderIdempotencyStore = new Map<string, IdempotencyEntry>();

function pruneIdempotencyStore(now: number): void {
  for (const [k, entry] of orderIdempotencyStore) {
    if (entry.status === 'done' && now - entry.createdAt > ORDER_IDEMPOTENCY_TTL_MS) {
      orderIdempotencyStore.delete(k);
    }
  }
  while (orderIdempotencyStore.size >= ORDER_IDEMPOTENCY_MAX_ENTRIES) {
    const oldest = orderIdempotencyStore.keys().next();
    if (oldest.done) break;
    orderIdempotencyStore.delete(oldest.value);
  }
}

function orderSignature(input: CreateOrderInput): string {
  const item = input.items[0];
  return JSON.stringify([
    item.productId,
    item.quantity,
    item.unit ?? null,
    input.fulfilment,
    input.lastMile,
    input.acknowledgeAboveReference,
    input.referencePricePerKg ?? null,
  ]);
}

async function createOrderOnce(buyerId: string, input: CreateOrderInput, signal?: { aborted: boolean }) {
  if (signal?.aborted) {
    throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent orders. Please retry.');
  }
  const item = input.items[0];
  const product = await prisma.product.findFirst({ where: { id: item.productId, isActive: true } });
  if (!product) throw new HttpError(404, 'PRODUCT_NOT_FOUND', 'Product not found or inactive');
  if (product.farmerId === buyerId) throw new HttpError(400, 'OWN_PRODUCT', 'You cannot order your own listing');

  const qc = validateOrderQuantity(
    { quantity: item.quantity, unit: item.unit },
    {
      unit: product.unit,
      quantityKg:
        product.quantityKg ??
        (isWeightUnit(product.unit) ? (kgPerUnit(product.unit) as number) * product.quantity : null),
      quantity: product.quantity,
    }
  );
  if (!qc.ok) throw new HttpError(qc.code === 'OUT_OF_STOCK' ? 409 : 400, qc.code, qc.error);

  const pricePaise: number = product.pricePaise ?? toPaise(product.price);
  const weight = isWeightUnit(product.unit);

  let kg = 0;
  let ctx: QuoteContext | null = null;
  let orderData: Prisma.OrderUncheckedCreateInput;

  if (weight) {
    kg = qc.quantityKg as number;
    ctx = await loadQuoteContext(prisma, {
      product,
      buyerId,
      orderKg: kg,
      fulfilment: input.fulfilment,
      lastMile: input.lastMile,
      referencePricePerKg: input.referencePricePerKg,
    });
    if (!ctx.quote.ok) throw new HttpError(422, ctx.quote.code, ctx.quote.error);
    const { landed } = ctx.quote;

    if (landed.decision === 'DO_NOT_AUTO_CONFIRM' && !input.acknowledgeAboveReference) {
      throw new HttpError(
        409,
        'REQUIRES_ACKNOWLEDGEMENT',
        `Delivered total is ${landed.pctVsReference}% above the local retail rate. Review lower-cost options or confirm to place your order.`,
        { landed }
      );
    }

    const stored = {
      ...landed,
      referenceScope: ctx.reference?.scope ?? null,
      referenceIsDemo: ctx.reference?.isDemo ?? null,
      distanceSource: ctx.quote.distanceSource,
      final: false,
    };
    orderData = {
      buyerId,
      farmerId: product.farmerId,
      status: 'PENDING',
      notes: input.notes,
      totalAmount: landed.breakdown.totalPaise / 100,
      totalPaise: landed.breakdown.totalPaise,
      farmTotalPaise: landed.breakdown.farmPaise,
      quantityKg: kg,
      fulfilment: input.fulfilment,
      lastMile: input.lastMile,
      decision: landed.decision,
      acknowledgedAboveReference:
        landed.decision === 'DO_NOT_AUTO_CONFIRM' && input.acknowledgeAboveReference,
      landedBreakdown: JSON.stringify(stored),
      referencePricePerKgPaise: ctx.reference?.pricePerKgPaise ?? null,
      referenceSource: ctx.reference?.source ?? null,
      pctVsReference: landed.pctVsReference,
      transportSharePaise: input.fulfilment === 'BATCH' ? landed.breakdown.transportPaise : null,
      batchId: null,
      isDemo: false,
      items: {
        create: [
          {
            productId: product.id,
            quantity: qc.quantity,
            unit: qc.unit,
            price: product.price,
            quantityKg: qc.quantityKg,
            pricePaise,
            lineTotalPaise: landed.breakdown.farmPaise,
            baseUnitsOrdered: Math.round(kg * 1000),
          },
        ],
      },
    };
  } else {
    const line = Math.round(pricePaise * qc.quantity);
    const meta = resolveCanonicalUnitMetadata(product.unit, {
      saleUnitSizeBase: product.saleUnitSizeBase ?? undefined,
    });
    orderData = {
      buyerId,
      farmerId: product.farmerId,
      status: 'PENDING',
      notes: input.notes,
      totalAmount: line / 100,
      totalPaise: line,
      farmTotalPaise: line,
      quantityKg: null,
      fulfilment: 'SINGLE',
      lastMile: null,
      decision: null,
      acknowledgedAboveReference: false,
      landedBreakdown: null,
      referencePricePerKgPaise: null,
      referenceSource: null,
      pctVsReference: null,
      transportSharePaise: null,
      batchId: null,
      isDemo: false,
      items: {
        create: [
          {
            productId: product.id,
            quantity: qc.quantity,
            unit: qc.unit,
            price: product.price,
            quantityKg: qc.quantityKg,
            pricePaise,
            lineTotalPaise: line,
            baseUnitsOrdered: Math.round(qc.quantity * meta.saleUnitSizeBase),
          },
        ],
      },
    };
  }

  if (signal?.aborted) {
    throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent orders. Please retry.');
  }

  return prisma.$transaction(
    async (tx: Tx) => {
      let batchToLock: string | null = null;

      if (weight) {
        const upd = await tx.product.updateMany({
          where: { id: product.id, isActive: true, quantityKg: { gte: kg - 1e-6 } },
          data: { quantityKg: { decrement: kg } },
        });
        if (upd.count !== 1) {
          throw new HttpError(
            409,
            'OUT_OF_STOCK',
            'Not enough stock left. Someone else may have just ordered it.'
          );
        }
        const after = await tx.product.findUnique({ where: { id: product.id } });
        const afterKg = Math.max(0, round3(after?.quantityKg ?? 0));
        const afterDisplayQty = Math.max(0, syncDisplayQuantity(product, afterKg));
        const afterBaseUnits = Math.round(afterKg * 1000) + (after?.reservedBaseUnits ?? 0);
        await tx.product.update({
          where: { id: product.id },
          data: {
            quantityKg: afterKg,
            quantity: afterDisplayQty,
            onHandBaseUnits: afterBaseUnits,
            hasTransactions: true,
          },
        });

        if (input.fulfilment === 'BATCH' && ctx && ctx.quote.ok) {
          const key = ctx.clusterKey as string;
          let batch = await tx.batch.findFirst({
            where: {
              commodityId: product.commodityId,
              farmerId: product.farmerId,
              clusterKey: key,
              status: 'OPEN',
            },
          });
          if (!batch) {
            batch = await tx.batch.create({
              data: {
                commodityId: product.commodityId,
                farmerId: product.farmerId,
                clusterKey: key,
                clusterLabel: ctx.buyerProfile
                  ? `${ctx.buyerProfile.district}, ${ctx.buyerProfile.state}`
                  : key,
                minKg: pricing.batchMinKg,
                totalKg: 0,
                cutoffAt: new Date(Date.now() + pricing.batchCutoffHours * 3600_000),
                distanceKm: ctx.quote.landed.distanceKm,
                isDemo: !!product.isDemo,
              },
            });
          }
          const newTotal = round3(batch.totalKg + kg);
          await tx.batch.update({ where: { id: batch.id }, data: { totalKg: newTotal } });
          orderData.batchId = batch.id;
          if (newTotal >= batch.minKg) batchToLock = batch.id;
        }
      } else {
        const upd = await tx.product.updateMany({
          where: { id: product.id, isActive: true, quantity: { gte: qc.quantity } },
          data: { quantity: { decrement: qc.quantity } },
        });
        if (upd.count !== 1) throw new HttpError(409, 'OUT_OF_STOCK', 'Not enough stock left.');
        const after = await tx.product.findUnique({ where: { id: product.id } });
        if (after) {
          const meta = resolveCanonicalUnitMetadata(after.unit, {
            saleUnitSizeBase: after.saleUnitSizeBase ?? undefined,
          });
          await tx.product.update({
            where: { id: product.id },
            data: {
              onHandBaseUnits:
                quantityToBaseUnits(after.quantity, after.unit, meta.saleUnitSizeBase) +
                (after.reservedBaseUnits ?? 0),
              hasTransactions: true,
            },
          });
        }
      }

      const order = await tx.order.create({
        data: orderData,
        include: {
          items: true,
          buyer: { select: { id: true, name: true } },
          farmer: { select: { id: true, name: true } },
        },
      });

      if (batchToLock) await lockBatchTx(tx, batchToLock);

      await tx.notification.create({
        data: {
          userId: product.farmerId,
          type: 'ORDER_UPDATE',
          title: 'New Order Received',
          message: `New order from ${order.buyer.name}: ${qc.quantity} ${qc.unit} of ${product.title}.`,
          data: JSON.stringify({ orderId: order.id }),
        },
      });

      if (signal?.aborted) {
        throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent orders. Please retry.');
      }

      return tx.order.findUnique({
        where: { id: order.id },
        include: ORDER_INCLUDE,
      });
    },
    { timeout: 15000, maxWait: 10000 }
  );
}

async function createOrderWithRetries(
  buyerId: string,
  input: CreateOrderInput,
  signal?: { aborted: boolean }
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await createOrderOnce(buyerId, input, signal);
    } catch (e: unknown) {
      if ((e as { code?: string })?.code === 'P2002') {
        if (attempt === 0) continue;
        throw new HttpError(
          409,
          'CONFLICT_RETRY',
          'Another order was being placed at the same time. Please retry.'
        );
      }
      if (isTxBusyOrTimeoutError(e)) {
        throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent orders. Please retry.');
      }
      throw e;
    }
  }
  throw new HttpError(409, 'CONFLICT_RETRY', 'Another order was being placed at the same time. Please retry.');
}

export async function createOrder(buyerId: string, input: CreateOrderInput) {
  const idemKey = input.idempotencyKey?.trim();
  if (!idemKey) {
    return enqueueSqliteWrite((signal) => createOrderWithRetries(buyerId, input, signal)).waitPromise;
  }

  const now = Date.now();
  pruneIdempotencyStore(now);
  const cacheKey = `${buyerId}:${idemKey}`;
  const sig = orderSignature(input);
  const existing = orderIdempotencyStore.get(cacheKey);
  const timeoutMs = getSqliteQueueTimeoutMs();

  if (existing) {
    if (existing.sig !== sig) {
      throw new HttpError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used for a different order request.'
      );
    }
    if (existing.status === 'pending') {
      return isSqliteUrl() ? waitWithTimeout(existing.taskPromise, timeoutMs) : existing.taskPromise;
    }
    const persisted = await prisma.order.findUnique({
      where: { id: existing.orderId },
      include: ORDER_INCLUDE,
    });
    if (persisted) return persisted;
    orderIdempotencyStore.delete(cacheKey);
  }

  const { taskPromise, waitPromise } = enqueueSqliteWrite(
    () => createOrderWithRetries(buyerId, input),
    timeoutMs
  );
  orderIdempotencyStore.set(cacheKey, { status: 'pending', sig, taskPromise, createdAt: now });
  taskPromise.then(
    (order) => {
      if (order?.id) {
        orderIdempotencyStore.set(cacheKey, {
          status: 'done',
          sig,
          orderId: order.id,
          createdAt: Date.now(),
        });
      } else if (orderIdempotencyStore.get(cacheKey)?.status === 'pending') {
        orderIdempotencyStore.delete(cacheKey);
      }
    },
    () => {
      const cur = orderIdempotencyStore.get(cacheKey);
      if (cur?.status === 'pending' && cur.taskPromise === taskPromise) {
        orderIdempotencyStore.delete(cacheKey);
      }
    }
  );
  return waitPromise;
}

/**
 * Two-Phase Multi-Farmer Grouped Order Creation with Atomic Stock + FarmerDailyCapacity Reservation
 * and Immediate Gateway Failure Compensation (Revision 2.1 Sections 1, 2 & 3).
 *
 * Phase A (Short DB Tx):
 *   - Durable IdempotencyRecord check
 *   - Create OrderGroup, per-seller child Orders, and OrderItems FIRST
 *   - Reserve product stock & FarmerDailyCapacity in deterministic lock order (Product ASC -> FarmerDailyCapacity ASC)
 * Phase B (External Network Call OUTSIDE DB Tx):
 *   - Create Razorpay / Gateway Order
 *   - On failure: immediately execute compensation transaction releasing stock & FarmerDailyCapacity reservations!
 * Phase C (Short DB Tx):
 *   - Persist Payment, PaymentAttempt #1, and OrderPaymentAllocation per child Order.
 */
export async function createOrderGroupCheckout(
  buyerId: string,
  input: CreateOrderGroupInput,
  env?: NodeJS.ProcessEnv
) {
  const idemKey = input.idempotencyKey?.trim();
  const requestHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        addressId: input.addressId,
        serviceDate: input.serviceDate ?? null,
        slotLabel: input.slotLabel ?? null,
        couponCode: input.couponCode ?? null,
        items: input.items ?? null,
      })
    )
    .digest('hex');

  if (idemKey && prisma.idempotencyRecord?.findUnique) {
    const existingRecord = await prisma.idempotencyRecord.findUnique({
      where: {
        userId_scope_key: {
          userId: buyerId,
          scope: 'CREATE_ORDER_GROUP',
          key: idemKey,
        },
      },
    });
    if (existingRecord) {
      if (existingRecord.requestHash !== requestHash) {
        throw new HttpError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used for a different checkout payload.'
        );
      }
      if (existingRecord.status === 'COMPLETED' && existingRecord.responseJson) {
        return JSON.parse(existingRecord.responseJson);
      }
    }
  }

  const address = await prisma.address.findUnique({ where: { id: input.addressId } });
  if (!address || address.isDeleted || address.userId !== buyerId) {
    throw new HttpError(404, 'ADDRESS_NOT_FOUND', 'Delivery address not found');
  }

  let requestedItems = input.items;
  if (!requestedItems || requestedItems.length === 0) {
    const cart = await prisma.cart.findUnique({
      where: { userId: buyerId },
      include: { items: true },
    });
    requestedItems = (cart?.items ?? []).map((ci) => ({
      productId: ci.productId,
      saleUnits: ci.saleUnits,
    }));
  }
  if (!requestedItems || requestedItems.length === 0) {
    throw new HttpError(400, 'EMPTY_CART', 'Your cart is empty');
  }

  // Load products and build QuoteInputItem list
  const quoteItems: QuoteInputItem[] = [];
  const sellerSubtotals = new Map<string, { itemsSubtotalPaise: number; transportWeightGrams: number }>();

  for (const reqItem of requestedItems) {
    const product = await prisma.product.findUnique({ where: { id: reqItem.productId } });
    if (!product || !product.isActive) {
      throw new HttpError(404, 'PRODUCT_NOT_FOUND', `Product ${reqItem.productId} not found or inactive`);
    }
    if (product.farmerId === buyerId) {
      throw new HttpError(400, 'OWN_PRODUCT', 'You cannot order your own listing');
    }
    const snap = computeProductStockSnapshot(product);
    const baseUnitsOrdered = reqItem.saleUnits * snap.saleUnitSizeBase;
    if (baseUnitsOrdered > snap.availableBaseUnits) {
      throw new HttpError(
        409,
        'OUT_OF_STOCK',
        `Not enough stock for "${product.title}".`,
        {
          productId: product.id,
          availableBaseUnits: snap.availableBaseUnits,
          requestedBaseUnits: baseUnitsOrdered,
        }
      );
    }
    const unitPricePaise = product.pricePaise ?? toPaise(product.price);
    const transportWeightGrams = reqItem.saleUnits * snap.transportWeightGramsPerSaleUnit;

    quoteItems.push({
      productId: product.id,
      farmerId: product.farmerId,
      title: product.title,
      unit: product.unit,
      saleUnits: reqItem.saleUnits,
      baseUnitsOrdered,
      transportWeightGrams,
      unitPricePaise,
      gstRateBps: product.gstRateBps ?? 0,
    });

    const cur = sellerSubtotals.get(product.farmerId) ?? { itemsSubtotalPaise: 0, transportWeightGrams: 0 };
    cur.itemsSubtotalPaise += unitPricePaise * reqItem.saleUnits;
    cur.transportWeightGrams += transportWeightGrams;
    sellerSubtotals.set(product.farmerId, cur);
  }

  // Evaluate 4-Gate Serviceability for all sellers
  const serviceability = await evaluateMultiSellerServiceability({
    address,
    sellers: [...sellerSubtotals.entries()].map(([farmerId, v]) => ({
      farmerId,
      itemsSubtotalPaise: v.itemsSubtotalPaise,
      transportWeightGrams: v.transportWeightGrams,
    })),
    serviceDate: input.serviceDate,
    env,
  });

  if (!serviceability.allServiceable) {
    const blocked = serviceability.sellers.find((s) => !s.serviceable);
    if (blocked?.blockingGate === 'GATE_4_DAILY_CAPACITY') {
      throw new HttpError(
        409,
        'FARMER_DAILY_CAPACITY_EXCEEDED',
        blocked.blockingReason ?? 'Farmer daily delivery capacity exceeded.',
        { serviceability }
      );
    }
    throw new HttpError(
      422,
      blocked?.blockingGate ?? 'SELLER_NOT_SERVICEABLE',
      blocked?.blockingReason ?? 'One or more sellers cannot deliver to the selected address.',
      { serviceability }
    );
  }

  const totalItemsSubtotalPaise = quoteItems.reduce((s, it) => s + it.unitPricePaise * it.saleUnits, 0);
  const couponCode = input.couponCode?.trim().toUpperCase();
  const groupDiscountPaise =
    couponCode === 'KISAN50' && totalItemsSubtotalPaise >= 20000
      ? 5000
      : couponCode === 'FRESH10'
      ? Math.min(15000, Math.round(totalItemsSubtotalPaise * 0.1))
      : 0;

  const financial = buildMultiFarmerFinancialBreakdown({
    items: quoteItems,
    sellerDeliveries: serviceability.sellers.map((s) => ({
      farmerId: s.farmerId,
      deliveryFeePaise: s.deliveryFeePaise,
      serviceZoneId: s.serviceZoneId,
      serviceDate: s.serviceDate,
    })),
    groupHandlingFeePaise: 1000,
    groupPlatformFeePaise: 500,
    groupDiscountPaise,
  });

  const expiresAt = new Date(Date.now() + 15 * 60_000); // 15-minute soft reservation window
  const addressSnapshotJson = JSON.stringify({
    id: address.id,
    label: address.label,
    recipientName: address.recipientName,
    phone: address.phone,
    line1: address.line1,
    line2: address.line2,
    landmark: address.landmark,
    area: address.area,
    city: address.city,
    district: address.district,
    state: address.state,
    pincode: address.pincode,
    latitude: address.latitude,
    longitude: address.longitude,
  });

  // PHASE A: Short DB Transaction — Create OrderGroup, Orders, OrderItems FIRST, then reserve stock & FarmerDailyCapacity
  const phaseA = await enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx: Tx) => {
      if (idemKey && tx.idempotencyRecord?.upsert) {
        await tx.idempotencyRecord.upsert({
          where: {
            userId_scope_key: { userId: buyerId, scope: 'CREATE_ORDER_GROUP', key: idemKey },
          },
          create: {
            userId: buyerId,
            scope: 'CREATE_ORDER_GROUP',
            key: idemKey,
            requestHash,
            status: 'IN_PROGRESS',
            expiresAt: new Date(Date.now() + 24 * 3600_000),
          },
          update: {},
        });
      }

      const groupNumber = `KC-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto
        .randomBytes(2)
        .toString('hex')
        .toUpperCase()}`;

      const orderGroup = await tx.orderGroup.create({
        data: {
          groupNumber,
          buyerId,
          addressId: address.id,
          addressSnapshotJson,
          status: 'PAYMENT_PENDING',
          itemsSubtotalPaise: financial.itemsSubtotalPaise,
          deliveryFeePaise: financial.deliveryFeePaise,
          handlingFeePaise: financial.handlingFeePaise,
          platformFeePaise: financial.platformFeePaise,
          discountPaise: financial.discountPaise,
          taxPaise: financial.taxPaise,
          totalPaise: financial.totalPaise,
          idempotencyKey: idemKey ?? null,
          reservationExpiresAt: expiresAt,
        },
      });

      const createdChildOrders: Array<{
        id: string;
        farmerId: string;
        totalPaise: number;
        serviceZoneId: string;
        serviceDate: string;
        transportWeightGrams: number;
      }> = [];
      const reservationLines: ReservationLineRequest[] = [];
      const capacityRequests: CapacityReservationRequest[] = [];

      for (const sellerBreakdown of financial.sellerOrders) {
        const childOrder = await tx.order.create({
          data: {
            orderGroupId: orderGroup.id,
            buyerId,
            farmerId: sellerBreakdown.farmerId,
            addressId: address.id,
            addressSnapshotJson,
            deliverySlot: input.slotLabel ?? '07:00-10:00',
            serviceDate: sellerBreakdown.serviceDate ?? serviceability.serviceDate,
            serviceZoneId: sellerBreakdown.serviceZoneId ?? 'default_zone',
            status: 'PAYMENT_PENDING',
            notes: input.notes,
            totalAmount: sellerBreakdown.totalPaise / 100,
            totalPaise: sellerBreakdown.totalPaise,
            farmTotalPaise: sellerBreakdown.itemsSubtotalPaise,
            deliveryFeePaise: sellerBreakdown.deliveryFeePaise,
            handlingFeePaise: sellerBreakdown.handlingFeePaise,
            platformFeePaise: sellerBreakdown.platformFeePaise,
            discountPaise: sellerBreakdown.discountPaise,
            taxPaise: sellerBreakdown.taxPaise,
            transportWeightGrams: sellerBreakdown.transportWeightGrams,
            fulfilment: 'SINGLE',
            lastMile: 'DOORSTEP',
            isDemo: false,
          },
        });

        createdChildOrders.push({
          id: childOrder.id,
          farmerId: sellerBreakdown.farmerId,
          totalPaise: sellerBreakdown.totalPaise,
          serviceZoneId: sellerBreakdown.serviceZoneId ?? 'default_zone',
          serviceDate: sellerBreakdown.serviceDate ?? serviceability.serviceDate,
          transportWeightGrams: sellerBreakdown.transportWeightGrams,
        });

        // CRITICAL (Review Item #1): Create OrderItem rows BEFORE creating InventoryReservation referencing orderItem.id!
        for (const itemAlloc of sellerBreakdown.items) {
          const isGram = isWeightUnit(itemAlloc.unit);
          const createdOrderItem = await tx.orderItem.create({
            data: {
              orderId: childOrder.id,
              productId: itemAlloc.productId,
              productTitleSnapshot: itemAlloc.title,
              quantity: itemAlloc.saleUnits,
              unit: itemAlloc.unit,
              saleUnits: itemAlloc.saleUnits,
              baseUnitsOrdered: itemAlloc.baseUnitsOrdered,
              transportWeightGrams: itemAlloc.transportWeightGrams,
              price: itemAlloc.unitPricePaise / 100,
              quantityKg: isGram ? itemAlloc.baseUnitsOrdered / 1000 : null,
              pricePaise: itemAlloc.unitPricePaise,
              lineSubtotalPaise: itemAlloc.lineSubtotalPaise,
              allocatedDiscountPaise: itemAlloc.allocatedDiscountPaise,
              allocatedTaxPaise: itemAlloc.allocatedTaxPaise,
              lineTotalPaise: itemAlloc.lineTotalPaise,
              refundedPaise: 0,
              itemStatus: 'ACTIVE',
            },
          });

          reservationLines.push({
            orderId: childOrder.id,
            orderItemId: createdOrderItem.id,
            productId: itemAlloc.productId,
            baseUnits: itemAlloc.baseUnitsOrdered,
            idempotencyKey: `res_${createdOrderItem.id}`,
          });
        }

        capacityRequests.push({
          farmerId: sellerBreakdown.farmerId,
          serviceZoneId: sellerBreakdown.serviceZoneId ?? 'default_zone',
          serviceDate: sellerBreakdown.serviceDate ?? serviceability.serviceDate,
          ordersDelta: 1,
          weightGramsDelta: sellerBreakdown.transportWeightGrams,
        });
      }

      // Reserve product stock (Product id ASC) and FarmerDailyCapacity ((farmerId, serviceZoneId, serviceDate) ASC)
      await reserveInventoryAndCapacityTx(
        tx,
        reservationLines,
        capacityRequests,
        expiresAt,
        buyerId
      );

      return {
        orderGroup,
        createdChildOrders,
      };
    });
  }).waitPromise;

  // PHASE B: External Gateway Call OUTSIDE DB Transaction (Review Item #2 & #3)
  const cfg = getPaymentGatewayConfig(env);
  let gatewayOrderId: string;
  try {
    gatewayOrderId = await createGatewayOrderId(cfg, phaseA.orderGroup.id, financial.totalPaise);
  } catch (gatewayErr) {
    // Immediate Compensation Transaction: release all reserved stock & FarmerDailyCapacity and mark OrderGroup/Orders FAILED
    await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx: Tx) => {
        const childOrderIds = phaseA.createdChildOrders.map((o) => o.id);
        await releaseReservationsForOrdersTx(tx, childOrderIds, {
          targetStatus: 'RELEASED',
          reason: 'PAYMENT_GATEWAY_INIT_FAILED',
          actorId: buyerId,
        });

        for (const oid of childOrderIds) {
          await tx.order.update({
            where: { id: oid },
            data: {
              status: 'FAILED',
              cancelReason: 'PAYMENT_GATEWAY_INIT_FAILED',
            },
          });
        }

        await tx.orderGroup.update({
          where: { id: phaseA.orderGroup.id },
          data: { status: 'FAILED' },
        });

        if (idemKey && tx.idempotencyRecord?.updateMany) {
          await tx.idempotencyRecord.updateMany({
            where: { userId: buyerId, scope: 'CREATE_ORDER_GROUP', key: idemKey },
            data: { status: 'FAILED' },
          });
        }
      });
    }).waitPromise;

    throw new HttpError(
      502,
      'PAYMENT_GATEWAY_UNAVAILABLE',
      `Payment gateway failed to initialize order; reserved stock and capacity have been released. (${
        (gatewayErr as Error).message
      })`
    );
  }

  // PHASE C: Short DB Transaction — Create Payment, PaymentAttempt #1, and OrderPaymentAllocation per child Order
  const finalized = await enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx: Tx) => {
      const primaryOrderId = phaseA.createdChildOrders[0]?.id ?? null;
      const payment = await tx.payment.create({
        data: {
          orderGroupId: phaseA.orderGroup.id,
          orderId: primaryOrderId,
          buyerId,
          provider: cfg.provider,
          gatewayOrderId,
          idempotencyKey: idemKey ? `pay_${idemKey}` : null,
          activeLockOrderId: primaryOrderId,
          amountPaise: financial.totalPaise,
          capturedPaise: 0,
          currency: 'INR',
          method: input.paymentMethod ?? null,
          status: 'CREATED',
          version: 1,
        },
      });

      const attempt = await tx.paymentAttempt.create({
        data: {
          paymentId: payment.id,
          attemptNumber: 1,
          gatewayOrderId,
          method: input.paymentMethod ?? null,
          status: 'INITIATED',
        },
      });

      const allocations = [];
      for (const child of phaseA.createdChildOrders) {
        const alloc = await tx.orderPaymentAllocation.create({
          data: {
            paymentId: payment.id,
            orderId: child.id,
            allocatedPaise: child.totalPaise,
            refundedPaise: 0,
            status: 'PENDING',
          },
        });
        allocations.push(alloc);
      }

      // Clear server cart items after successful order group creation
      const cart = await tx.cart.findUnique({ where: { userId: buyerId } });
      if (cart) {
        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      }

      const fullOrders = await tx.order.findMany({
        where: { orderGroupId: phaseA.orderGroup.id },
        include: ORDER_INCLUDE,
      });

      const responsePayload = {
        orderGroup: phaseA.orderGroup,
        orders: fullOrders,
        order: fullOrders[0] ?? null,
        payment: sanitizePayment(payment),
        paymentAttempt: attempt,
        allocations,
        gateway: getPublicGatewayConfig(env),
        financial,
      };

      if (idemKey && tx.idempotencyRecord?.updateMany) {
        await tx.idempotencyRecord.updateMany({
          where: { userId: buyerId, scope: 'CREATE_ORDER_GROUP', key: idemKey },
          data: {
            status: 'COMPLETED',
            responseStatus: 201,
            responseJson: JSON.stringify(responsePayload),
          },
        });
      }

      return responsePayload;
    });
  }).waitPromise;

  return finalized;
}

/**
 * Partial line-item cancellation before OUT_FOR_DELIVERY (Revision 2.1 Section 2.1).
 * Restocks the cancelled baseUnits and enqueues an exact pro-rata (or full remaining seller allocation)
 * Razorpay refund via OutboxJob with X-Refund-Idempotency.
 */
export async function cancelOrderItemPartial(
  orderId: string,
  orderItemId: string,
  actor: { id: string; role: string },
  cancelSaleUnits?: number,
  reason = 'Customer partial line-item cancellation'
) {
  return enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx: Tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });
      if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');

      const owns =
        actor.role === 'ADMIN' ||
        (actor.role === 'BUYER' && order.buyerId === actor.id) ||
        (actor.role === 'FARMER' && order.farmerId === actor.id);
      if (!owns) throw new HttpError(403, 'FORBIDDEN', 'Not authorized for this order');

      if (['OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETED', 'CANCELLED'].includes(order.status)) {
        throw new HttpError(
          409,
          'CANCELLATION_WINDOW_CLOSED',
          `Cannot cancel line items once order is ${order.status}. Submit a return request after delivery.`
        );
      }

      const item = order.items.find((it) => it.id === orderItemId);
      if (!item) throw new HttpError(404, 'ORDER_ITEM_NOT_FOUND', 'Order item not found');
      if (item.itemStatus === 'CANCELLED') {
        throw new HttpError(409, 'ITEM_ALREADY_CANCELLED', 'This line item is already cancelled');
      }

      const product = await tx.product.findUnique({ where: { id: item.productId } });
      const snap = product
        ? computeProductStockSnapshot(product)
        : { saleUnitSizeBase: 1000 };

      const totalSaleUnits = item.saleUnits || Math.max(1, Math.round(item.quantity));
      const alreadyCancelledUnits = Math.round((item.baseUnitsCancelled ?? 0) / snap.saleUnitSizeBase);
      const remainingSaleUnits = Math.max(0, totalSaleUnits - alreadyCancelledUnits);
      const unitsToCancel = cancelSaleUnits ?? remainingSaleUnits;

      if (unitsToCancel <= 0 || unitsToCancel > remainingSaleUnits) {
        throw new HttpError(
          400,
          'INVALID_CANCEL_QUANTITY',
          `Can cancel between 1 and ${remainingSaleUnits} sale units.`
        );
      }

      const baseUnitsToCancel =
        unitsToCancel === remainingSaleUnits && item.baseUnitsOrdered > 0
          ? item.baseUnitsOrdered - (item.baseUnitsCancelled ?? 0)
          : unitsToCancel * snap.saleUnitSizeBase;

      const nextBaseUnitsCancelled = (item.baseUnitsCancelled ?? 0) + baseUnitsToCancel;
      const isFullItemCancelled = unitsToCancel === remainingSaleUnits;

      // Check whether any OTHER items on this seller order remain active
      const otherActiveItems = order.items.filter(
        (it) => it.id !== item.id && it.itemStatus === 'ACTIVE'
      );
      const isEntireSellerOrderCancelled = isFullItemCancelled && otherActiveItems.length === 0;

      // Restock inventory: if reservation is still ACTIVE (unpaid), release it; if COMMITTED, restock onHandBaseUnits
      const activeRes = await tx.inventoryReservation.findFirst({
        where: { orderId: order.id, orderItemId: item.id, status: 'ACTIVE' },
      });
      if (activeRes) {
        if (isFullItemCancelled) {
          await releaseReservationsForOrdersTx(tx, [order.id], {
            targetStatus: 'RELEASED',
            reason,
            actorId: actor.id,
          });
        }
      } else {
        await restockOrWriteOffCommittedItemTx(tx, {
          productId: item.productId,
          orderId: order.id,
          baseUnits: baseUnitsToCancel,
          eventType: 'CANCEL_RESTOCK',
          actorId: actor.id,
          note: `Restocked ${baseUnitsToCancel} base units from cancelled orderItem ${item.id}`,
        });
      }

      // Compute exact integer-paise refund amount
      const lineTotal = item.lineTotalPaise ?? Math.round(item.price * item.quantity * 100);
      const itemRemainingRefundable = Math.max(0, lineTotal - (item.refundedPaise ?? 0));
      let refundAmountPaise = isFullItemCancelled
        ? itemRemainingRefundable
        : Math.floor((lineTotal * unitsToCancel) / totalSaleUnits);

      // Look up captured payment & seller allocation
      const payment = await tx.payment.findFirst({
        where: order.orderGroupId
          ? {
              OR: [
                { orderGroupId: order.orderGroupId, status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } },
                { orderId: order.id, status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } },
              ],
            }
          : { orderId: order.id, status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } },
      });

      let refundRecord: { refundId: string; amountPaise: number } | null = null;
      if (payment) {
        const allocation = await tx.orderPaymentAllocation.findUnique({
          where: {
            paymentId_orderId: {
              paymentId: payment.id,
              orderId: order.id,
            },
          },
        });

        // CRITICAL (Revision 2.1 Section 2.1): If cancelling the last active item on the seller order before dispatch,
        // refund the full remaining unrefunded seller allocation (including deliveryFee, handlingFee, platformFee)!
        if (isEntireSellerOrderCancelled && allocation) {
          refundAmountPaise = Math.max(0, allocation.allocatedPaise - allocation.refundedPaise);
        }

        if (refundAmountPaise > 0) {
          refundRecord = await createRefundAndEnqueueOutboxTx(tx, {
            paymentId: payment.id,
            orderId: order.id,
            orderItemId: item.id,
            amountPaise: refundAmountPaise,
            reason,
            idempotencyKey: `rfnd_item_${item.id}_c${nextBaseUnitsCancelled}`,
            gatewayPaymentId: payment.gatewayPaymentId,
          });
        }
      }

      const updatedItem = await tx.orderItem.update({
        where: { id: item.id },
        data: {
          baseUnitsCancelled: nextBaseUnitsCancelled,
          refundedPaise: (item.refundedPaise ?? 0) + Math.min(itemRemainingRefundable, refundAmountPaise),
          itemStatus: isFullItemCancelled ? 'CANCELLED' : 'ACTIVE',
        },
      });

      if (isEntireSellerOrderCancelled) {
        await tx.order.update({
          where: { id: order.id },
          data: {
            status: 'CANCELLED',
            cancelReason: reason,
            cancelledBy: actor.id,
          },
        });
        await revokeOrderDeliveryOtpTx(tx, order.id);
      }

      const updatedOrder = await tx.order.findUnique({
        where: { id: order.id },
        include: { items: true },
      });

      return {
        order: updatedOrder,
        orderItem: updatedItem,
        refund: refundRecord,
      };
    });
  }).waitPromise;
}

export interface Actor {
  id: string;
  role: string;
}

export async function changeOrderStatus(orderId: string, actor: Actor, status: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true, batch: true, buyer: true },
  });
  if (!order) throw new HttpError(404, 'NOT_FOUND', 'Order not found');

  const owns =
    actor.role === 'ADMIN' ||
    actor.role === 'RIDER' ||
    (actor.role === 'FARMER' && order.farmerId === actor.id) ||
    (actor.role === 'BUYER' && order.buyerId === actor.id);
  if (!owns) throw new HttpError(403, 'FORBIDDEN', 'Not authorized for this order');

  // Support both legacy v1 transitions and v2 OUT_FOR_DELIVERY dispatch transition
  if (status === 'OUT_FOR_DELIVERY') {
    if (!['FARMER', 'RIDER', 'ADMIN'].includes(actor.role)) {
      throw new HttpError(403, 'FORBIDDEN', 'Only farmer, rider, or admin can dispatch an order');
    }
    if (!['READY', 'PACKED', 'PROCESSING', 'ACCEPTED'].includes(order.status)) {
      throw new HttpError(409, 'ILLEGAL_TRANSITION', `Cannot transition ${order.status} -> OUT_FOR_DELIVERY`);
    }
  } else {
    const t = checkTransition(actor.role, order.status, status);
    if (!t.ok) {
      throw new HttpError(t.httpStatus, t.httpStatus === 409 ? 'ILLEGAL_TRANSITION' : 'FORBIDDEN', t.error);
    }
  }

  if (order.batch) {
    const b = order.batch.status;
    if (['PROCESSING', 'READY'].includes(status) && b === 'OPEN') {
      throw new HttpError(
        409,
        'BATCH_OPEN',
        'The shipment batch is still open. It locks at the minimum quantity or at the cutoff.'
      );
    }
    if (status === 'CANCELLED' && actor.role === 'BUYER' && b !== 'OPEN') {
      throw new HttpError(
        409,
        'BATCH_LOCKED',
        'This order is in a locked shipment batch. Contact the farmer or admin to cancel.'
      );
    }
  }

  try {
    return await enqueueSqliteWrite(async (signal) => {
      if (signal.aborted) {
        throw new HttpError(503, 'BUSY_RETRY', 'Server is busy updating orders. Please retry.');
      }
      return prisma.$transaction(
        async (tx: Tx) => {
          const g = await tx.order.updateMany({
            where: { id: orderId, status: order.status },
            data: { status },
          });
          if (g.count !== 1) {
            throw new HttpError(
              409,
              'ILLEGAL_TRANSITION',
              'Order was changed by someone else. Reload and retry.'
            );
          }

          if (tx.orderStatusEvent?.create) {
            await tx.orderStatusEvent.create({
              data: {
                orderId: order.id,
                fromStatus: order.status,
                toStatus: status,
                actorId: actor.id,
                actorRole: actor.role,
              },
            });
          }

          // Issue 240-minute DELIVERY_HANDOFF OTP when order transitions to OUT_FOR_DELIVERY or READY
          if (status === 'OUT_FOR_DELIVERY' || status === 'READY') {
            const targetPhone = order.buyer?.mobile || '+919876543210';
            if (typeof tx.otpChallenge?.create === 'function') {
              await issueOrResendOtpTx(tx, {
                purpose: 'DELIVERY_HANDOFF',
                targetPhone,
                userId: order.buyerId,
                orderId: order.id,
              }).catch(() => undefined);
            }
          }

          if (status === 'CANCELLED') {
            await revokeOrderDeliveryOtpTx(tx, order.id).catch(() => undefined);

            const activeResCount = tx.inventoryReservation?.count
              ? await tx.inventoryReservation.count({
                  where: { orderId: order.id, status: 'ACTIVE' },
                })
              : 0;

            if (activeResCount > 0) {
              await releaseReservationsForOrdersTx(tx, [order.id], {
                targetStatus: 'RELEASED',
                reason: 'Order cancelled before payment capture',
                actorId: actor.id,
              });
            } else {
              for (const it of order.items) {
                const product = await tx.product.findUnique({ where: { id: it.productId } });
                if (!product) continue;
                if (it.quantityKg != null && isWeightUnit(product.unit)) {
                  const upd = await tx.product.update({
                    where: { id: product.id },
                    data: { quantityKg: { increment: it.quantityKg } },
                  });
                  const newQty = syncDisplayQuantity(product, upd.quantityKg ?? 0);
                  const newOnHandBase =
                    Math.round((upd.quantityKg ?? 0) * 1000) + (product.reservedBaseUnits ?? 0);
                  await tx.product.update({
                    where: { id: product.id },
                    data: {
                      quantity: newQty,
                      onHandBaseUnits: newOnHandBase,
                    },
                  });
                } else {
                  const upd = await tx.product.update({
                    where: { id: product.id },
                    data: { quantity: { increment: it.quantity } },
                  });
                  const meta = resolveCanonicalUnitMetadata(product.unit, {
                    saleUnitSizeBase: product.saleUnitSizeBase ?? undefined,
                  });
                  await tx.product.update({
                    where: { id: product.id },
                    data: {
                      onHandBaseUnits:
                        quantityToBaseUnits(upd.quantity, product.unit, meta.saleUnitSizeBase) +
                        (product.reservedBaseUnits ?? 0),
                    },
                  });
                }
              }
            }

            if (order.batchId && order.quantityKg) {
              await afterOrderCancelledTx(tx, order.batchId, order.quantityKg);
            }
            await refundOrderPaymentsTx(tx, orderId, 'Order cancelled');
          }

          const other = actor.id === order.farmerId ? order.buyerId : order.farmerId;
          await tx.notification.create({
            data: {
              userId: other,
              type: 'ORDER_UPDATE',
              title: 'Order Status Updated',
              message: `Order #${order.id.slice(-8)} is now ${status}.`,
              data: JSON.stringify({ orderId: order.id }),
            },
          });

          return tx.order.findUnique({
            where: { id: orderId },
            include: { items: true, batch: true },
          });
        },
        { timeout: 15000, maxWait: 10000 }
      );
    }).waitPromise;
  } catch (e) {
    if (isTxBusyOrTimeoutError(e)) {
      throw new HttpError(503, 'BUSY_RETRY', 'Server is busy updating orders. Please retry.');
    }
    throw e;
  }
}
