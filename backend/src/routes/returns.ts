import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';
import { HttpError } from '../lib/httpError';
import { restockOrWriteOffCommittedItemTx } from '../services/inventoryService';
import { createRefundAndEnqueueOutboxTx } from '../services/paymentService';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';

const router = Router();

const CreateReturnSchema = z.object({
  orderId: z.string().min(1),
  orderItemId: z.string().optional(),
  reasonCode: z.enum(['DAMAGED', 'ROTTEN', 'WRONG_ITEM', 'SHORT_WEIGHT', 'OTHER']),
  description: z.string().trim().min(5).max(600),
  evidenceUrls: z.array(z.string()).max(5).optional(),
  requestedPaise: z.number().int().positive(),
  restockBaseUnits: z.number().int().nonnegative().default(0),
});

const ResolveReturnSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED']),
  qcOutcome: z.enum(['RESTOCKABLE', 'DAMAGED_WRITEOFF']),
  approvedPaise: z.number().int().nonnegative().optional(),
  resolutionNote: z.string().trim().max(400).optional(),
});

// GET /api/returns
router.get('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const role = req.user!.role;
  const where: Record<string, unknown> = {};
  if (role === 'BUYER') where.buyerId = req.user!.id;
  else if (role === 'FARMER') {
    const farmerOrders = await prisma.order.findMany({
      where: { farmerId: req.user!.id },
      select: { id: true },
    });
    where.orderId = { in: farmerOrders.map((o) => o.id) };
  }

  const returns = await prisma.returnRequest.findMany({
    where,
    orderBy: { createdAt: 'desc' },
  });
  res.json({ returns });
});

// POST /api/returns - Buyer submits a post-dispatch return/refund claim
router.post('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = CreateReturnSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;

  const order = await prisma.order.findUnique({
    where: { id: d.orderId },
    include: { items: true },
  });
  if (!order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }
  if (order.buyerId !== req.user!.id && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Only the buyer can submit a return request for this order' });
    return;
  }

  const created = await enqueueSqliteWrite(async () => {
    return prisma.returnRequest.create({
      data: {
        orderId: order.id,
        orderItemId: d.orderItemId ?? order.items[0]?.id ?? null,
        buyerId: order.buyerId,
        reasonCode: d.reasonCode,
        description: d.description,
        evidenceUrlsJson: d.evidenceUrls ? JSON.stringify(d.evidenceUrls) : null,
        requestedPaise: d.requestedPaise,
        restockBaseUnits: d.restockBaseUnits,
        status: 'REQUESTED',
      },
    });
  }).waitPromise;

  res.status(201).json({ returnRequest: created });
});

/**
 * POST /api/returns/:id/resolve
 * Enforces the Perishable Return QC Policy (Revision 2.1 Section 1):
 * - Post-dispatch returns NEVER auto-restock on request creation.
 * - On approval:
 *   - qcOutcome === 'RESTOCKABLE': increments Product.onHandBaseUnits and logs RETURN_RESTOCK in InventoryLedger.
 *   - qcOutcome === 'DAMAGED_WRITEOFF': does NOT increment Product.onHandBaseUnits; logs WRITE_OFF in InventoryLedger.
 * - Enqueues Razorpay Refund via OutboxJob with X-Refund-Idempotency.
 */
router.post('/:id/resolve', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = ResolveReturnSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;

  try {
    const result = await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx) => {
        const ret = await tx.returnRequest.findUnique({ where: { id: req.params.id } });
        if (!ret) throw new HttpError(404, 'RETURN_NOT_FOUND', 'Return request not found');
        if (ret.status !== 'REQUESTED') {
          throw new HttpError(409, 'RETURN_ALREADY_RESOLVED', `Return request is already ${ret.status}`);
        }

        const order = await tx.order.findUnique({
          where: { id: ret.orderId },
          include: { items: true },
        });
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Associated order not found');

        const isAllowed =
          req.user!.role === 'ADMIN' ||
          (req.user!.role === 'FARMER' && order.farmerId === req.user!.id);
        if (!isAllowed) {
          throw new HttpError(403, 'FORBIDDEN', 'Only the seller farmer or admin can resolve return requests');
        }

        if (d.status === 'REJECTED') {
          const rejected = await tx.returnRequest.update({
            where: { id: ret.id },
            data: {
              status: 'REJECTED',
              qcOutcome: d.qcOutcome,
              approvedPaise: 0,
              resolvedById: req.user!.id,
              resolutionNote: d.resolutionNote ?? null,
              resolvedAt: new Date(),
            },
          });
          return { returnRequest: rejected, refund: null };
        }

        const approvedPaise = d.approvedPaise ?? ret.requestedPaise;
        const targetItem =
          order.items.find((i) => i.id === ret.orderItemId) ?? order.items[0];
        const baseUnits =
          ret.restockBaseUnits > 0 ? ret.restockBaseUnits : targetItem?.baseUnitsOrdered ?? 0;

        if (targetItem && baseUnits > 0) {
          await restockOrWriteOffCommittedItemTx(tx, {
            productId: targetItem.productId,
            orderId: order.id,
            baseUnits,
            eventType: d.qcOutcome === 'RESTOCKABLE' ? 'RETURN_RESTOCK' : 'WRITE_OFF',
            actorId: req.user!.id,
            note: `Return QC outcome: ${d.qcOutcome} (${d.resolutionNote ?? ret.reasonCode})`,
          });

          await tx.orderItem.update({
            where: { id: targetItem.id },
            data: {
              baseUnitsReturned: (targetItem.baseUnitsReturned ?? 0) + baseUnits,
              refundedPaise: (targetItem.refundedPaise ?? 0) + approvedPaise,
              itemStatus: 'RETURNED',
            },
          });
        }

        // Look up captured payment & enqueue idempotent refund via OutboxJob
        let refundRecord: { refundId: string; amountPaise: number } | null = null;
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

        if (payment && approvedPaise > 0) {
          refundRecord = await createRefundAndEnqueueOutboxTx(tx, {
            paymentId: payment.id,
            orderId: order.id,
            orderItemId: targetItem?.id ?? null,
            amountPaise: approvedPaise,
            reason: `Return approved (${ret.reasonCode}): ${d.qcOutcome}`,
            idempotencyKey: `rfnd_return_${ret.id}`,
            gatewayPaymentId: payment.gatewayPaymentId,
          });
        }

        const updatedReturn = await tx.returnRequest.update({
          where: { id: ret.id },
          data: {
            status: refundRecord ? 'REFUNDED' : 'APPROVED',
            qcOutcome: d.qcOutcome,
            approvedPaise,
            resolvedById: req.user!.id,
            resolutionNote: d.resolutionNote ?? null,
            resolvedAt: new Date(),
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: req.user!.id,
            actorRole: req.user!.role,
            action: 'REFUND_APPROVED',
            entityType: 'RETURN_REQUEST',
            entityId: ret.id,
            afterJson: JSON.stringify({
              qcOutcome: d.qcOutcome,
              approvedPaise,
              restocked: d.qcOutcome === 'RESTOCKABLE',
            }),
          },
        });

        return { returnRequest: updatedReturn, refund: refundRecord };
      });
    }).waitPromise;

    res.json(result);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }
});

export default router;
