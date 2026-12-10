import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { parsePagination, prismaErrorCode } from '../lib/query';
import { authenticate, AuthRequest } from '../middleware/auth';
import { requireAdmin } from '../middleware/roles';
import { syncMandiData, getSyncStatus } from '../services/syncService';
import { dataGovProvider } from '../services/dataGovProvider';
import { lockBatchManually, lockDueBatches } from '../services/batching';
import { pricing } from '../config/pricing';
import { computeProductStockSnapshot } from '../services/inventoryService';
import { syncLegacyStockFromBaseUnits } from '../lib/units';
import { processPendingOutboxJobs } from '../services/outboxService';
import { expireDueInventoryReservations } from '../jobs/reservationExpiryJob';
import { verifyDataParity } from '../scripts/verifyDataParity';

const router = Router();

// GET /api/admin/stats
router.get('/stats', authenticate, requireAdmin, async (_req: AuthRequest, res: Response): Promise<void> => {
  const [users, markets, commodities, products, orders, prices] = await Promise.all([
    prisma.user.count(),
    prisma.market.count(),
    prisma.commodity.count(),
    prisma.product.count({ where: { isActive: true } }),
    prisma.order.count(),
    prisma.marketPrice.count(),
  ]);

  const syncStatus = await getSyncStatus();

  res.json({ users, markets, commodities, products, orders, prices, syncStatus });
});

// GET /api/admin/overview - batches, order status counts, orders above the reference threshold
router.get('/overview', authenticate, requireAdmin, async (_req: AuthRequest, res: Response): Promise<void> => {
  await lockDueBatches().catch(() => undefined);
  const [batchGroups, orderGroups, batches, above] = await Promise.all([
    prisma.batch.groupBy({ by: ['status'], _count: { id: true }, _sum: { totalKg: true } }),
    prisma.order.groupBy({ by: ['status'], _count: { id: true } }),
    prisma.batch.findMany({
      orderBy: { createdAt: 'desc' },
      take: 30,
      include: {
        commodity: { select: { name: true } },
        farmer: { select: { name: true } },
        _count: { select: { orders: true } },
      },
    }),
    prisma.order.findMany({
      where: { pctVsReference: { gt: pricing.thresholdPct }, status: { not: 'CANCELLED' } },
      orderBy: { pctVsReference: 'desc' },
      take: 50,
      select: {
        id: true,
        status: true,
        pctVsReference: true,
        decision: true,
        acknowledgedAboveReference: true,
        totalPaise: true,
        createdAt: true,
        fulfilment: true,
        buyer: { select: { name: true } },
        farmer: { select: { name: true } },
        items: { select: { quantityKg: true, product: { select: { title: true } } } },
      },
    }),
  ]);
  const statusCounts: Record<string, number> = {};
  for (const g of orderGroups) statusCounts[g.status] = g._count.id;
  const batchSummary: Record<string, { count: number; totalKg: number }> = {};
  for (const g of batchGroups) batchSummary[g.status] = { count: g._count.id, totalKg: g._sum.totalKg ?? 0 };
  res.json({
    thresholdPct: pricing.thresholdPct,
    orderStatusCounts: statusCounts,
    batchSummary,
    batches,
    ordersAboveThreshold: above,
  });
});

// POST /api/admin/batches/:id/lock - lock an OPEN batch now
router.post('/batches/:id/lock', authenticate, requireAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const r = await lockBatchManually(req.params.id);
  if ('error' in r) {
    if (r.error === 'NOT_FOUND') res.status(404).json({ error: 'Batch not found' });
    else res.status(409).json({ error: `Batch is ${r.status}, only OPEN batches can be locked` });
    return;
  }
  res.json({ result: r.result });
});

// POST /api/admin/batches/:id/status - update batch dispatch/delivery status and sync linked delivery tracking
router.post('/batches/:id/status', authenticate, requireAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const next = String(req.body?.status ?? '');
  const allowed: Record<string, string> = { DISPATCHED: 'LOCKED', DELIVERED: 'DISPATCHED' };
  if (!(next in allowed)) {
    res.status(400).json({ error: 'status must be DISPATCHED or DELIVERED' });
    return;
  }
  const g = await prisma.batch.updateMany({
    where: { id: req.params.id, status: allowed[next] },
    data: { status: next },
  });
  if (g.count !== 1) {
    res.status(409).json({ error: `Batch must be ${allowed[next]} to become ${next}` });
    return;
  }
  const trackingDelegate = (prisma as unknown as { deliveryTracking?: typeof prisma.deliveryTracking }).deliveryTracking;
  if (trackingDelegate) {
    await trackingDelegate
      .updateMany({
        where: { batchId: req.params.id },
        data: {
          status: next === 'DELIVERED' ? 'DELIVERED' : 'IN_TRANSIT',
          ...(next === 'DELIVERED' ? { distanceRemainingKm: 0, etaMinutes: 0, speedKmh: 0, isLivePingActive: false } : {}),
          lastPingAt: new Date(),
        },
      })
      .catch(() => undefined);
  }
  res.json({ success: true });
});

// GET /api/admin/users
router.get('/users', authenticate, requireAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const { page = '1', limit = '20', role, search } = req.query;
  const { page: pageNum, limit: limitNum, skip } = parsePagination(page, limit, 20, 100);

  const where: Record<string, unknown> = {};
  if (role) where.role = String(role).toUpperCase();
  if (search) {
    where.OR = [{ name: { contains: String(search) } }, { email: { contains: String(search) } }];
  }

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      skip,
      take: limitNum,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        mobile: true,
        role: true,
        isActive: true,
        createdAt: true,
        farmerProfile: { select: { district: true, state: true, verificationStatus: true } },
        buyerProfile: { select: { district: true, state: true, companyName: true } },
        _count: { select: { products: true, ordersAsBuyer: true, ordersAsFarmer: true } },
      },
    }),
    prisma.user.count({ where }),
  ]);

  res.json({
    data: users,
    pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
  });
});

// PATCH /api/admin/users/:id
router.patch('/users/:id', authenticate, requireAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const { isActive, role } = req.body;
  if (role !== undefined && !['FARMER', 'BUYER', 'ADMIN', 'RIDER'].includes(role)) {
    res.status(400).json({ error: 'Invalid role' });
    return;
  }
  if (isActive !== undefined && typeof isActive !== 'boolean') {
    res.status(400).json({ error: 'isActive must be boolean' });
    return;
  }
  try {
    const updated = await prisma.user.update({
      where: { id: req.params.id },
      data: {
        ...(isActive !== undefined ? { isActive } : {}),
        ...(role ? { role } : {}),
      },
      select: { id: true, name: true, email: true, role: true, isActive: true },
    });
    if (prisma.auditLog?.create) {
      await prisma.auditLog
        .create({
          data: {
            actorId: req.user!.id,
            actorRole: req.user!.role,
            action: 'USER_UPDATED',
            entityType: 'USER',
            entityId: updated.id,
            afterJson: JSON.stringify(updated),
          },
        })
        .catch(() => undefined);
    }
    res.json({ user: updated });
  } catch (err) {
    if (prismaErrorCode(err) === 'P2025') {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    throw err;
  }
});

// POST /api/admin/products/:id/stock-override - Admin manual stock adjustment with AuditLog & InventoryLedger
router.post(
  '/products/:id/stock-override',
  authenticate,
  requireAdmin,
  async (req: AuthRequest, res: Response): Promise<void> => {
    const parsed = z
      .object({
        onHandBaseUnits: z.number().int().nonnegative(),
        reason: z.string().trim().min(3).max(240),
      })
      .safeParse(req.body ?? {});

    if (!parsed.success) {
      res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
      return;
    }

    const product = await prisma.product.findUnique({ where: { id: req.params.id } });
    if (!product) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }
    const snap = computeProductStockSnapshot(product);
    if (parsed.data.onHandBaseUnits < snap.reservedBaseUnits) {
      res.status(409).json({
        error: `Cannot reduce onHandBaseUnits below active reservedBaseUnits (${snap.reservedBaseUnits}).`,
        code: 'CANNOT_REDUCE_BELOW_RESERVED',
      });
      return;
    }

    const synced = syncLegacyStockFromBaseUnits({
      unit: product.unit,
      baseUnitType: snap.baseUnitType,
      saleUnitSizeBase: snap.saleUnitSizeBase,
      onHandBaseUnits: parsed.data.onHandBaseUnits,
      reservedBaseUnits: snap.reservedBaseUnits,
    });

    const updated = await prisma.product.update({
      where: { id: product.id },
      data: {
        onHandBaseUnits: parsed.data.onHandBaseUnits,
        quantity: synced.quantity,
        quantityKg: synced.quantityKg,
        version: { increment: 1 },
      },
    });

    await prisma.inventoryLedger.create({
      data: {
        productId: product.id,
        eventType: 'FARMER_ADJUST',
        deltaOnHandBase: parsed.data.onHandBaseUnits - snap.onHandBaseUnits,
        deltaReservedBase: 0,
        balanceOnHandBase: parsed.data.onHandBaseUnits,
        balanceReservedBase: snap.reservedBaseUnits,
        actorId: req.user!.id,
        note: `ADMIN STOCK_OVERRIDE: ${parsed.data.reason}`,
      },
    });

    await prisma.auditLog.create({
      data: {
        actorId: req.user!.id,
        actorRole: req.user!.role,
        action: 'STOCK_OVERRIDE',
        entityType: 'PRODUCT',
        entityId: product.id,
        beforeJson: JSON.stringify({ onHandBaseUnits: snap.onHandBaseUnits }),
        afterJson: JSON.stringify({
          onHandBaseUnits: parsed.data.onHandBaseUnits,
          reason: parsed.data.reason,
        }),
      },
    });

    res.json({ product: updated });
  }
);

// GET /api/admin/audit-logs
router.get('/audit-logs', authenticate, requireAdmin, async (_req: AuthRequest, res: Response): Promise<void> => {
  const logs = await prisma.auditLog.findMany({
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  res.json({ logs });
});

// GET /api/admin/outbox
router.get('/outbox', authenticate, requireAdmin, async (_req: AuthRequest, res: Response): Promise<void> => {
  const jobs = await prisma.outboxJob.findMany({
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  res.json({ jobs });
});

// POST /api/admin/outbox/process
router.post('/outbox/process', authenticate, requireAdmin, async (_req: AuthRequest, res: Response): Promise<void> => {
  const result = await processPendingOutboxJobs('admin_manual_worker', 20);
  res.json(result);
});

// POST /api/admin/reservations/expire
router.post(
  '/reservations/expire',
  authenticate,
  requireAdmin,
  async (_req: AuthRequest, res: Response): Promise<void> => {
    const result = await expireDueInventoryReservations();
    res.json(result);
  }
);

// GET /api/admin/parity-check
router.get('/parity-check', authenticate, requireAdmin, async (_req: AuthRequest, res: Response): Promise<void> => {
  const report = await verifyDataParity();
  res.json(report);
});

// POST /api/admin/sync - trigger data sync
router.post('/sync', authenticate, requireAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  if (!dataGovProvider.isConfigured()) {
    res.status(400).json({ error: 'DATA_GOV_API_KEY is not configured. Set it in backend/.env to enable sync.' });
    return;
  }

  const { states } = req.body as { states?: string[] };

  syncMandiData(states)
    .then((result) => {
      console.log(`[Admin Sync] Completed: ${result.imported} records, ${result.errors.length} errors`);
    })
    .catch((err) => {
      console.error('[Admin Sync] Failed:', err);
    });

  res.json({ message: 'Sync started in background', apiConfigured: true });
});

// GET /api/admin/sync/status
router.get('/sync/status', authenticate, requireAdmin, async (_req: AuthRequest, res: Response): Promise<void> => {
  const status = await getSyncStatus();
  res.json(status);
});

// GET /api/admin/sync/logs
router.get('/sync/logs', authenticate, requireAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const { page = '1', limit = '20' } = req.query;
  const { page: pageNum, limit: limitNum, skip } = parsePagination(page, limit, 20, 50);

  const [logs, total] = await Promise.all([
    prisma.dataSyncLog.findMany({
      skip,
      take: limitNum,
      orderBy: { startedAt: 'desc' },
      include: { dataSource: { select: { name: true } } },
    }),
    prisma.dataSyncLog.count(),
  ]);

  res.json({
    data: logs,
    pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
  });
});

// DELETE /api/admin/products/:id - hard delete
router.delete('/products/:id', authenticate, requireAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await prisma.product.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    const code = prismaErrorCode(err);
    if (code === 'P2025') {
      res.status(404).json({ error: 'Product not found' });
      return;
    }
    if (code === 'P2003') {
      res.status(409).json({
        error: 'Cannot delete a product referenced by existing orders; deactivate it instead',
      });
      return;
    }
    throw err;
  }
});

export default router;
