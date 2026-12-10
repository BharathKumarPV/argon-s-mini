/**
 * Background job that expires unpaid 15-minute soft inventory & capacity reservations,
 * releasing product stock and FarmerDailyCapacity atomically in deterministic lock order,
 * and purging delivery GPS breadcrumbs older than 30 days.
 */
import { prisma } from '../lib/prisma';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';
import { releaseReservationsForOrdersTx } from '../services/inventoryService';

export async function expireDueInventoryReservations(now = new Date()): Promise<{
  expiredOrders: number;
  releasedReservations: number;
}> {
  const expiredRes = await prisma.inventoryReservation.findMany({
    where: {
      status: 'ACTIVE',
      expiresAt: { lt: now },
    },
    select: { orderId: true },
  });

  const orderIds = [...new Set(expiredRes.map((r) => r.orderId))].sort((a, b) => a.localeCompare(b));
  if (orderIds.length === 0) {
    return { expiredOrders: 0, releasedReservations: 0 };
  }

  return enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx) => {
      // Check which orders are still unpaid / PAYMENT_PENDING / PENDING without a CAPTURED payment
      const releasableOrderIds: string[] = [];
      const groupIds = new Set<string>();

      for (const orderId of orderIds) {
        const order = await tx.order.findUnique({
          where: { id: orderId },
          include: { payments: true },
        });
        if (!order) continue;
        const hasCapturedDirect = (order.payments ?? []).some((p) => p.status === 'CAPTURED');
        if (hasCapturedDirect) continue;

        if (order.orderGroupId) {
          const grpPay = await tx.payment.findUnique({ where: { orderGroupId: order.orderGroupId } });
          if (grpPay?.status === 'CAPTURED') continue;
          groupIds.add(order.orderGroupId);
        }

        if (['PAYMENT_PENDING', 'PENDING', 'CREATED'].includes(order.status)) {
          releasableOrderIds.push(order.id);
        }
      }

      if (releasableOrderIds.length === 0) {
        return { expiredOrders: 0, releasedReservations: 0 };
      }

      const { releasedCount } = await releaseReservationsForOrdersTx(tx, releasableOrderIds, {
        targetStatus: 'EXPIRED',
        reason: '15-minute checkout payment window expired',
      });

      for (const oid of releasableOrderIds) {
        await tx.order.updateMany({
          where: { id: oid, status: { in: ['PAYMENT_PENDING', 'PENDING', 'CREATED'] } },
          data: {
            status: 'CANCELLED',
            cancelReason: 'PAYMENT_TIMEOUT_15M',
            cancelledBy: 'SYSTEM_EXPIRY_JOB',
          },
        });
      }

      for (const gid of groupIds) {
        await tx.orderGroup.updateMany({
          where: { id: gid, status: 'PAYMENT_PENDING' },
          data: { status: 'CANCELLED' },
        });
      }

      return {
        expiredOrders: releasableOrderIds.length,
        releasedReservations: releasedCount,
      };
    });
  }).waitPromise;
}

/**
 * Purges delivery GPS breadcrumb points older than 30 days for privacy compliance.
 */
export async function purgeExpiredTrackingPoints(now = new Date()): Promise<{ purgedCount: number }> {
  const cutoff = new Date(now.getTime() - 30 * 24 * 3600_000);
  const res = await prisma.trackingPoint.deleteMany({
    where: {
      recordedAt: { lt: cutoff },
    },
  });
  return { purgedCount: res.count };
}
