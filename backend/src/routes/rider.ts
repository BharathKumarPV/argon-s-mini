import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/roles';
import { extendDeliveryOtpIfDelayedTx, issueOrResendOtpTx } from '../services/otpService';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';
import { haversineKm, resolveLocation } from '../lib/geo';
import { computeHeadingDeg, computeEtaMinutes } from './tracking';
import { trackingHub, buildNineStageTimeline, resolveNineDeliveryStage } from '../services/trackingHub';

const router = Router();
const requireRiderOrFarmerOrAdmin = requireRole('RIDER', 'FARMER', 'ADMIN');

// GET /api/rider/deliveries - Assigned and ready-for-dispatch deliveries for Rider / Farmer self-delivery
router.get('/deliveries', authenticate, requireRiderOrFarmerOrAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const role = req.user!.role;
  const where: Record<string, unknown> =
    role === 'FARMER'
      ? {
          farmerId: req.user!.id,
          status: { in: ['ACCEPTED', 'PROCESSING', 'READY', 'OUT_FOR_DELIVERY', 'COMPLETED'] },
        }
      : {
          status: { in: ['READY', 'OUT_FOR_DELIVERY', 'COMPLETED'] },
        };

  const orders = await prisma.order.findMany({
    where,
    orderBy: { updatedAt: 'desc' },
    take: 40,
    include: {
      buyer: { select: { id: true, name: true, mobile: true } },
      farmer: { select: { id: true, name: true, mobile: true } },
      address: true,
      items: { include: { product: { select: { id: true, title: true, unit: true, location: true } } } },
      deliveryTracking: true,
    },
  });

  res.json({ deliveries: orders });
});

// POST /api/rider/deliveries/:orderId/accept - Claim/start delivery, activate foreground GPS pinging, and issue 240-min Delivery OTP
router.post(
  '/deliveries/:orderId/accept',
  authenticate,
  requireRiderOrFarmerOrAdmin,
  async (req: AuthRequest, res: Response): Promise<void> => {
    const order = await prisma.order.findUnique({
      where: { id: req.params.orderId },
      include: { buyer: true, farmer: true, address: true },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    if (req.user!.role === 'FARMER' && order.farmerId !== req.user!.id) {
      res.status(403).json({ error: 'Not authorized for this order' });
      return;
    }

    const [farmerProfile, buyerProfile] = await Promise.all([
      prisma.farmerProfile.findUnique({ where: { userId: order.farmerId } }),
      prisma.buyerProfile.findUnique({ where: { userId: order.buyerId } }),
    ]);

    const resolvedPickup = resolveLocation(farmerProfile) ?? { lat: 19.9975, lng: 73.7898 };
    const resolvedDropoff =
      order.address?.latitude && order.address?.longitude
        ? { lat: order.address.latitude, lng: order.address.longitude }
        : resolveLocation(buyerProfile) ?? { lat: 18.5204, lng: 73.8567 };

    const pickupLabel = farmerProfile
      ? `${farmerProfile.village ? `${farmerProfile.village}, ` : ''}${farmerProfile.district}, ${farmerProfile.state}`
      : 'Farm Pickup';
    const dropoffLabel = order.address
      ? `${order.address.line1}, ${order.address.city}`
      : buyerProfile
      ? `${buyerProfile.district}, ${buyerProfile.state}`
      : 'Customer Delivery Address';

    const distKm = Math.round(haversineKm(resolvedPickup, resolvedDropoff) * 100) / 100;
    const etaMinutes = computeEtaMinutes(distKm, 38, 'IN_TRANSIT');
    const headingDeg = computeHeadingDeg(resolvedPickup, resolvedDropoff);

    const result = await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx) => {
        const updatedOrder = await tx.order.update({
          where: { id: order.id },
          data: {
            status: 'OUT_FOR_DELIVERY',
            riderId: req.user!.id,
          },
        });

        const trackingRow = await tx.deliveryTracking.upsert({
          where: { orderId: order.id },
          create: {
            orderId: order.id,
            status: 'IN_TRANSIT',
            driverName: req.user!.name,
            driverPhone: order.farmer?.mobile || '9876543210',
            vehicleNumber: req.body?.vehicleNumber || 'MH-12-KC-2026',
            pickupLat: resolvedPickup.lat,
            pickupLng: resolvedPickup.lng,
            pickupLabel,
            dropoffLat: resolvedDropoff.lat,
            dropoffLng: resolvedDropoff.lng,
            dropoffLabel,
            currentLat: resolvedPickup.lat,
            currentLng: resolvedPickup.lng,
            headingDeg,
            speedKmh: 36,
            distanceRemainingKm: distKm,
            etaMinutes,
            isLivePingActive: true,
            lastPingAt: new Date(),
          },
          update: {
            status: 'IN_TRANSIT',
            driverName: req.user!.name,
            isLivePingActive: true,
            lastPingAt: new Date(),
          },
        });

        // Issue 240-minute DELIVERY_HANDOFF OTP to buyer
        const otp = await issueOrResendOtpTx(tx, {
          purpose: 'DELIVERY_HANDOFF',
          targetPhone: order.buyer?.mobile || '+919876543210',
          userId: order.buyerId,
          orderId: order.id,
        });

        return { order: updatedOrder, tracking: trackingRow, deliveryOtp: otp };
      });
    }).waitPromise;

    trackingHub.setTelemetryMeta(order.id, {
      deliveryPartnerId: req.user!.id,
      deliveryStage: 'TRAVELLING_TO_CUSTOMER',
      driverOnline: true,
      lastUpdatedEpochMs: Date.now(),
    });

    trackingHub.broadcastOrderTracking(order.id, 'tracking:status_updated', {
      orderId: order.id,
      orderStatus: 'OUT_FOR_DELIVERY',
      tracking: {
        ...result.tracking,
        deliveryPartnerId: req.user!.id,
        deliveryStage: 'TRAVELLING_TO_CUSTOMER',
        deliveryStages: buildNineStageTimeline('TRAVELLING_TO_CUSTOMER'),
      },
    });

    res.json(result);
  }
);

// POST /api/rider/deliveries/:orderId/ping - Active-delivery-only GPS ping with automatic OTP delay extension
router.post(
  '/deliveries/:orderId/ping',
  authenticate,
  requireRiderOrFarmerOrAdmin,
  async (req: AuthRequest, res: Response): Promise<void> => {
    const parsed = z
      .object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
        accuracyMeters: z.number().finite().min(0).max(5000).optional(),
        headingDeg: z.number().finite().min(0).max(360).optional(),
        speedKmh: z.number().finite().min(0).max(200).optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
      return;
    }

    const order = await prisma.order.findUnique({
      where: { id: req.params.orderId },
      include: { deliveryTracking: true },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    if (order.status === 'COMPLETED' || order.status === 'CANCELLED') {
      res.status(409).json({
        error: 'Live GPS pinging is automatically stopped once delivery is completed or cancelled.',
        code: 'LIVE_PING_STOPPED',
      });
      return;
    }

    const result = await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx) => {
        const tracking = order.deliveryTracking;
        if (!tracking) {
          throw new Error('Tracking not initialized');
        }
        const prevPos = { lat: tracking.currentLat, lng: tracking.currentLng };
        const nextPos = { lat: parsed.data.lat, lng: parsed.data.lng };
        const distKm =
          Math.round(
            haversineKm(nextPos, { lat: tracking.dropoffLat, lng: tracking.dropoffLng }) * 100
          ) / 100;
        const speed = parsed.data.speedKmh ?? 36;
        const etaMinutes = Math.max(1, Math.round((distKm / Math.max(15, speed)) * 60));
        const headingDeg =
          parsed.data.headingDeg ??
          (Math.abs(nextPos.lat - prevPos.lat) > 1e-5 || Math.abs(nextPos.lng - prevPos.lng) > 1e-5
            ? computeHeadingDeg(prevPos, nextPos)
            : tracking.headingDeg);
        const nextStatus = distKm <= 1.5 ? 'NEAR_DROP' : 'IN_TRANSIT';

        await tx.trackingPoint.create({
          data: {
            trackingId: tracking.id,
            lat: parsed.data.lat,
            lng: parsed.data.lng,
            recordedAt: new Date(),
          },
        });

        const updatedTracking = await tx.deliveryTracking.update({
          where: { id: tracking.id },
          data: {
            currentLat: parsed.data.lat,
            currentLng: parsed.data.lng,
            headingDeg,
            speedKmh: speed,
            distanceRemainingKm: distKm,
            etaMinutes,
            status: nextStatus,
            isLivePingActive: true,
            lastPingAt: new Date(),
          },
        });

        const otpExtension = await extendDeliveryOtpIfDelayedTx(tx, order.id);
        return { tracking: updatedTracking, otpExtension };
      });
    }).waitPromise;

    const stage = resolveNineDeliveryStage(
      order.status,
      result.tracking.status,
      result.tracking.status === 'NEAR_DROP' ? 92 : 65,
      null
    );

    trackingHub.setTelemetryMeta(order.id, {
      deliveryPartnerId: req.user!.id,
      ...(parsed.data.accuracyMeters !== undefined ? { accuracyMeters: parsed.data.accuracyMeters } : {}),
      deliveryStage: stage,
      driverOnline: true,
      lastUpdatedEpochMs: Date.now(),
    });

    trackingHub.broadcastOrderTracking(order.id, 'tracking:location_updated', {
      orderId: order.id,
      orderStatus: order.status,
      tracking: {
        ...result.tracking,
        deliveryPartnerId: req.user!.id,
        accuracyMeters: parsed.data.accuracyMeters ?? null,
        deliveryStage: stage,
        deliveryStages: buildNineStageTimeline(stage),
      },
    });

    res.json(result);
  }
);

export default router;

