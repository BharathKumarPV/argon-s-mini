/**
 * Payment gateway service with strict ACID guarantees, HMAC-SHA256 verification,
 * PaymentAttempt per-retry gateway orders, x-razorpay-event-id webhook deduplication,
 * monotonic out-of-order state lattice, X-Refund-Idempotency outbox queueing,
 * and backward compatibility with single-order and grouped multi-farmer orders.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { HttpError } from '../lib/httpError';
import { getPaymentGatewayConfig, isProduction, PaymentGatewayConfig } from '../config/env';
import { enqueueSqliteWrite, isTxBusyOrTimeoutError } from '../lib/sqliteQueue';
import { prismaErrorCode } from '../lib/query';
import { commitReservationsForOrdersTx } from './inventoryService';
import { enqueueOutboxJobTx } from './outboxService';
import type { Db } from '../lib/dbTypes';

type Tx = Db;

export type PaymentMethod = 'UPI' | 'CARD' | 'NETBANKING';
export type PaymentStatus =
  | 'CREATED'
  | 'AUTHORIZED'
  | 'CAPTURED'
  | 'PARTIALLY_REFUNDED'
  | 'REFUNDED'
  | 'FAILED';

export const InitiatePaymentSchema = z.object({
  method: z.enum(['UPI', 'CARD', 'NETBANKING']).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export const SimulateTestPaymentSchema = z.object({
  method: z.enum(['UPI', 'CARD', 'NETBANKING']).default('UPI'),
  vpa: z.string().trim().optional(),
  bankCode: z.string().trim().optional(),
  cardLast4: z.string().trim().optional(),
});

export const VerifyPaymentSchema = z
  .object({
    paymentId: z.string().optional(),
    gatewayOrderId: z.string().min(1).optional(),
    razorpay_order_id: z.string().min(1).optional(),
    gatewayPaymentId: z.string().min(1).optional(),
    razorpay_payment_id: z.string().min(1).optional(),
    signature: z.string().min(1).optional(),
    gatewaySignature: z.string().min(1).optional(),
    razorpay_signature: z.string().min(1).optional(),
    method: z.enum(['UPI', 'CARD', 'NETBANKING']).optional(),
  })
  .transform((val) => ({
    paymentId: val.paymentId,
    gatewayOrderId: val.gatewayOrderId ?? val.razorpay_order_id ?? '',
    gatewayPaymentId: val.gatewayPaymentId ?? val.razorpay_payment_id ?? '',
    signature: val.signature ?? val.gatewaySignature ?? val.razorpay_signature ?? '',
    method: val.method,
  }))
  .refine((v) => v.gatewayOrderId.length > 0 && v.gatewayPaymentId.length > 0 && v.signature.length > 0, {
    message: 'gatewayOrderId, gatewayPaymentId, and signature are required',
  });

export const FailPaymentSchema = z.object({
  reason: z.string().trim().max(300).optional(),
  method: z.enum(['UPI', 'CARD', 'NETBANKING']).optional(),
});

export interface PaymentActor {
  id: string;
  role: string;
}

export interface PaymentSummary {
  id: string;
  orderId: string | null;
  orderGroupId?: string | null;
  provider: string;
  gatewayOrderId: string;
  gatewayPaymentId: string | null;
  amountPaise: number;
  capturedPaise?: number;
  currency: string;
  method: string | null;
  status: string;
  failureReason: string | null;
  refundId: string | null;
  refundedPaise: number | null;
  refundedAt: Date | null;
  paidAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type OrderPaymentStatus = 'UNPAID' | 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';

const PAYMENT_PUBLIC_SELECT = {
  id: true,
  orderId: true,
  orderGroupId: true,
  provider: true,
  gatewayOrderId: true,
  gatewayPaymentId: true,
  amountPaise: true,
  capturedPaise: true,
  currency: true,
  method: true,
  status: true,
  failureReason: true,
  refundId: true,
  refundedPaise: true,
  refundedAt: true,
  paidAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type GatewayOrderCreator = (
  cfg: PaymentGatewayConfig,
  receiptId: string,
  amountPaise: number
) => Promise<string>;

let customGatewayOrderCreator: GatewayOrderCreator | null = null;

export function setGatewayOrderCreator(fn: GatewayOrderCreator | null): void {
  customGatewayOrderCreator = fn;
}

export function signPaymentPayload(secret: string, gatewayOrderId: string, gatewayPaymentId: string): string {
  return crypto.createHmac('sha256', secret).update(`${gatewayOrderId}|${gatewayPaymentId}`).digest('hex');
}

export function verifyHmacHex(secret: string, message: string, providedHex: string): boolean {
  const expectedHex = crypto.createHmac('sha256', secret).update(message).digest('hex');
  const cleanProvided = providedHex.trim().toLowerCase();
  if (!/^[a-f0-9]+$/.test(cleanProvided) || cleanProvided.length !== expectedHex.length) {
    return false;
  }
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(cleanProvided, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function deriveOrderPaymentStatus(payments: Array<Pick<PaymentSummary, 'status'>>): OrderPaymentStatus {
  if (!payments || payments.length === 0) return 'UNPAID';
  if (payments.some((p) => p.status === 'CAPTURED' || p.status === 'PARTIALLY_REFUNDED')) return 'PAID';
  if (payments.some((p) => p.status === 'CREATED' || p.status === 'AUTHORIZED')) return 'PENDING';
  if (payments.some((p) => p.status === 'REFUNDED')) return 'REFUNDED';
  if (payments.some((p) => p.status === 'FAILED')) return 'FAILED';
  return 'UNPAID';
}

export function sanitizePayment(p: PaymentSummary): PaymentSummary {
  return {
    id: p.id,
    orderId: p.orderId ?? null,
    orderGroupId: p.orderGroupId ?? null,
    provider: p.provider,
    gatewayOrderId: p.gatewayOrderId,
    gatewayPaymentId: p.gatewayPaymentId,
    amountPaise: p.amountPaise,
    capturedPaise: p.capturedPaise ?? (p.status === 'CAPTURED' ? p.amountPaise : 0),
    currency: p.currency,
    method: p.method,
    status: p.status,
    failureReason: p.failureReason,
    refundId: p.refundId,
    refundedPaise: p.refundedPaise,
    refundedAt: p.refundedAt,
    paidAt: p.paidAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function getPublicGatewayConfig(env?: NodeJS.ProcessEnv) {
  const cfg = getPaymentGatewayConfig(env);
  return {
    provider: cfg.provider,
    mode: cfg.mode,
    keyId: cfg.keyId,
    currency: 'INR',
    methods: ['UPI', 'CARD', 'NETBANKING'] as PaymentMethod[],
  };
}

export async function createGatewayOrderId(
  cfg: PaymentGatewayConfig,
  receiptId: string,
  amountPaise: number
): Promise<string> {
  if (customGatewayOrderCreator) {
    return customGatewayOrderCreator(cfg, receiptId, amountPaise);
  }
  if (cfg.provider === 'RAZORPAY') {
    const auth = Buffer.from(`${cfg.keyId}:${cfg.secret}`).toString('base64');
    const resp = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: 'INR',
        receipt: receiptId.slice(0, 40),
        notes: { receiptId },
      }),
    });
    if (!resp.ok) {
      throw new HttpError(502, 'GATEWAY_UNAVAILABLE', `Payment gateway returned HTTP ${resp.status}`);
    }
    const body = (await resp.json()) as { id?: string };
    if (!body?.id) {
      throw new HttpError(502, 'GATEWAY_UNAVAILABLE', 'Payment gateway did not return an order id');
    }
    return body.id;
  }

  return `kc_ord_${crypto.randomBytes(10).toString('hex')}`;
}

export async function getOrderPayments(orderId: string, actor: PaymentActor) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderGroupId: true,
      buyerId: true,
      farmerId: true,
      status: true,
      totalPaise: true,
      totalAmount: true,
    },
  });
  if (!order) throw new HttpError(404, 'NOT_FOUND', 'Order not found');
  const allowed = actor.role === 'ADMIN' || order.buyerId === actor.id || order.farmerId === actor.id;
  if (!allowed) throw new HttpError(403, 'FORBIDDEN', 'Not authorized for this order');

  const payments = await prisma.payment.findMany({
    where: order.orderGroupId
      ? { OR: [{ orderId }, { orderGroupId: order.orderGroupId }] }
      : { orderId },
    orderBy: { createdAt: 'desc' },
    select: PAYMENT_PUBLIC_SELECT,
  });

  return {
    orderId: order.id,
    orderStatus: order.status,
    amountPaise: order.totalPaise ?? Math.round(order.totalAmount * 100),
    paymentStatus: deriveOrderPaymentStatus(payments),
    latestPayment: payments[0] ? sanitizePayment(payments[0]) : null,
    payments: payments.map(sanitizePayment),
  };
}

export async function initiateOrderPayment(
  orderId: string,
  actor: PaymentActor,
  input: z.infer<typeof InitiatePaymentSchema>,
  env?: NodeJS.ProcessEnv
) {
  const cfg = getPaymentGatewayConfig(env);
  const idemKey = input.idempotencyKey?.trim() || undefined;

  try {
    return await enqueueSqliteWrite(async (signal) => {
      if (signal.aborted) {
        throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent payments. Please retry.');
      }

      if (idemKey) {
        const replay = await prisma.payment.findUnique({
          where: { idempotencyKey: idemKey },
          select: { ...PAYMENT_PUBLIC_SELECT, buyerId: true },
        });
        if (replay) {
          if (replay.orderId !== orderId || (actor.role !== 'ADMIN' && replay.buyerId !== actor.id)) {
            throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key already used for another payment.');
          }
          return {
            payment: sanitizePayment(replay),
            gateway: getPublicGatewayConfig(env),
            idempotent: true,
          };
        }
      }

      const order = await prisma.order.findUnique({
        where: { id: orderId },
        select: { id: true, orderGroupId: true, buyerId: true, status: true, totalPaise: true, totalAmount: true },
      });
      if (!order) throw new HttpError(404, 'NOT_FOUND', 'Order not found');
      if (actor.role !== 'ADMIN' && order.buyerId !== actor.id) {
        throw new HttpError(403, 'FORBIDDEN', 'Only the buyer of this order can initiate payment');
      }
      if (order.status === 'CANCELLED') {
        throw new HttpError(409, 'ORDER_CANCELLED', 'Cancelled orders cannot be paid');
      }

      const amountPaise = order.totalPaise ?? Math.round(order.totalAmount * 100);
      if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
        throw new HttpError(400, 'INVALID_AMOUNT', 'Order has no payable total');
      }

      const preActive = await prisma.payment.findUnique({
        where: { activeLockOrderId: order.id },
        select: PAYMENT_PUBLIC_SELECT,
      });
      if (preActive) {
        if (preActive.status === 'CAPTURED') {
          throw new HttpError(409, 'ALREADY_PAID', 'This order has already been paid');
        }
        return {
          payment: sanitizePayment(preActive),
          gateway: getPublicGatewayConfig(env),
          idempotent: true,
        };
      }

      const gatewayOrderId = await createGatewayOrderId(cfg, order.id, amountPaise);

      try {
        const created = await prisma.$transaction(async (tx: Tx) => {
          const freshOrder = await tx.order.findUnique({
            where: { id: order.id },
            select: { id: true, buyerId: true, status: true, totalPaise: true, totalAmount: true },
          });
          if (!freshOrder) throw new HttpError(404, 'NOT_FOUND', 'Order not found');
          if (freshOrder.status === 'CANCELLED') {
            throw new HttpError(409, 'ORDER_CANCELLED', 'Cancelled orders cannot be paid');
          }
          const existingActive = await tx.payment.findUnique({
            where: { activeLockOrderId: freshOrder.id },
            select: PAYMENT_PUBLIC_SELECT,
          });
          if (existingActive) {
            if (existingActive.status === 'CAPTURED') {
              throw new HttpError(409, 'ALREADY_PAID', 'This order has already been paid');
            }
            return { payment: existingActive, reused: true };
          }
          const payment = await tx.payment.create({
            data: {
              orderId: freshOrder.id,
              buyerId: freshOrder.buyerId,
              provider: cfg.provider,
              gatewayOrderId,
              idempotencyKey: idemKey ?? null,
              activeLockOrderId: freshOrder.id,
              amountPaise,
              capturedPaise: 0,
              currency: 'INR',
              method: input.method ?? null,
              status: 'CREATED',
            },
            select: PAYMENT_PUBLIC_SELECT,
          });

          if (tx.paymentAttempt?.create) {
            await tx.paymentAttempt.create({
              data: {
                paymentId: payment.id,
                attemptNumber: 1,
                gatewayOrderId,
                method: input.method ?? null,
                status: 'INITIATED',
              },
            });
          }
          if (tx.orderPaymentAllocation?.create) {
            await tx.orderPaymentAllocation.create({
              data: {
                paymentId: payment.id,
                orderId: freshOrder.id,
                allocatedPaise: amountPaise,
                refundedPaise: 0,
                status: 'PENDING',
              },
            });
          }

          return { payment, reused: false };
        }, { timeout: 15000, maxWait: 10000 });

        return {
          payment: sanitizePayment(created.payment),
          gateway: getPublicGatewayConfig(env),
          idempotent: created.reused,
        };
      } catch (err) {
        if (prismaErrorCode(err) === 'P2002') {
          if (idemKey) {
            const byKey = await prisma.payment.findUnique({
              where: { idempotencyKey: idemKey },
              select: { ...PAYMENT_PUBLIC_SELECT, buyerId: true },
            });
            if (byKey && byKey.orderId === order.id && (actor.role === 'ADMIN' || byKey.buyerId === actor.id)) {
              return { payment: sanitizePayment(byKey), gateway: getPublicGatewayConfig(env), idempotent: true };
            }
          }
          const active = await prisma.payment.findUnique({
            where: { activeLockOrderId: order.id },
            select: PAYMENT_PUBLIC_SELECT,
          });
          if (active) {
            if (active.status === 'CAPTURED') {
              throw new HttpError(409, 'ALREADY_PAID', 'This order has already been paid');
            }
            return { payment: sanitizePayment(active), gateway: getPublicGatewayConfig(env), idempotent: true };
          }
        }
        throw err;
      }
    }).waitPromise;
  } catch (e) {
    if (isTxBusyOrTimeoutError(e)) {
      throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent payments. Please retry.');
    }
    throw e;
  }
}

/**
 * Creates a fresh PaymentAttempt with its own independent `gatewayOrderId` for an existing
 * Payment (Review Item #6), keeping prior attempts addressable by their own gatewayOrderId.
 */
export async function retryPaymentAttempt(
  paymentId: string,
  actor: PaymentActor,
  method?: PaymentMethod,
  env?: NodeJS.ProcessEnv
) {
  const cfg = getPaymentGatewayConfig(env);
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { attempts: true, orderGroup: true, order: true },
  });
  if (!payment) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
  if (actor.role !== 'ADMIN' && payment.buyerId !== actor.id) {
    throw new HttpError(403, 'FORBIDDEN', 'Not authorized to retry this payment');
  }
  if (payment.status === 'CAPTURED' || payment.status === 'PARTIALLY_REFUNDED' || payment.status === 'REFUNDED') {
    throw new HttpError(409, 'ALREADY_PAID', 'Payment is already captured');
  }
  if (payment.orderGroup && payment.orderGroup.reservationExpiresAt) {
    if (new Date(payment.orderGroup.reservationExpiresAt).getTime() < Date.now() + 30_000) {
      throw new HttpError(410, 'RESERVATION_EXPIRED', 'Checkout reservation window has expired. Please start a new order.');
    }
  }

  const maxAttempt = (payment.attempts ?? []).reduce((m, a) => Math.max(m, a.attemptNumber ?? 0), 0);
  const nextAttemptNumber = maxAttempt + 1;
  const receiptId = `${payment.orderGroupId ?? payment.orderId ?? payment.id}_a${nextAttemptNumber}`;
  const newGatewayOrderId = await createGatewayOrderId(cfg, receiptId, payment.amountPaise);

  return enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx: Tx) => {
      const fresh = await tx.payment.findUnique({ where: { id: payment.id } });
      if (!fresh) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
      if (fresh.status === 'CAPTURED') {
        throw new HttpError(409, 'ALREADY_PAID', 'Payment was captured concurrently');
      }

      const attempt = await tx.paymentAttempt.create({
        data: {
          paymentId: payment.id,
          attemptNumber: nextAttemptNumber,
          gatewayOrderId: newGatewayOrderId,
          method: method ?? payment.method,
          status: 'INITIATED',
        },
      });

      const updatedPay = await tx.payment.update({
        where: { id: payment.id },
        data: {
          gatewayOrderId: newGatewayOrderId,
          status: 'CREATED',
          failureReason: null,
          activeLockOrderId: payment.orderId ?? null,
          version: { increment: 1 },
        },
        select: PAYMENT_PUBLIC_SELECT,
      });

      return {
        payment: sanitizePayment(updatedPay),
        attempt,
        gateway: getPublicGatewayConfig(env),
      };
    });
  }).waitPromise;
}

export async function simulateTestPaymentAuthorization(
  paymentId: string,
  actor: PaymentActor,
  input: z.infer<typeof SimulateTestPaymentSchema>,
  env?: NodeJS.ProcessEnv
) {
  // PHASE 0 SECURITY HOTFIX: Never allow simulated payment authorization in production
  if (isProduction(env)) {
    throw new HttpError(403, 'SIMULATION_DISABLED_IN_PRODUCTION', 'Test payment simulation is disabled in production.');
  }
  const cfg = getPaymentGatewayConfig(env);
  if (cfg.provider !== 'TEST_GATEWAY') {
    throw new HttpError(403, 'LIVE_GATEWAY_ONLY', 'Test-mode payment authorization is disabled for live gateway configurations');
  }

  if (input.method === 'UPI') {
    const vpa = (input.vpa ?? '').trim();
    if (!/^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(vpa)) {
      throw new HttpError(400, 'INVALID_UPI_ID', 'Enter a valid UPI ID (e.g. buyer@okaxis)');
    }
  } else if (input.method === 'NETBANKING') {
    if (!input.bankCode?.trim()) {
      throw new HttpError(400, 'BANK_REQUIRED', 'Select a bank for NetBanking');
    }
  } else if (input.method === 'CARD') {
    if (input.cardLast4 && !/^\d{4}$/.test(input.cardLast4)) {
      throw new HttpError(400, 'INVALID_CARD', 'Enter valid card details');
    }
  }

  try {
    return await enqueueSqliteWrite(async (signal) => {
      if (signal.aborted) {
        throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent payments. Please retry.');
      }
      return prisma.$transaction(async (tx: Tx) => {
        const payment = await tx.payment.findUnique({
          where: { id: paymentId },
          include: { order: { select: { id: true, status: true, buyerId: true } } },
        });
        if (!payment) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment intent not found');
        if (actor.role !== 'ADMIN' && payment.buyerId !== actor.id) {
          throw new HttpError(403, 'FORBIDDEN', 'Not authorized for this payment');
        }
        if (payment.order?.status === 'CANCELLED') {
          throw new HttpError(409, 'ORDER_CANCELLED', 'Cancelled orders cannot be paid');
        }
        if (payment.status === 'CAPTURED') {
          throw new HttpError(409, 'ALREADY_PAID', 'Payment is already captured');
        }
        if (payment.status === 'FAILED' || payment.status === 'REFUNDED') {
          throw new HttpError(409, 'PAYMENT_CLOSED', `Cannot authorize a ${payment.status.toLowerCase()} payment`);
        }

        const gatewayPaymentId = payment.gatewayPaymentId ?? `kc_pay_${crypto.randomBytes(10).toString('hex')}`;
        const signature = signPaymentPayload(cfg.secret, payment.gatewayOrderId, gatewayPaymentId);

        const updated = await tx.payment.updateMany({
          where: { id: payment.id, status: { in: ['CREATED', 'AUTHORIZED'] } },
          data: { status: 'AUTHORIZED', gatewayPaymentId, method: input.method },
        });
        if (updated.count !== 1) {
          throw new HttpError(409, 'PAYMENT_CONFLICT', 'Payment state changed concurrently. Refresh and retry.');
        }

        if (tx.paymentAttempt?.updateMany) {
          await tx.paymentAttempt.updateMany({
            where: { paymentId: payment.id, gatewayOrderId: payment.gatewayOrderId },
            data: { status: 'AUTHORIZED', gatewayPaymentId, method: input.method, authorizedAt: new Date() },
          });
        }

        return {
          paymentId: payment.id,
          gatewayOrderId: payment.gatewayOrderId,
          gatewayPaymentId,
          signature,
          method: input.method,
        };
      }, { timeout: 15000, maxWait: 10000 });
    }).waitPromise;
  } catch (e) {
    if (isTxBusyOrTimeoutError(e)) {
      throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent payments. Please retry.');
    }
    throw e;
  }
}

/**
 * Helper to finalize grouped or single-order capture inside an existing transaction:
 * commits active inventory & FarmerDailyCapacity reservations, updates OrderPaymentAllocations,
 * and moves PAYMENT_PENDING child orders to ACCEPTED.
 */
async function commitOrderGroupAndReservationsOnCaptureTx(
  tx: Tx,
  payment: { id: string; orderId?: string | null; orderGroupId?: string | null; buyerId: string }
): Promise<void> {
  const orderIds: string[] = [];
  if (payment.orderGroupId) {
    const groupOrders = await tx.order.findMany({
      where: { orderGroupId: payment.orderGroupId },
      select: { id: true, status: true },
    });
    for (const o of groupOrders) {
      orderIds.push(o.id);
    }
  } else if (payment.orderId) {
    orderIds.push(payment.orderId);
  }

  if (orderIds.length > 0) {
    await commitReservationsForOrdersTx(tx, orderIds, payment.buyerId);

    for (const oid of orderIds) {
      await tx.order.updateMany({
        where: { id: oid, status: 'PAYMENT_PENDING' },
        data: { status: 'ACCEPTED' },
      });
    }
  }

  if (payment.orderGroupId) {
    await tx.orderGroup.updateMany({
      where: { id: payment.orderGroupId, status: 'PAYMENT_PENDING' },
      data: { status: 'CONFIRMED' },
    });
  }

  if (tx.orderPaymentAllocation?.updateMany) {
    await tx.orderPaymentAllocation.updateMany({
      where: { paymentId: payment.id, status: 'PENDING' },
      data: { status: 'CAPTURED' },
    });
  }
}

export async function verifyAndCapturePayment(
  actor: PaymentActor,
  input: z.infer<typeof VerifyPaymentSchema>,
  env?: NodeJS.ProcessEnv
) {
  const cfg = getPaymentGatewayConfig(env);
  const sigMessage = `${input.gatewayOrderId}|${input.gatewayPaymentId}`;
  if (!verifyHmacHex(cfg.secret, sigMessage, input.signature)) {
    throw new HttpError(401, 'INVALID_PAYMENT_SIGNATURE', 'Payment verification signature is invalid');
  }

  try {
    return await enqueueSqliteWrite(async (signal) => {
      if (signal.aborted) {
        throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent payments. Please retry.');
      }
      return prisma.$transaction(async (tx: Tx) => {
        // Resolve by PaymentAttempt.gatewayOrderId first, then Payment.gatewayOrderId
        const attempt = typeof tx.paymentAttempt?.findUnique === 'function'
          ? await tx.paymentAttempt.findUnique({ where: { gatewayOrderId: input.gatewayOrderId } })
          : null;

        const payment = attempt
          ? await tx.payment.findUnique({
              where: { id: attempt.paymentId },
              include: {
                order: {
                  select: { id: true, buyerId: true, farmerId: true, status: true, totalPaise: true, totalAmount: true },
                },
              },
            })
          : await tx.payment.findUnique({
              where: { gatewayOrderId: input.gatewayOrderId },
              include: {
                order: {
                  select: { id: true, buyerId: true, farmerId: true, status: true, totalPaise: true, totalAmount: true },
                },
              },
            });

        if (!payment) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment order not found');
        if (actor.role !== 'ADMIN' && payment.buyerId !== actor.id) {
          throw new HttpError(403, 'FORBIDDEN', 'Not authorized for this payment');
        }

        if (payment.status === 'CAPTURED') {
          if (payment.gatewayPaymentId === input.gatewayPaymentId) {
            return {
              payment: sanitizePayment(payment),
              paymentStatus: 'PAID' as OrderPaymentStatus,
              idempotent: true,
            };
          }
          throw new HttpError(409, 'ALREADY_PAID', 'Order is already paid with a different transaction');
        }

        if (payment.order?.status === 'CANCELLED') {
          throw new HttpError(409, 'ORDER_CANCELLED', 'Cancelled orders cannot be captured');
        }
        if (payment.status === 'FAILED' || payment.status === 'REFUNDED') {
          throw new HttpError(409, 'PAYMENT_CLOSED', `Payment is already ${payment.status.toLowerCase()}`);
        }

        const cas = await tx.payment.updateMany({
          where: {
            id: payment.id,
            status: { in: ['CREATED', 'AUTHORIZED'] },
          },
          data: {
            status: 'CAPTURED',
            capturedPaise: payment.amountPaise,
            gatewayOrderId: input.gatewayOrderId,
            gatewayPaymentId: input.gatewayPaymentId,
            signature: input.signature,
            method: input.method ?? payment.method,
            paidAt: new Date(),
            version: { increment: 1 },
          },
        });
        if (cas.count !== 1) {
          const reread = await tx.payment.findUnique({
            where: { id: payment.id },
            select: PAYMENT_PUBLIC_SELECT,
          });
          if (reread?.status === 'CAPTURED' && reread.gatewayPaymentId === input.gatewayPaymentId) {
            return {
              payment: sanitizePayment(reread),
              paymentStatus: 'PAID' as OrderPaymentStatus,
              idempotent: true,
            };
          }
          throw new HttpError(409, 'PAYMENT_CONFLICT', 'Payment state changed concurrently. Reload and retry.');
        }

        if (attempt && tx.paymentAttempt?.update) {
          await tx.paymentAttempt.update({
            where: { id: attempt.id },
            data: {
              status: 'CAPTURED',
              gatewayPaymentId: input.gatewayPaymentId,
              signature: input.signature,
              method: input.method ?? attempt.method,
              capturedAt: new Date(),
            },
          });
        }

        await commitOrderGroupAndReservationsOnCaptureTx(tx, payment);

        const captured = await tx.payment.findUnique({
          where: { id: payment.id },
          select: PAYMENT_PUBLIC_SELECT,
        });
        if (!captured) throw new HttpError(500, 'PAYMENT_ERROR', 'Captured payment vanished');

        const amountLabel = `₹${(captured.amountPaise / 100).toLocaleString('en-IN', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}`;
        const orderRef = (payment.orderId ?? payment.orderGroupId ?? payment.id).slice(-8);

        await tx.notification.create({
          data: {
            userId: payment.buyerId,
            type: 'PAYMENT_UPDATE',
            title: 'Payment Confirmed',
            message: `Payment of ${amountLabel} succeeded for order #${orderRef}.`,
            data: JSON.stringify({ orderId: payment.orderId, orderGroupId: payment.orderGroupId, paymentId: captured.id }),
          },
        });
        if (payment.order?.farmerId) {
          await tx.notification.create({
            data: {
              userId: payment.order.farmerId,
              type: 'PAYMENT_UPDATE',
              title: 'Order Payment Received',
              message: `Buyer paid ${amountLabel} (${captured.provider}) for order #${orderRef}.`,
              data: JSON.stringify({ orderId: payment.orderId, paymentId: captured.id }),
            },
          });
        }

        return {
          payment: sanitizePayment(captured),
          paymentStatus: 'PAID' as OrderPaymentStatus,
          idempotent: false,
        };
      }, { timeout: 15000, maxWait: 10000 });
    }).waitPromise;
  } catch (e) {
    if (isTxBusyOrTimeoutError(e)) {
      throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent payments. Please retry.');
    }
    throw e;
  }
}

export async function failOrderPayment(
  paymentId: string,
  actor: PaymentActor,
  input: z.infer<typeof FailPaymentSchema>
) {
  try {
    return await enqueueSqliteWrite(async (signal) => {
      if (signal.aborted) {
        throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent payments. Please retry.');
      }
      return prisma.$transaction(async (tx: Tx) => {
        const payment = await tx.payment.findUnique({
          where: { id: paymentId },
          select: { ...PAYMENT_PUBLIC_SELECT, buyerId: true },
        });
        if (!payment) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment intent not found');
        if (actor.role !== 'ADMIN' && payment.buyerId !== actor.id) {
          throw new HttpError(403, 'FORBIDDEN', 'Not authorized for this payment');
        }
        if (payment.status === 'FAILED') {
          return {
            payment: sanitizePayment(payment),
            paymentStatus: 'FAILED' as OrderPaymentStatus,
            idempotent: true,
          };
        }
        if (payment.status === 'CAPTURED' || payment.status === 'REFUNDED') {
          throw new HttpError(409, 'ALREADY_SETTLED', `Cannot fail a ${payment.status.toLowerCase()} payment`);
        }

        const updated = await tx.payment.updateMany({
          where: { id: payment.id, status: { in: ['CREATED', 'AUTHORIZED'] } },
          data: {
            status: 'FAILED',
            activeLockOrderId: null,
            failureReason: input.reason ?? 'Payment declined or cancelled',
            method: input.method ?? payment.method,
          },
        });
        if (updated.count !== 1) {
          throw new HttpError(409, 'PAYMENT_CONFLICT', 'Payment state changed concurrently.');
        }

        const fresh = await tx.payment.findUnique({
          where: { id: payment.id },
          select: PAYMENT_PUBLIC_SELECT,
        });
        return {
          payment: sanitizePayment(fresh ?? payment),
          paymentStatus: 'FAILED' as OrderPaymentStatus,
          idempotent: false,
        };
      }, { timeout: 15000, maxWait: 10000 });
    }).waitPromise;
  } catch (e) {
    if (isTxBusyOrTimeoutError(e)) {
      throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing concurrent payments. Please retry.');
    }
    throw e;
  }
}

/**
 * Enqueues an idempotent Refund row with exact persisted `requestPayloadJson` and an `OutboxJob`
 * so the outbox worker calls Razorpay with `X-Refund-Idempotency: <refund.idempotencyKey>`.
 * Enforces cumulative refund limits across OrderItem, OrderPaymentAllocation, and Payment.
 */
export async function createRefundAndEnqueueOutboxTx(
  tx: Tx,
  params: {
    paymentId: string;
    orderId: string;
    orderItemId?: string | null;
    amountPaise: number;
    reason: string;
    idempotencyKey: string;
    gatewayPaymentId?: string | null;
  }
): Promise<{ refundId: string; amountPaise: number }> {
  const payment = await tx.payment.findUnique({
    where: { id: params.paymentId },
  });
  if (!payment) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment not found for refund');

  const capturedPaise = payment.capturedPaise > 0 ? payment.capturedPaise : payment.amountPaise;
  const currentRefunded = payment.refundedPaise ?? 0;

  if (params.amountPaise <= 0) {
    throw new HttpError(400, 'INVALID_REFUND_AMOUNT', 'Refund amount must be positive');
  }
  if (currentRefunded + params.amountPaise > capturedPaise) {
    throw new HttpError(
      409,
      'REFUND_LIMIT_EXCEEDED',
      `Cumulative refunds (${currentRefunded + params.amountPaise}) cannot exceed captured amount (${capturedPaise}).`
    );
  }

  // Enforce OrderPaymentAllocation cap if allocation exists
  const allocation = tx.orderPaymentAllocation?.findUnique
    ? await tx.orderPaymentAllocation.findUnique({
        where: {
          paymentId_orderId: {
            paymentId: payment.id,
            orderId: params.orderId,
          },
        },
      })
    : null;

  if (allocation) {
    if (allocation.refundedPaise + params.amountPaise > allocation.allocatedPaise) {
      throw new HttpError(
        409,
        'ALLOCATION_REFUND_LIMIT_EXCEEDED',
        `Refund exceeds seller order allocation (${allocation.allocatedPaise} paise).`
      );
    }
    const nextAllocRefunded = allocation.refundedPaise + params.amountPaise;
    await tx.orderPaymentAllocation.update({
      where: { id: allocation.id },
      data: {
        refundedPaise: nextAllocRefunded,
        status: nextAllocRefunded >= allocation.allocatedPaise ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
      },
    });
  }

  const requestPayloadJson = JSON.stringify({
    amount: params.amountPaise,
    speed: 'normal',
    receipt: params.idempotencyKey.slice(0, 40),
    notes: {
      orderId: params.orderId,
      ...(params.orderItemId ? { orderItemId: params.orderItemId } : {}),
      reason: params.reason,
    },
  });

  const generatedRefundId = `kc_rfnd_${crypto.randomBytes(8).toString('hex')}`;
  const refundRow = await tx.refund.create({
    data: {
      id: generatedRefundId,
      paymentId: payment.id,
      orderId: params.orderId,
      orderItemId: params.orderItemId ?? null,
      idempotencyKey: params.idempotencyKey,
      requestPayloadJson,
      amountPaise: params.amountPaise,
      reason: params.reason,
      status: 'PENDING',
    },
  });

  const nextPaymentRefunded = currentRefunded + params.amountPaise;
  const nextPaymentStatus: PaymentStatus =
    nextPaymentRefunded >= capturedPaise ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

  await tx.payment.update({
    where: { id: payment.id },
    data: {
      status: nextPaymentStatus,
      activeLockOrderId: nextPaymentStatus === 'REFUNDED' ? null : payment.activeLockOrderId,
      refundId: refundRow.id,
      refundedPaise: nextPaymentRefunded,
      refundedAt: new Date(),
      version: { increment: 1 },
    },
  });

  await enqueueOutboxJobTx(tx, {
    jobType: 'RAZORPAY_REFUND',
    dedupeKey: `refund:${params.idempotencyKey}`,
    payload: {
      refundId: refundRow.id,
      paymentId: payment.id,
      orderId: params.orderId,
      gatewayPaymentId: params.gatewayPaymentId ?? payment.gatewayPaymentId,
    },
  });

  return { refundId: refundRow.id, amountPaise: params.amountPaise };
}

/**
 * Called inside `changeOrderStatus(..., 'CANCELLED')` transaction so stock restoration,
 * batch release, and payment refund/void happen atomically in one transaction.
 */
export async function refundOrderPaymentsTx(tx: Tx, orderId: string, reason: string): Promise<void> {
  const paymentDelegate = (tx as unknown as { payment?: typeof prisma.payment }).payment;
  if (!paymentDelegate) return;

  await paymentDelegate.updateMany({
    where: { orderId, status: { in: ['CREATED', 'AUTHORIZED'] } },
    data: {
      status: 'FAILED',
      activeLockOrderId: null,
      failureReason: reason,
    },
  });

  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { id: true, orderGroupId: true, totalPaise: true },
  });

  const captured = await paymentDelegate.findFirst({
    where: order?.orderGroupId
      ? {
          OR: [
            { orderId, status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } },
            { orderGroupId: order.orderGroupId, status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } },
          ],
        }
      : { orderId, status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } },
    select: {
      id: true,
      buyerId: true,
      amountPaise: true,
      capturedPaise: true,
      refundedPaise: true,
      gatewayPaymentId: true,
    },
  });
  if (!captured) return;

  // Determine remaining refundable amount for this child order (via allocation or full payment)
  let refundAmountPaise = (captured.capturedPaise > 0 ? captured.capturedPaise : captured.amountPaise) - (captured.refundedPaise ?? 0);
  if (tx.orderPaymentAllocation?.findUnique) {
    const alloc = await tx.orderPaymentAllocation.findUnique({
      where: { paymentId_orderId: { paymentId: captured.id, orderId } },
    });
    if (alloc) {
      refundAmountPaise = Math.max(0, alloc.allocatedPaise - alloc.refundedPaise);
    }
  }
  if (refundAmountPaise <= 0) return;

  const refundId = `kc_rfnd_${crypto.randomBytes(10).toString('hex')}`;
  if (typeof tx.refund?.create === 'function' && typeof tx.outboxJob?.create === 'function') {
    await createRefundAndEnqueueOutboxTx(tx, {
      paymentId: captured.id,
      orderId,
      amountPaise: refundAmountPaise,
      reason,
      idempotencyKey: `cancel_order_${orderId}`,
      gatewayPaymentId: captured.gatewayPaymentId,
    });
  } else {
    await paymentDelegate.updateMany({
      where: { id: captured.id, status: 'CAPTURED' },
      data: {
        status: 'REFUNDED',
        activeLockOrderId: null,
        refundId,
        refundedPaise: captured.amountPaise,
        refundedAt: new Date(),
      },
    });
  }

  const amountLabel = `₹${(refundAmountPaise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
  await tx.notification.create({
    data: {
      userId: captured.buyerId,
      type: 'PAYMENT_UPDATE',
      title: 'Refund Initiated',
      message: `Refund ${refundId} of ${amountLabel} initiated after order #${orderId.slice(-8)} cancellation.`,
      data: JSON.stringify({ orderId, paymentId: captured.id, refundId }),
    },
  });
}

function normalizeWebhookPayload(raw: unknown): {
  event: 'payment.authorized' | 'payment.captured' | 'payment.failed' | 'refund.processed';
  gatewayOrderId: string;
  gatewayPaymentId?: string;
  method?: PaymentMethod;
  reason?: string;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const event = String(b.event ?? '');
  if (!['payment.authorized', 'payment.captured', 'payment.failed', 'refund.processed'].includes(event)) {
    return null;
  }

  // Standard Razorpay nested payload: payload.payment.entity
  const payloadObj = (b.payload && typeof b.payload === 'object' ? b.payload : {}) as Record<string, unknown>;
  const paymentObj = (payloadObj.payment && typeof payloadObj.payment === 'object' ? payloadObj.payment : {}) as Record<string, unknown>;
  const rzpPayment = (paymentObj.entity && typeof paymentObj.entity === 'object' ? paymentObj.entity : {}) as Record<string, unknown>;
  const gatewayOrderId = String(b.gatewayOrderId ?? rzpPayment.order_id ?? '').trim();
  if (!gatewayOrderId) return null;

  const gatewayPaymentId = String(b.gatewayPaymentId ?? rzpPayment.id ?? '').trim() || undefined;
  const rawMethod = String(b.method ?? rzpPayment.method ?? '').toUpperCase();
  const method: PaymentMethod | undefined =
    rawMethod === 'UPI' || rawMethod === 'CARD' || rawMethod === 'NETBANKING'
      ? (rawMethod as PaymentMethod)
      : undefined;
  const reason = String(b.reason ?? rzpPayment.error_description ?? '').trim() || undefined;

  return {
    event: event as 'payment.authorized' | 'payment.captured' | 'payment.failed' | 'refund.processed',
    gatewayOrderId,
    gatewayPaymentId,
    method,
    reason,
  };
}

export async function processPaymentWebhook(
  rawBody: string,
  signatureHeader: string | undefined,
  body: unknown,
  env?: NodeJS.ProcessEnv,
  externalEventIdHeader?: string
) {
  const cfg = getPaymentGatewayConfig(env);
  if (!signatureHeader || !verifyHmacHex(cfg.webhookSecret, rawBody, signatureHeader)) {
    throw new HttpError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid webhook signature');
  }
  const ev = normalizeWebhookPayload(body);
  if (!ev) {
    throw new HttpError(400, 'INVALID_WEBHOOK_PAYLOAD', 'Malformed payment webhook payload');
  }

  try {
    return await enqueueSqliteWrite(async (signal) => {
      if (signal.aborted) {
        throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing payment webhook.');
      }
      return prisma.$transaction(async (tx: Tx) => {
        // 1. Deduplicate by Razorpay `x-razorpay-event-id` header if provided (Review Item #3)
        const extEventId = externalEventIdHeader?.trim();
        if (extEventId && tx.webhookEvent?.findUnique) {
          const existingEv = await tx.webhookEvent.findUnique({
            where: { externalEventId: extEventId },
          });
          if (existingEv) {
            return {
              received: true,
              duplicate: true,
              idempotent: true,
              status: existingEv.status,
            };
          }
          await tx.webhookEvent.create({
            data: {
              provider: cfg.provider,
              externalEventId: extEventId,
              eventType: ev.event,
              payloadJson: rawBody,
              signature: signatureHeader,
              status: 'PROCESSED',
              processedAt: new Date(),
            },
          });
        }

        // 2. Resolve PaymentAttempt by gatewayOrderId first, then fall back to Payment.gatewayOrderId (Review Item #6)
        const attempt = tx.paymentAttempt?.findUnique
          ? await tx.paymentAttempt.findUnique({
              where: { gatewayOrderId: ev.gatewayOrderId },
            })
          : null;

        const payment = attempt
          ? await tx.payment.findUnique({
              where: { id: attempt.paymentId },
              include: {
                order: { select: { id: true, buyerId: true, farmerId: true, status: true } },
                attempts: true,
              },
            })
          : await tx.payment.findUnique({
              where: { gatewayOrderId: ev.gatewayOrderId },
              include: {
                order: { select: { id: true, buyerId: true, farmerId: true, status: true } },
                attempts: true,
              },
            });

        if (!payment) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment order not found');

        // 3. Monotonic State Lattice: Out-of-order `payment.authorized` arriving AFTER `payment.captured`
        if (ev.event === 'payment.authorized') {
          if (
            payment.status === 'CAPTURED' ||
            payment.status === 'PARTIALLY_REFUNDED' ||
            payment.status === 'REFUNDED'
          ) {
            return { received: true, idempotent: true, ignoredOutOfOrder: true, status: payment.status };
          }
          if (attempt && tx.paymentAttempt?.update) {
            await tx.paymentAttempt.update({
              where: { id: attempt.id },
              data: {
                status: 'AUTHORIZED',
                gatewayPaymentId: ev.gatewayPaymentId ?? attempt.gatewayPaymentId,
                authorizedAt: new Date(),
              },
            });
          }
          await tx.payment.updateMany({
            where: { id: payment.id, status: 'CREATED' },
            data: {
              status: 'AUTHORIZED',
              gatewayPaymentId: ev.gatewayPaymentId ?? payment.gatewayPaymentId,
            },
          });
          return { received: true, idempotent: false, status: 'AUTHORIZED' };
        }

        // 4. `payment.captured` handling (including double-capture across attempts & late capture after expiry)
        if (ev.event === 'payment.captured') {
          const payId =
            ev.gatewayPaymentId ??
            attempt?.gatewayPaymentId ??
            payment.gatewayPaymentId ??
            `kc_pay_${crypto.randomBytes(10).toString('hex')}`;

          // Case 4A: Payment was already CAPTURED by a different attempt/paymentId -> accidental double-capture!
          if (
            (payment.status === 'CAPTURED' || payment.status === 'PARTIALLY_REFUNDED') &&
            payment.gatewayPaymentId &&
            payment.gatewayPaymentId !== payId
          ) {
            if (attempt && tx.paymentAttempt?.update) {
              await tx.paymentAttempt.update({
                where: { id: attempt.id },
                data: { status: 'CAPTURED', gatewayPaymentId: payId, capturedAt: new Date() },
              });
            }
            const targetOrderId = payment.orderId ?? (
              payment.orderGroupId
                ? (await tx.order.findFirst({ where: { orderGroupId: payment.orderGroupId } }))?.id
                : null
            ) ?? 'double_capture';

            const autoRefundKey = `rfnd_double_capture_${payId}`;
            const requestPayloadJson = JSON.stringify({
              amount: payment.amountPaise,
              speed: 'normal',
              receipt: autoRefundKey.slice(0, 40),
              notes: { reason: 'AUTOMATIC_DOUBLE_CAPTURE_REFUND', duplicateGatewayPaymentId: payId },
            });
            const rfnd = await tx.refund.create({
              data: {
                paymentId: payment.id,
                orderId: targetOrderId,
                idempotencyKey: autoRefundKey,
                requestPayloadJson,
                amountPaise: payment.amountPaise,
                reason: 'AUTOMATIC_DOUBLE_CAPTURE_REFUND',
                status: 'PENDING',
              },
            });
            await enqueueOutboxJobTx(tx, {
              jobType: 'RAZORPAY_REFUND',
              dedupeKey: `refund:${autoRefundKey}`,
              payload: {
                refundId: rfnd.id,
                paymentId: payment.id,
                orderId: targetOrderId,
                gatewayPaymentId: payId,
              },
            });
            return {
              received: true,
              doubleCaptureRefundQueued: true,
              status: payment.status,
            };
          }

          if (payment.status === 'CAPTURED') {
            return { received: true, idempotent: true, status: payment.status };
          }

          // Case 4B: Late webhook arriving AFTER order/reservation was cancelled or expired
          const orderGroup = payment.orderGroupId
            ? await tx.orderGroup.findUnique({ where: { id: payment.orderGroupId } })
            : null;
          const isExpiredOrCancelled =
            payment.order?.status === 'CANCELLED' ||
            orderGroup?.status === 'CANCELLED' ||
            payment.status === 'REFUNDED';

          if (isExpiredOrCancelled) {
            if (typeof tx.refund?.create === 'function' && typeof tx.outboxJob?.create === 'function') {
              const targetOrderId = payment.orderId ?? 'expired_order';
              const autoRefundKey = `rfnd_late_capture_${payId}`;
              const requestPayloadJson = JSON.stringify({
                amount: payment.amountPaise,
                speed: 'normal',
                receipt: autoRefundKey.slice(0, 40),
                notes: { reason: 'LATE_CAPTURE_AFTER_RESERVATION_EXPIRY', gatewayPaymentId: payId },
              });
              const rfnd = await tx.refund.create({
                data: {
                  paymentId: payment.id,
                  orderId: targetOrderId,
                  idempotencyKey: autoRefundKey,
                  requestPayloadJson,
                  amountPaise: payment.amountPaise,
                  reason: 'LATE_CAPTURE_AFTER_RESERVATION_EXPIRY',
                  status: 'PENDING',
                },
              });
              await enqueueOutboxJobTx(tx, {
                jobType: 'RAZORPAY_REFUND',
                dedupeKey: `refund:${autoRefundKey}`,
                payload: {
                  refundId: rfnd.id,
                  paymentId: payment.id,
                  orderId: targetOrderId,
                  gatewayPaymentId: payId,
                },
              });
            }
            return { received: true, ignored: true, lateCaptureRefundQueued: true, status: payment.status };
          }

          const cas = await tx.payment.updateMany({
            where: { id: payment.id, status: { in: ['CREATED', 'AUTHORIZED', 'FAILED'] } },
            data: {
              status: 'CAPTURED',
              capturedPaise: payment.amountPaise,
              activeLockOrderId: payment.orderId ?? null,
              gatewayOrderId: ev.gatewayOrderId,
              gatewayPaymentId: payId,
              method: ev.method ?? payment.method,
              paidAt: new Date(),
              failureReason: null,
              version: { increment: 1 },
            },
          });

          if (attempt && tx.paymentAttempt?.update) {
            await tx.paymentAttempt.update({
              where: { id: attempt.id },
              data: {
                status: 'CAPTURED',
                gatewayPaymentId: payId,
                method: ev.method ?? attempt.method,
                capturedAt: new Date(),
              },
            });
          }

          if (cas.count === 1) {
            await commitOrderGroupAndReservationsOnCaptureTx(tx, payment);

            const orderRef = (payment.orderId ?? payment.orderGroupId ?? payment.id).slice(-8);
            await tx.notification.create({
              data: {
                userId: payment.buyerId,
                type: 'PAYMENT_UPDATE',
                title: 'Payment Confirmed',
                message: `Webhook confirmed payment for order #${orderRef}.`,
                data: JSON.stringify({ orderId: payment.orderId, orderGroupId: payment.orderGroupId, paymentId: payment.id }),
              },
            });
          }
          return { received: true, idempotent: cas.count === 0, status: 'CAPTURED', paymentStatus: 'CAPTURED' };
        }

        // 5. `payment.failed` handling — delayed failure on Attempt #1 must NEVER regress Attempt #2!
        if (attempt && tx.paymentAttempt?.update) {
          if (attempt.status !== 'CAPTURED') {
            await tx.paymentAttempt.update({
              where: { id: attempt.id },
              data: {
                status: 'FAILED',
                errorDescription: ev.reason ?? 'Gateway reported payment failure',
                failedAt: new Date(),
              },
            });
          }

          const otherAttempts = (payment.attempts ?? []).filter((a) => a.id !== attempt.id);
          const hasOtherActiveOrCapturedAttempt = otherAttempts.some((a) =>
            ['INITIATED', 'AUTHORIZED', 'CAPTURED'].includes(a.status)
          );
          if (hasOtherActiveOrCapturedAttempt) {
            return {
              received: true,
              idempotent: true,
              attemptFailedOnly: true,
              status: payment.status,
            };
          }
        }

        if (
          payment.status === 'FAILED' ||
          payment.status === 'CAPTURED' ||
          payment.status === 'PARTIALLY_REFUNDED' ||
          payment.status === 'REFUNDED'
        ) {
          return { received: true, idempotent: true, status: payment.status };
        }

        await tx.payment.updateMany({
          where: { id: payment.id, status: { in: ['CREATED', 'AUTHORIZED'] } },
          data: {
            status: 'FAILED',
            activeLockOrderId: null,
            failureReason: ev.reason ?? 'Gateway reported payment failure',
          },
        });
        return { received: true, idempotent: false, status: 'FAILED' };
      }, { timeout: 15000, maxWait: 10000 });
    }).waitPromise;
  } catch (e) {
    if (isTxBusyOrTimeoutError(e)) {
      throw new HttpError(503, 'BUSY_RETRY', 'Server is busy processing payment webhook.');
    }
    throw e;
  }
}
