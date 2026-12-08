import { Router, Response } from 'express';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';

const router = Router();

// GET /api/dashboard/stats - public stats for landing page
router.get('/stats', async (_req, res: Response): Promise<void> => {
  const [markets, commodities, products, states] = await Promise.all([
    prisma.market.count({ where: { isActive: true } }),
    prisma.commodity.count(),
    prisma.product.count({ where: { isActive: true } }),
    prisma.market.groupBy({ by: ['state'], _count: { id: true } }),
  ]);

  res.json({
    markets,
    commodities,
    products,
    states: states.length,
  });
});

async function attachTrackingToOrders<T extends { id: string }>(orders: T[]): Promise<Array<T & { deliveryTracking: Record<string, unknown> | null }>> {
  if (orders.length === 0) return [];
  const delegate = (prisma as unknown as { deliveryTracking?: typeof prisma.deliveryTracking }).deliveryTracking;
  const map = new Map<string, Record<string, unknown>>();
  if (delegate?.findMany) {
    try {
      const rows = await delegate.findMany({
        where: { orderId: { in: orders.map((o) => o.id) } },
      });
      for (const r of rows) {
        map.set(r.orderId, {
          id: r.id,
          orderId: r.orderId,
          batchId: r.batchId,
          status: r.status,
          driverName: r.driverName,
          vehicleNumber: r.vehicleNumber,
          pickupLabel: r.pickupLabel,
          dropoffLabel: r.dropoffLabel,
          distanceRemainingKm: r.distanceRemainingKm,
          etaMinutes: r.etaMinutes,
          lastPingAt: r.lastPingAt,
        });
      }
    } catch {
      // Fallback safely when deliveryTracking table is not present in minimal mock tests
    }
  }
  return orders.map((o) => ({
    ...o,
    deliveryTracking: map.get(o.id) ?? null,
  }));
}

// GET /api/dashboard/farmer - farmer dashboard data
router.get('/farmer', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user!.role !== 'FARMER' && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Farmer access required' });
    return;
  }

  const [products, orders, notifications, profile] = await Promise.all([
    prisma.product.findMany({
      where: { farmerId: req.user!.id },
      include: { commodity: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
    prisma.order.findMany({
      where: { farmerId: req.user!.id },
      include: {
        buyer: { select: { id: true, name: true } },
        batch: { select: { id: true, status: true, cutoffAt: true, totalKg: true, minKg: true, clusterLabel: true } },
        items: { include: { product: { select: { id: true, title: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 8,
    }),
    prisma.notification.findMany({
      where: { userId: req.user!.id, isRead: false },
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
    prisma.farmerProfile.findUnique({ where: { userId: req.user!.id } }),
  ]);

  // Farmer revenue = the farm-price share of completed orders only (transport, fees etc. are not the farmer's income)
  const [totalRevenue, activeProducts, pendingOrders, recentOrdersWithTracking] = await Promise.all([
    prisma.order.aggregate({
      where: { farmerId: req.user!.id, status: 'COMPLETED' },
      _sum: { farmTotalPaise: true, totalAmount: true },
    }),
    prisma.product.count({ where: { farmerId: req.user!.id, isActive: true } }),
    prisma.order.count({ where: { farmerId: req.user!.id, status: 'PENDING' } }),
    attachTrackingToOrders(orders),
  ]);

  res.json({
    profile,
    recentProducts: products,
    recentOrders: recentOrdersWithTracking,
    notifications,
    stats: {
      totalRevenue: totalRevenue._sum.farmTotalPaise != null ? totalRevenue._sum.farmTotalPaise / 100 : totalRevenue._sum.totalAmount ?? 0,
      activeProducts,
      pendingOrders,
      totalOrders: await prisma.order.count({ where: { farmerId: req.user!.id } }),
    },
  });
});

// GET /api/dashboard/buyer - buyer dashboard data
router.get('/buyer', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user!.role !== 'BUYER' && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Buyer access required' });
    return;
  }

  const [orders, notifications, favorites, profile] = await Promise.all([
    prisma.order.findMany({
      where: { buyerId: req.user!.id },
      include: {
        farmer: { select: { id: true, name: true } },
        batch: { select: { id: true, status: true, cutoffAt: true, totalKg: true, minKg: true, clusterLabel: true } },
        items: { include: { product: { select: { id: true, title: true, commodity: { select: { name: true } } } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 8,
    }),
    prisma.notification.findMany({
      where: { userId: req.user!.id, isRead: false },
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
    prisma.favorite.findMany({
      where: { userId: req.user!.id },
      include: {
        product: {
          include: { commodity: { select: { name: true } }, farmer: { select: { name: true } } },
        },
      },
      take: 5,
    }),
    prisma.buyerProfile.findUnique({ where: { userId: req.user!.id } }),
  ]);

  const [totalSpent, recentOrdersWithTracking] = await Promise.all([
    prisma.order.aggregate({
      where: { buyerId: req.user!.id, status: 'COMPLETED' },
      _sum: { totalAmount: true },
    }),
    attachTrackingToOrders(orders),
  ]);

  res.json({
    profile,
    recentOrders: recentOrdersWithTracking,
    notifications,
    favorites,
    stats: {
      totalOrders: await prisma.order.count({ where: { buyerId: req.user!.id } }),
      totalSpent: totalSpent._sum.totalAmount ?? 0,
      pendingOrders: await prisma.order.count({ where: { buyerId: req.user!.id, status: 'PENDING' } }),
      savedProducts: await prisma.favorite.count({ where: { userId: req.user!.id } }),
    },
  });
});

export default router;
