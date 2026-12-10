import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';
import { HttpError } from '../lib/httpError';
import { isWeightUnit } from '../lib/units';
import { validateOrderQuantity } from '../services/quantity';
import {
  cancelOrderItemPartial,
  changeOrderStatus,
  createOrder,
  createOrderGroupCheckout,
  CreateOrderGroupSchema,
  CreateOrderSchema,
  QuoteSchema,
  loadQuoteContext,
} from '../services/orderService';
import { computeOffers } from '../services/offers';
import { lockDueBatches } from '../services/batching';
import { isOrderStatus } from '../services/orderStateMachine';
import { resolveLocation } from '../lib/geo';
import { summarise } from '../services/quote';
import { deriveOrderPaymentStatus, PaymentSummary, sanitizePayment } from '../services/paymentService';
import {
  extendDeliveryOtpIfDelayedTx,
  issueOrResendOtpTx,
  verifyOtpChallengeTx,
} from '../services/otpService';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';
import { trackingHub, buildNineStageTimeline, resolveNineDeliveryStage } from '../services/trackingHub';

const router = Router();

/** Contact details are revealed only once the farmer has accepted the order. */
const CONTACT_VISIBLE = ['ACCEPTED', 'CONFIRMED', 'PROCESSING', 'PACKED', 'READY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETED'];

const batchSelect = {
  id: true,
  status: true,
  cutoffAt: true,
  totalKg: true,
  minKg: true,
  clusterLabel: true,
  dispatchWindowStart: true,
  dispatchWindowEnd: true,
  transportTotalPaise: true,
  trucks: true,
};

function handle(res: Response, e: unknown): void {
  if (e instanceof HttpError) {
    res.status(e.status).json({ error: e.message, code: e.code, ...(e.extra ?? {}) });
    return;
  }
  const err = e as { name?: string; code?: unknown; message?: string; stack?: string } | null;
  console.error('[orders]', {
    name: err?.name,
    code: err?.code,
    message: err?.message,
    stack: err?.stack,
  });
  res.status(500).json({ error: 'Internal server error' });
}

function parseBreakdown(o: { landedBreakdown?: string | null } | null | undefined): Record<string, unknown> | null {
  if (!o?.landedBreakdown) return null;
  try {
    return JSON.parse(o.landedBreakdown);
  } catch {
    return null;
  }
}

async function fetchPaymentsMap(
  orders: Array<{ id: string; orderGroupId?: string | null }>
): Promise<Map<string, PaymentSummary[]>> {
  const map = new Map<string, PaymentSummary[]>();
  if (orders.length === 0) return map;
  const delegate = (prisma as unknown as { payment?: typeof prisma.payment }).payment;
  if (!delegate) return map;
  const orderIds = orders.map((o) => o.id);
  const groupIds = [...new Set(orders.map((o) => o.orderGroupId).filter(Boolean) as string[])];

  try {
    const rows = await delegate.findMany({
      where:
        groupIds.length > 0
          ? { OR: [{ orderId: { in: orderIds } }, { orderGroupId: { in: groupIds } }] }
          : { orderId: { in: orderIds } },
      orderBy: { createdAt: 'desc' },
      select: {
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
      },
    });
    for (const o of orders) {
      const matching = rows
        .filter((r) => r.orderId === o.id || (o.orderGroupId && r.orderGroupId === o.orderGroupId))
        .map(sanitizePayment);
      map.set(o.id, matching);
    }
  } catch {
    // Gracefully fall back
  }
  return map;
}

async function fetchTrackingMap(orderIds: string[]): Promise<Map<string, Record<string, unknown>>> {
  const map = new Map<string, Record<string, unknown>>();
  if (orderIds.length === 0) return map;
  const delegate = (prisma as unknown as { deliveryTracking?: typeof prisma.deliveryTracking }).deliveryTracking;
  if (!delegate?.findMany) return map;
  try {
    const rows = await delegate.findMany({
      where: { orderId: { in: orderIds } },
    });
    for (const r of rows) {
      map.set(r.orderId, {
        id: r.id,
        orderId: r.orderId,
        batchId: r.batchId,
        status: r.status,
        driverName: r.driverName,
        vehicleNumber: r.vehicleNumber,
        pickupLat: r.pickupLat,
        pickupLng: r.pickupLng,
        pickupLabel: r.pickupLabel,
        dropoffLat: r.dropoffLat,
        dropoffLng: r.dropoffLng,
        dropoffLabel: r.dropoffLabel,
        currentLat: r.currentLat,
        currentLng: r.currentLng,
        distanceRemainingKm: r.distanceRemainingKm,
        etaMinutes: r.etaMinutes,
        lastPingAt: r.lastPingAt,
      });
    }
  } catch {
    // Gracefully fall back
  }
  return map;
}

// GET /api/orders
router.get('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  await lockDueBatches().catch(() => undefined);
  const { role } = req.user!;
  const { status, page = '1', limit = '20' } = req.query;
  const pageNum = Math.max(1, parseInt(String(page)) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(String(limit)) || 20));
  const skip = (pageNum - 1) * limitNum;

  const where: Record<string, unknown> = {};
  if (role === 'FARMER') where.farmerId = req.user!.id;
  else if (role === 'BUYER') where.buyerId = req.user!.id;
  else if (role === 'RIDER') where.riderId = req.user!.id;

  if (status) {
    const s = String(status).toUpperCase();
    if (!isOrderStatus(s) && !['PAYMENT_PENDING', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(s)) {
      res.status(400).json({ error: `Unknown status "${status}"` });
      return;
    }
    where.status = s;
  }

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      skip,
      take: limitNum,
      orderBy: { createdAt: 'desc' },
      include: {
        buyer: { select: { id: true, name: true } },
        farmer: { select: { id: true, name: true } },
        batch: { select: batchSelect },
        items: {
          include: {
            product: {
              select: { id: true, title: true, isDemo: true, commodity: { select: { name: true } } },
            },
          },
        },
        reviews: { select: { id: true, reviewerId: true, rating: true } },
      },
    }),
    prisma.order.count({ where }),
  ]);

  const orderIds = orders.map((o: (typeof orders)[number]) => o.id);
  const [payMap, trackingMap] = await Promise.all([
    fetchPaymentsMap(orders),
    fetchTrackingMap(orderIds),
  ]);

  res.json({
    data: orders.map((o: (typeof orders)[number]) => {
      const pays = payMap.get(o.id) ?? [];
      return {
        ...o,
        landedBreakdown: undefined,
        landed: parseBreakdown(o),
        paymentStatus: deriveOrderPaymentStatus(pays),
        latestPayment: pays[0] ?? null,
        deliveryTracking: trackingMap.get(o.id) ?? null,
      };
    }),
    pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
  });
});

// POST /api/orders/quote - landed price preview shown BEFORE the order is confirmed
router.post('/quote', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user!.role !== 'BUYER' && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Only buyers can request quotes' });
    return;
  }
  const parsed = QuoteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const b = parsed.data;
  try {
    const product = await prisma.product.findFirst({ where: { id: b.productId, isActive: true } });
    if (!product) throw new HttpError(404, 'PRODUCT_NOT_FOUND', 'Product not found or inactive');
    const qc = validateOrderQuantity(
      { quantity: b.quantity, unit: b.unit },
      {
        unit: product.unit,
        quantityKg: product.quantityKg ?? null,
        quantity: product.quantity,
      }
    );
    if (!qc.ok) throw new HttpError(qc.code === 'OUT_OF_STOCK' ? 409 : 400, qc.code, qc.error);

    if (!isWeightUnit(product.unit)) {
      res.json({
        applicable: false,
        reason: `Landed price is only available for weight units (KG, Quintal, Tonne). This listing is priced per ${product.unit}.`,
        totalPaise: Math.round((product.pricePaise ?? Math.round(product.price * 100)) * qc.quantity),
      });
      return;
    }
    const kg = qc.quantityKg as number;
    const ctx = await loadQuoteContext(prisma, {
      product,
      buyerId: req.user!.id,
      orderKg: kg,
      fulfilment: b.fulfilment,
      lastMile: b.lastMile,
      referencePricePerKg: b.referencePricePerKg,
    });
    if (!ctx.quote.ok) {
      res.status(422).json({ error: ctx.quote.error, code: ctx.quote.code });
      return;
    }
    const q = ctx.quote;

    const alternatives: Array<Record<string, unknown>> = [];
    const cur = q.landed.breakdown.totalPaise;
    if (b.lastMile === 'DOORSTEP') {
      const c = await loadQuoteContext(prisma, {
        product,
        buyerId: req.user!.id,
        orderKg: kg,
        fulfilment: b.fulfilment,
        lastMile: 'COMMUNITY_DROP',
        referencePricePerKg: b.referencePricePerKg,
      });
      if (c.quote.ok && c.quote.landed.breakdown.totalPaise < cur) {
        alternatives.push({
          type: 'COMMUNITY_DROP',
          label: 'Collect from a community drop-off point',
          ...summarise(c.quote.landed),
          savesPaise: cur - c.quote.landed.breakdown.totalPaise,
        });
      }
    }
    if (b.fulfilment === 'SINGLE') {
      const c = await loadQuoteContext(prisma, {
        product,
        buyerId: req.user!.id,
        orderKg: kg,
        fulfilment: 'BATCH',
        lastMile: b.lastMile,
        referencePricePerKg: b.referencePricePerKg,
      });
      if (c.quote.ok) {
        const l = c.quote.landed;
        if (l.breakdown.totalPaise < cur) {
          alternatives.push({
            type: 'WAIT_FOR_BATCH',
            label: 'Join a pooled shipment (waits for the batch to fill)',
            ...summarise(l),
            savesPaise: cur - l.breakdown.totalPaise,
            openBatch: c.openBatch
              ? { totalKg: c.openBatch.totalKg, minKg: c.openBatch.minKg, cutoffAt: c.openBatch.cutoffAt }
              : null,
          });
        }
      }
    }
    const buyerLoc = resolveLocation(ctx.buyerProfile);
    if (buyerLoc) {
      const offers = await computeOffers({
        commodityId: product.commodityId,
        qtyKg: kg,
        buyerLoc,
        buyerState: ctx.buyerProfile?.state,
        buyerDistrict: ctx.buyerProfile?.district,
        fulfilment: b.fulfilment,
        lastMile: b.lastMile,
        referencePricePerKg: b.referencePricePerKg,
      });
      const better = offers.offers.find(
        (o) => o.productId !== product.id && o.landed.breakdown.totalPaise < cur
      );
      if (better) {
        const cleanFarmerName = better.farmer.name.replace(/\s*\[DEMO\]/gi, '').trim();
        alternatives.push({
          type: 'NEARER_FARMER',
          label: `${cleanFarmerName} offers a lower delivered total`,
          productId: better.productId,
          farmerName: cleanFarmerName,
          distanceKm: better.distanceKm,
          ...summarise(better.landed),
          savesPaise: cur - better.landed.breakdown.totalPaise,
        });
      }
    }

    res.json({
      applicable: true,
      quantityKg: kg,
      unit: qc.unit,
      distanceKm: q.distanceKm,
      distanceSource: q.distanceSource,
      landed: q.landed,
      currentPool: q.currentPool,
      reference: ctx.reference,
      openBatch: ctx.openBatch
        ? {
            id: ctx.openBatch.id,
            totalKg: ctx.openBatch.totalKg,
            minKg: ctx.openBatch.minKg,
            cutoffAt: ctx.openBatch.cutoffAt,
          }
        : null,
      requiresAcknowledgement: q.landed.decision === 'DO_NOT_AUTO_CONFIRM',
      alternatives,
    });
  } catch (e) {
    handle(res, e);
  }
});

// POST /api/orders/group - Two-phase multi-farmer grouped order creation with atomic reservation & gateway compensation
router.post('/group', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user!.role !== 'BUYER' && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Only buyers can create orders' });
    return;
  }
  const headerKey = req.header('idempotency-key')?.trim();
  const payload =
    headerKey && req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? { idempotencyKey: headerKey, ...(req.body as Record<string, unknown>) }
      : req.body;

  const parsed = CreateOrderGroupSchema.safeParse(payload);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = await createOrderGroupCheckout(req.user!.id, parsed.data);
    res.status(201).json(result);
  } catch (e) {
    handle(res, e);
  }
});

// GET /api/orders/:id
router.get('/:id', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  await lockDueBatches().catch(() => undefined);
  const order = await prisma.order.findUnique({
    where: { id: req.params.id },
    include: {
      buyer: { select: { id: true, name: true, mobile: true } },
      farmer: { select: { id: true, name: true, mobile: true } },
      batch: { select: batchSelect },
      items: {
        include: {
          product: {
            select: {
              id: true,
              title: true,
              location: true,
              isDemo: true,
              commodity: { select: { name: true } },
            },
          },
        },
      },
      reviews: true,
    },
  });
  if (!order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }
  const isAdmin = req.user!.role === 'ADMIN';
  const isRider = req.user!.role === 'RIDER' && order.riderId === req.user!.id;
  if (order.buyerId !== req.user!.id && order.farmerId !== req.user!.id && !isAdmin && !isRider) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  const payMap = await fetchPaymentsMap([order]);
  const pays = payMap.get(order.id) ?? [];

  // Look up active Delivery OTP status for buyer display (expiresAt, status)
  let deliveryOtpInfo: { active: boolean; expiresAt: Date; resendCount: number } | null = null;
  if (prisma.otpChallenge?.findFirst && (order.buyerId === req.user!.id || isAdmin)) {
    const otpRow = await prisma.otpChallenge
      .findFirst({
        where: { orderId: order.id, purpose: 'DELIVERY_HANDOFF', status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
      })
      .catch(() => null);
    if (otpRow) {
      deliveryOtpInfo = {
        active: true,
        expiresAt: otpRow.expiresAt,
        resendCount: otpRow.resendCount,
      };
    }
  }

  const showContact = isAdmin || isRider || CONTACT_VISIBLE.includes(order.status);
  const mine = (u: { id: string; name: string; mobile?: string | null }, isMe: boolean) => ({
    id: u.id,
    name: u.name,
    ...(isMe || showContact ? { mobile: u.mobile } : {}),
  });
  res.json({
    order: {
      ...order,
      landedBreakdown: undefined,
      landed: parseBreakdown(order),
      buyer: mine(order.buyer, order.buyerId === req.user!.id),
      farmer: mine(order.farmer, order.farmerId === req.user!.id),
      contactVisible: showContact,
      paymentStatus: deriveOrderPaymentStatus(pays),
      latestPayment: pays[0] ?? null,
      deliveryOtp: deliveryOtpInfo,
    },
  });
});

// POST /api/orders - create new order (buyer only)
router.post('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user!.role !== 'BUYER' && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Only buyers can create orders' });
    return;
  }
  const headerKey = req.header('idempotency-key')?.trim();
  const payload =
    headerKey && req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? { idempotencyKey: headerKey, ...(req.body as Record<string, unknown>) }
      : req.body;

  // If payload is a grouped multi-item/addressId checkout request, route to createOrderGroupCheckout
  if (
    payload &&
    typeof payload === 'object' &&
    ('addressId' in payload && (!('items' in payload) || (Array.isArray(payload.items) && payload.items[0]?.saleUnits !== undefined)))
  ) {
    const groupParsed = CreateOrderGroupSchema.safeParse(payload);
    if (!groupParsed.success) {
      res.status(400).json({ error: 'Validation failed', details: groupParsed.error.flatten() });
      return;
    }
    try {
      const result = await createOrderGroupCheckout(req.user!.id, groupParsed.data);
      res.status(201).json(result);
      return;
    } catch (e) {
      handle(res, e);
      return;
    }
  }

  const parsed = CreateOrderSchema.safeParse(payload);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  try {
    const order = await createOrder(req.user!.id, parsed.data);
    res.status(201).json({
      order: {
        ...order,
        landedBreakdown: undefined,
        landed: parseBreakdown(order),
        paymentStatus: 'UNPAID',
        latestPayment: null,
      },
    });
  } catch (e) {
    handle(res, e);
  }
});

// POST /api/orders/:id/items/:itemId/cancel - Partial line-item cancellation before OUT_FOR_DELIVERY
router.post('/:id/items/:itemId/cancel', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = z
    .object({
      cancelSaleUnits: z.number().int().positive().optional(),
      reason: z.string().trim().max(240).optional(),
    })
    .safeParse(req.body ?? {});

  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = await cancelOrderItemPartial(
      req.params.id,
      req.params.itemId,
      { id: req.user!.id, role: req.user!.role },
      parsed.data.cancelSaleUnits,
      parsed.data.reason
    );
    res.json(result);
  } catch (e) {
    handle(res, e);
  }
});

// POST /api/orders/:id/delivery/otp/resend - Customer or rider triggers Delivery OTP resend (60s cooldown, rotates codeHash)
router.post('/:id/delivery/otp/resend', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { buyer: true },
    });
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const allowed =
      req.user!.role === 'ADMIN' ||
      req.user!.role === 'RIDER' ||
      order.buyerId === req.user!.id ||
      order.farmerId === req.user!.id;
    if (!allowed) throw new HttpError(403, 'FORBIDDEN', 'Not authorized for this order');

    if (order.status === 'CANCELLED' || order.status === 'COMPLETED') {
      throw new HttpError(409, 'INVALID_ORDER_STATE', `Cannot resend delivery OTP for a ${order.status} order`);
    }

    const issued = await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx) =>
        issueOrResendOtpTx(tx, {
          purpose: 'DELIVERY_HANDOFF',
          targetPhone: order.buyer?.mobile || '+919876543210',
          userId: order.buyerId,
          orderId: order.id,
          forceResend: true,
        })
      );
    }).waitPromise;

    res.json(issued);
  } catch (e) {
    handle(res, e);
  }
});

// POST /api/orders/:id/delivery/otp/extend-delay - Extend active 240-min Delivery OTP by +120m when delivery is delayed
router.post('/:id/delivery/otp/extend-delay', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (!['FARMER', 'RIDER', 'ADMIN'].includes(req.user!.role)) {
      throw new HttpError(403, 'FORBIDDEN', 'Only farmer, rider, or admin can report a delivery delay');
    }
    const result = await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx) => extendDeliveryOtpIfDelayedTx(tx, order.id));
    }).waitPromise;
    res.json(result);
  } catch (e) {
    handle(res, e);
  }
});

// POST /api/orders/:id/delivery/otp/verify - Verify 6-digit Delivery Handoff OTP to complete delivery & stop GPS pinging
router.post('/:id/delivery/otp/verify', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = z
    .object({
      code: z.string().trim().length(6),
      proofPhotoUrl: z.string().max(500).optional(),
    })
    .safeParse(req.body ?? {});

  if (!parsed.success) {
    res.status(400).json({ error: 'Enter a valid 6-digit delivery OTP', details: parsed.error.flatten() });
    return;
  }

  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const isAuthorized =
      req.user!.role === 'ADMIN' ||
      req.user!.role === 'RIDER' ||
      (req.user!.role === 'FARMER' && order.farmerId === req.user!.id);
    if (!isAuthorized) {
      throw new HttpError(403, 'FORBIDDEN', 'Only the assigned farmer, rider, or admin can verify the delivery OTP');
    }

    const completedOrder = await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx) => {
        await verifyOtpChallengeTx(tx, {
          purpose: 'DELIVERY_HANDOFF',
          orderId: order.id,
          code: parsed.data.code,
          actorId: req.user!.id,
        });

        const now = new Date();
        const updated = await tx.order.update({
          where: { id: order.id },
          data: {
            status: 'COMPLETED',
            deliveredAt: now,
            deliveryOtpVerifiedAt: now,
          },
          include: { items: true, batch: true },
        });

        // Automatically stop live GPS pinging and mark DeliveryTracking as DELIVERED
        if (tx.deliveryTracking?.updateMany) {
          await tx.deliveryTracking.updateMany({
            where: { orderId: order.id },
            data: {
              status: 'DELIVERED',
              isLivePingActive: false,
              distanceRemainingKm: 0,
              etaMinutes: 0,
              speedKmh: 0,
              deliveredByUserId: req.user!.id,
              ...(parsed.data.proofPhotoUrl ? { proofPhotoUrl: parsed.data.proofPhotoUrl } : {}),
              lastPingAt: now,
            },
          });
        }

        if (tx.orderStatusEvent?.create) {
          await tx.orderStatusEvent.create({
            data: {
              orderId: order.id,
              fromStatus: order.status,
              toStatus: 'COMPLETED',
              actorId: req.user!.id,
              actorRole: req.user!.role,
              reason: 'DELIVERY_OTP_VERIFIED',
            },
          });
        }

        return updated;
      });
    }).waitPromise;

    trackingHub.setTelemetryMeta(order.id, {
      deliveryPartnerId: req.user!.id,
      deliveryStage: 'ORDER_DELIVERED',
      driverOnline: false,
      lastUpdatedEpochMs: Date.now(),
    });
    trackingHub.broadcastOrderTracking(order.id, 'tracking:completed', {
      orderId: order.id,
      orderStatus: 'COMPLETED',
      otpVerified: true,
      deliveryStage: 'ORDER_DELIVERED',
      deliveryStages: buildNineStageTimeline('ORDER_DELIVERED'),
    });

    res.json({ order: completedOrder, otpVerified: true });
  } catch (e) {
    handle(res, e);
  }
});

const StatusSchema = z.object({ status: z.string() });

// PATCH /api/orders/:id/status
router.patch('/:id/status', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = StatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'status is required' });
    return;
  }
  try {
    const updated = await changeOrderStatus(
      req.params.id,
      { id: req.user!.id, role: req.user!.role },
      parsed.data.status
    );
    if (updated) {
      const nextStage = resolveNineDeliveryStage(updated.status, 'ASSIGNED', 0, null);
      trackingHub.setTelemetryMeta(updated.id, {
        deliveryStage: nextStage,
        lastUpdatedEpochMs: Date.now(),
      });
      trackingHub.broadcastOrderTracking(updated.id, 'tracking:status_updated', {
        orderId: updated.id,
        orderStatus: updated.status,
        deliveryStage: nextStage,
        deliveryStages: buildNineStageTimeline(nextStage),
      });
    }
    const payMap = updated ? await fetchPaymentsMap([updated]) : new Map<string, PaymentSummary[]>();
    const pays = updated ? payMap.get(updated.id) ?? [] : [];
    res.json({
      order: {
        ...updated,
        landedBreakdown: undefined,
        landed: parseBreakdown(updated),
        paymentStatus: deriveOrderPaymentStatus(pays),
        latestPayment: pays[0] ?? null,
      },
    });
  } catch (e) {
    handle(res, e);
  }
});

export default router;
