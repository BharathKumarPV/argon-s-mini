import { Router, Response } from 'express';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';
import { haversineKm, resolveLocation, LatLng } from '../lib/geo';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';
import { getJwtSecret } from '../config/env';
import {
  trackingHub,
  NINE_DELIVERY_STAGES,
  NineDeliveryStage,
  resolveNineDeliveryStage,
  buildNineStageTimeline,
} from '../services/trackingHub';

const router = Router();

export const TRACKING_STATUSES = [
  'ASSIGNED',
  'PICKED_UP',
  'IN_TRANSIT',
  'NEAR_DROP',
  'DELIVERED',
] as const;

export type TrackingStatus = (typeof TRACKING_STATUSES)[number];

/** Contact details (including full driver phone) are revealed once the order is ACCEPTED or later. */
const CONTACT_VISIBLE = ['ACCEPTED', 'PROCESSING', 'READY', 'COMPLETED'];

/** Orders in these statuses automatically initialize a DeliveryTracking record when queried. */
const AUTO_INIT_STATUSES = ['ACCEPTED', 'PROCESSING', 'READY', 'COMPLETED'];

const DEFAULT_PICKUP: LatLng = { lat: 19.9975, lng: 73.7898 }; // Nashik, Maharashtra
const DEFAULT_DROPOFF: LatLng = { lat: 18.5204, lng: 73.8567 }; // Pune, Maharashtra

export interface FleetDriverCandidate {
  driverName: string;
  driverPhone: string;
  vehicleNumber: string;
  homeCoords: LatLng;
  corridor: string;
  preferredMode: 'BATCH' | 'SINGLE';
}

/**
 * Verified regional logistics fleet pool used for spatial proximity + active-load
 * dispatch assignment (modeled on Uber / Rapido / Ola dispatch rings).
 */
export const REGIONAL_DRIVER_FLEET: readonly FleetDriverCandidate[] = [
  {
    driverName: 'Vikram Chauhan',
    driverPhone: '9876543210',
    vehicleNumber: 'MH-15-KC-4021',
    homeCoords: { lat: 19.9975, lng: 73.7898 }, // Nashik Hub
    corridor: 'West Maharashtra Corridor',
    preferredMode: 'BATCH',
  },
  {
    driverName: 'Suresh Jadhav',
    driverPhone: '9823415678',
    vehicleNumber: 'MH-12-KC-7814',
    homeCoords: { lat: 19.85, lng: 73.82 }, // Sinnar / Pune Highway
    corridor: 'Nashik-Pune Direct Express',
    preferredMode: 'SINGLE',
  },
  {
    driverName: 'Prakash Deshmukh',
    driverPhone: '9890123456',
    vehicleNumber: 'MH-14-KC-5509',
    homeCoords: { lat: 19.1, lng: 73.95 }, // Chakan / Khed Agri Hub
    corridor: 'Sahyadri Feeder Corridor',
    preferredMode: 'SINGLE',
  },
  {
    driverName: 'Harpreet Singh Gill',
    driverPhone: '9814056789',
    vehicleNumber: 'PB-10-KC-9032',
    homeCoords: { lat: 29.6857, lng: 76.9905 }, // Karnal / North GT Road
    corridor: 'Northern Grain Highway',
    preferredMode: 'BATCH',
  },
  {
    driverName: 'Manjunath Gowda',
    driverPhone: '9845067812',
    vehicleNumber: 'KA-04-KC-3318',
    homeCoords: { lat: 13.0827, lng: 77.5877 }, // Yeshwanthpur / Bengaluru Hub
    corridor: 'Southern Deccan Corridor',
    preferredMode: 'SINGLE',
  },
  {
    driverName: 'Rajeshwar Yadav',
    driverPhone: '9826034590',
    vehicleNumber: 'MP-09-KC-6140',
    homeCoords: { lat: 22.7196, lng: 75.8577 }, // Indore / Malwa Hub
    corridor: 'Central Agri Express',
    preferredMode: 'BATCH',
  },
];

type TrackingPrismaClient = typeof prisma;

/**
 * Executes a tracking mutation inside an ACID Prisma transaction, serialized via
 * enqueueSqliteWrite when backed by SQLite so concurrent requests never hit SQLITE_BUSY
 * or partial state writes.
 */
async function runTrackingTx<T>(fn: (tx: TrackingPrismaClient) => Promise<T>): Promise<T> {
  const exec = async () => {
    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction(async (tx) => fn(tx as unknown as TrackingPrismaClient));
    }
    return fn(prisma);
  };
  return enqueueSqliteWrite(exec).waitPromise;
}


function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round5(n: number): number {
  return Math.round(n * 100000) / 100000;
}

export function computeHeadingDeg(from: LatLng, to: LatLng): number {
  const dLat = to.lat - from.lat;
  const dLng = to.lng - from.lng;
  if (Math.abs(dLat) < 1e-6 && Math.abs(dLng) < 1e-6) return 0;
  const rad = Math.atan2(dLng, dLat);
  const deg = (rad * 180) / Math.PI;
  return Math.round((deg + 360) % 360);
}

export function computeEtaMinutes(distanceRemainingKm: number, speedKmh: number, status: string): number {
  if (status === 'DELIVERED' || distanceRemainingKm <= 0.05) return 0;
  const effectiveSpeed = Math.max(18, speedKmh > 0 ? speedKmh : 38);
  return Math.max(1, Math.round((distanceRemainingKm / effectiveSpeed) * 60));
}

export function maskDriverPhone(phone: string, showFull: boolean): string {
  const cleaned = String(phone || '9876543210').trim();
  if (showFull) return cleaned;
  if (cleaned.length <= 4) return '••••';
  return `${cleaned.slice(0, 2)}••••••${cleaned.slice(-2)}`;
}

/**
 * Generates smooth highway-style interpolated coordinates between pickup and dropoff
 * with a gentle perpendicular curve so simulated rider movement follows a realistic corridor.
 */
export function interpolateWaypoints(pickup: LatLng, dropoff: LatLng, steps = 6): LatLng[] {
  const pts: LatLng[] = [];
  const dLat = dropoff.lat - pickup.lat;
  const dLng = dropoff.lng - pickup.lng;
  // Subtle perpendicular bend proportional to route span
  const perpLat = -dLng * 0.08;
  const perpLng = dLat * 0.08;

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const bend = Math.sin(t * Math.PI);
    pts.push({
      lat: round5(pickup.lat + dLat * t + perpLat * bend),
      lng: round5(pickup.lng + dLng * t + perpLng * bend),
    });
  }
  return pts;
}

function initialTrackingStatusForOrder(orderStatus: string, batchStatus?: string | null): {
  status: TrackingStatus;
  stepIndex: number;
} {
  if (orderStatus === 'COMPLETED' || batchStatus === 'DELIVERED') {
    return { status: 'DELIVERED', stepIndex: 6 };
  }
  if (orderStatus === 'READY' || batchStatus === 'DISPATCHED') {
    return { status: 'IN_TRANSIT', stepIndex: 2 };
  }
  if (orderStatus === 'PROCESSING') {
    return { status: 'PICKED_UP', stepIndex: 1 };
  }
  return { status: 'ASSIGNED', stepIndex: 0 };
}

async function resolveOrderLocations(
  tx: TrackingPrismaClient,
  order: {
    farmerId: string;
    buyerId: string;
    items?: Array<{ product?: { location?: string | null } | null }>;
    batch?: { clusterLabel?: string | null } | null;
  }
) {
  const [farmerProfile, buyerProfile] = await Promise.all([
    tx.farmerProfile.findUnique({ where: { userId: order.farmerId } }),
    tx.buyerProfile.findUnique({ where: { userId: order.buyerId } }),
  ]);

  const resolvedPickup = resolveLocation(farmerProfile) ?? { ...DEFAULT_PICKUP, source: 'district-centroid' as const };
  const resolvedDropoff = resolveLocation(buyerProfile) ?? { ...DEFAULT_DROPOFF, source: 'district-centroid' as const };

  // If pickup and dropoff happen to share the exact same district centroid, offset pickup slightly
  // so the route and rider movement remain clearly visible on the map.
  const samePoint =
    Math.abs(resolvedPickup.lat - resolvedDropoff.lat) < 0.002 &&
    Math.abs(resolvedPickup.lng - resolvedDropoff.lng) < 0.002;
  const pickupCoords: LatLng = samePoint
    ? { lat: round5(resolvedPickup.lat + 0.045), lng: round5(resolvedPickup.lng - 0.045) }
    : { lat: resolvedPickup.lat, lng: resolvedPickup.lng };
  const dropoffCoords: LatLng = { lat: resolvedDropoff.lat, lng: resolvedDropoff.lng };

  const rawPickupLabel = farmerProfile
    ? `${farmerProfile.village ? `${farmerProfile.village}, ` : ''}${farmerProfile.district}, ${farmerProfile.state}`
    : order.items?.[0]?.product?.location || 'Farm Gate Pickup';
  const pickupLabel = rawPickupLabel.replace(/\s*\[DEMO\]\s*/gi, '').trim();

  const rawDropoffLabel = buyerProfile
    ? `${buyerProfile.companyName ? `${buyerProfile.companyName.replace(/\s*\[DEMO\]\s*/gi, '').trim()}, ` : ''}${buyerProfile.district}, ${buyerProfile.state}`
    : order.batch?.clusterLabel || 'Buyer Delivery Hub';
  const dropoffLabel = rawDropoffLabel.replace(/\s*\[DEMO\]\s*/gi, '').trim();

  return { pickupCoords, dropoffCoords, pickupLabel, dropoffLabel };
}

/**
 * Spatial & load-balanced driver dispatch selector (Rapido / Uber / Ola architecture):
 * 1. If the order belongs to a pooled `batchId` that already has an active driver assigned,
 *    coalesce onto that same cluster truck so all orders in the batch share a unified rider.
 * 2. Otherwise, inspect active in-flight deliveries across the fleet and score candidates by
 *    Haversine distance to farm pickup + active order load penalty so concurrent orders deviate
 *    cleanly across available nearby drivers.
 */
async function assignOptimalDriver(
  tx: TrackingPrismaClient,
  order: { id: string; batchId?: string | null; fulfilment?: string | null },
  pickupCoords: LatLng
): Promise<{ driverName: string; driverPhone: string; vehicleNumber: string }> {
  if (order.batchId) {
    const existingBatchTrackings = await tx.deliveryTracking.findMany({
      where: { batchId: order.batchId },
    });
    const peer = existingBatchTrackings.find((t) => t.orderId !== order.id && t.driverPhone);
    if (peer) {
      return {
        driverName: peer.driverName,
        driverPhone: peer.driverPhone,
        vehicleNumber: peer.vehicleNumber,
      };
    }
  }

  const activeDeliveries = await tx.deliveryTracking.findMany({
    where: {
      status: { in: ['ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'NEAR_DROP'] },
    },
  });

  const activeCountByPhone = new Map<string, number>();
  for (const row of activeDeliveries) {
    if (row.orderId === order.id) continue;
    activeCountByPhone.set(row.driverPhone, (activeCountByPhone.get(row.driverPhone) ?? 0) + 1);
  }

  let bestDriver = REGIONAL_DRIVER_FLEET[0];
  let bestScore = Number.POSITIVE_INFINITY;

  for (const candidate of REGIONAL_DRIVER_FLEET) {
    const distKm = haversineKm(candidate.homeCoords, pickupCoords);
    const activeLoad = activeCountByPhone.get(candidate.driverPhone) ?? 0;
    // Penalize busy drivers by 180km equivalent per active order so concurrent dispatches deviate to free nearby drivers
    const score = distKm + activeLoad * 180;
    if (score < bestScore) {
      bestScore = score;
      bestDriver = candidate;
    }
  }

  return {
    driverName: bestDriver.driverName,
    driverPhone: bestDriver.driverPhone,
    vehicleNumber: bestDriver.vehicleNumber,
  };
}

async function ensureTrackingRecord(order: {
  id: string;
  status: string;
  fulfilment?: string | null;
  farmerId: string;
  buyerId: string;
  batchId?: string | null;
  batch?: { status?: string | null; clusterLabel?: string | null } | null;
  items?: Array<{ product?: { location?: string | null } | null }>;
}) {
  const existing = await prisma.deliveryTracking.findUnique({
    where: { orderId: order.id },
    include: { points: { orderBy: { recordedAt: 'asc' } } },
  });
  if (existing) return existing;

  try {
    return await runTrackingTx(async (tx) => {
      const doubleCheck = await tx.deliveryTracking.findUnique({
        where: { orderId: order.id },
        include: { points: { orderBy: { recordedAt: 'asc' } } },
      });
      if (doubleCheck) return doubleCheck;

      const { pickupCoords, dropoffCoords, pickupLabel, dropoffLabel } = await resolveOrderLocations(tx, order);
      const { status, stepIndex } = initialTrackingStatusForOrder(order.status, order.batch?.status);
      const waypoints = interpolateWaypoints(pickupCoords, dropoffCoords, 6);
      const current = waypoints[Math.min(stepIndex, waypoints.length - 1)];
      const nextPt = waypoints[Math.min(stepIndex + 1, waypoints.length - 1)];
      const distKm = round2(haversineKm(current, dropoffCoords));
      const speedKmh = status === 'DELIVERED' ? 0 : status === 'ASSIGNED' ? 28 : 42;
      const etaMinutes = computeEtaMinutes(distKm, speedKmh, status);
      const headingDeg = computeHeadingDeg(current, nextPt);

      const assignedDriver = await assignOptimalDriver(tx, order, pickupCoords);

      const initialPoints = waypoints.slice(0, stepIndex + 1);
      const baseTime = Date.now() - initialPoints.length * 120_000;

      const created = await tx.deliveryTracking.create({
        data: {
          orderId: order.id,
          batchId: order.batchId ?? null,
          status,
          driverName: assignedDriver.driverName,
          driverPhone: assignedDriver.driverPhone,
          vehicleNumber: assignedDriver.vehicleNumber,
          pickupLat: pickupCoords.lat,
          pickupLng: pickupCoords.lng,
          pickupLabel,
          dropoffLat: dropoffCoords.lat,
          dropoffLng: dropoffCoords.lng,
          dropoffLabel,
          currentLat: current.lat,
          currentLng: current.lng,
          headingDeg,
          speedKmh,
          distanceRemainingKm: distKm,
          etaMinutes,
          lastPingAt: new Date(),
        },
      });

      for (let i = 0; i < initialPoints.length; i++) {
        await tx.trackingPoint.create({
          data: {
            trackingId: created.id,
            lat: initialPoints[i].lat,
            lng: initialPoints[i].lng,
            recordedAt: new Date(baseTime + i * 120_000),
          },
        });
      }

      return tx.deliveryTracking.findUnique({
        where: { id: created.id },
        include: { points: { orderBy: { recordedAt: 'asc' } } },
      });
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'P2002') {
      return prisma.deliveryTracking.findUnique({
        where: { orderId: order.id },
        include: { points: { orderBy: { recordedAt: 'asc' } } },
      });
    }
    throw err;
  }
}


function formatTrackingPayload(
  tracking: NonNullable<Awaited<ReturnType<typeof ensureTrackingRecord>>>,
  order: {
    id: string;
    status: string;
    fulfilment: string;
    lastMile?: string | null;
    buyerId: string;
    farmerId: string;
    riderId?: string | null;
    batchId?: string | null;
    buyer?: { id: string; name: string } | null;
    farmer?: { id: string; name: string } | null;
    batch?: { id: string; status: string; clusterLabel?: string | null } | null;
  },
  showFullContact: boolean,
  canUpdateLocation = false,
  canSimulate = true
) {
  const dropoff: LatLng = { lat: tracking.dropoffLat, lng: tracking.dropoffLng };
  const current: LatLng = { lat: tracking.currentLat, lng: tracking.currentLng };
  const pickup: LatLng = { lat: tracking.pickupLat, lng: tracking.pickupLng };

  const totalRouteKm = Math.max(0.5, round2(haversineKm(pickup, dropoff)));
  const distanceRemainingKm =
    tracking.status === 'DELIVERED' ? 0 : round2(haversineKm(current, dropoff));
  const etaMinutes = computeEtaMinutes(distanceRemainingKm, tracking.speedKmh, tracking.status);
  const progressPct =
    tracking.status === 'DELIVERED'
      ? 100
      : Math.min(99, Math.max(0, Math.round(((totalRouteKm - distanceRemainingKm) / totalRouteKm) * 100)));

  const meta = trackingHub.getTelemetryMeta(order.id);
  const deliveryStage = resolveNineDeliveryStage(
    order.status,
    tracking.status,
    progressPct,
    meta?.deliveryStage ?? null
  );
  const deliveryStages = buildNineStageTimeline(deliveryStage);

  const lastPingMs = tracking.lastPingAt ? new Date(tracking.lastPingAt).getTime() : Date.now();
  const ageSeconds = Math.max(0, Math.round((Date.now() - lastPingMs) / 1000));
  const isStale = tracking.status !== 'DELIVERED' && ageSeconds > 90;

  return {
    initialized: true,
    orderId: order.id,
    orderStatus: order.status,
    deliveryStage,
    deliveryStages,
    fulfilment: order.fulfilment,
    contactVisible: showFullContact,
    canUpdateLocation,
    canSimulate,
    order: {
      id: order.id,
      status: order.status,
      fulfilment: order.fulfilment,
      lastMile: order.lastMile ?? null,
      buyerId: order.buyerId,
      farmerId: order.farmerId,
      buyerName: order.buyer?.name ?? null,
      farmerName: order.farmer?.name ?? null,
      batch: order.batch ?? null,
      contactVisible: showFullContact,
    },
    tracking: {
      id: tracking.id,
      orderId: tracking.orderId,
      batchId: tracking.batchId ?? null,
      deliveryPartnerId:
        order.riderId ??
        meta?.deliveryPartnerId ??
        (tracking as { deliveredByUserId?: string | null }).deliveredByUserId ??
        order.farmerId,
      status: tracking.status as TrackingStatus,
      deliveryStage,
      deliveryStages,
      driverName: tracking.driverName,
      driverPhone: maskDriverPhone(tracking.driverPhone, showFullContact),
      vehicleNumber: tracking.vehicleNumber,
      pickupLat: tracking.pickupLat,
      pickupLng: tracking.pickupLng,
      pickupLabel: tracking.pickupLabel,
      dropoffLat: tracking.dropoffLat,
      dropoffLng: tracking.dropoffLng,
      dropoffLabel: tracking.dropoffLabel,
      currentLat: tracking.currentLat,
      currentLng: tracking.currentLng,
      pickup: {
        lat: tracking.pickupLat,
        lng: tracking.pickupLng,
        label: tracking.pickupLabel,
      },
      dropoff: {
        lat: tracking.dropoffLat,
        lng: tracking.dropoffLng,
        label: tracking.dropoffLabel,
      },
      current: {
        lat: tracking.currentLat,
        lng: tracking.currentLng,
      },
      headingDeg: tracking.headingDeg,
      speedKmh: tracking.speedKmh,
      accuracyMeters: meta?.accuracyMeters ?? null,
      isLivePingActive:
        (tracking as { isLivePingActive?: boolean }).isLivePingActive ??
        tracking.status !== 'DELIVERED',
      isStale,
      ageSeconds,
      totalRouteKm,
      distanceRemainingKm,
      etaMinutes,
      progressPct,
      lastPingAt: tracking.lastPingAt,
      createdAt: tracking.createdAt,
      updatedAt: tracking.updatedAt,
      points: (tracking.points ?? []).map((pt) => ({
        id: pt.id,
        trackingId: tracking.id,
        lat: pt.lat,
        lng: pt.lng,
        recordedAt: pt.recordedAt,
      })),
      plannedWaypoints: interpolateWaypoints(pickup, dropoff, 18),
    },
  };
}

// GET /api/orders/:id/tracking
router.get('/:id/tracking', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const order = await prisma.order.findUnique({
    where: { id: req.params.id },
    include: {
      buyer: { select: { id: true, name: true } },
      farmer: { select: { id: true, name: true } },
      batch: { select: { id: true, status: true, clusterLabel: true } },
      items: { include: { product: { select: { id: true, title: true, location: true } } } },
    },
  });

  if (!order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }

  const isAdmin = req.user!.role === 'ADMIN';
  const isRider = req.user!.role === 'RIDER';
  if (order.buyerId !== req.user!.id && order.farmerId !== req.user!.id && !isAdmin && !isRider) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  const isOrderFarmer = req.user!.id === order.farmerId && req.user!.role === 'FARMER';
  const canUpdateLocation = (isOrderFarmer || isAdmin || isRider) && order.status !== 'CANCELLED';
  const canSimulate = order.status !== 'CANCELLED' && process.env.NODE_ENV !== 'production';
  const showFullContact = isAdmin || isRider || CONTACT_VISIBLE.includes(order.status) || order.status === 'OUT_FOR_DELIVERY';

  let existing = await prisma.deliveryTracking.findUnique({
    where: { orderId: order.id },
    include: { points: { orderBy: { recordedAt: 'asc' } } },
  });

  if (!existing && (AUTO_INIT_STATUSES.includes(order.status) || order.status === 'OUT_FOR_DELIVERY')) {
    existing = await ensureTrackingRecord(order);
  }

  if (!existing) {
    const { pickupCoords, dropoffCoords, pickupLabel, dropoffLabel } = await resolveOrderLocations(prisma, order);
    const totalRouteKm = Math.max(0.5, round2(haversineKm(pickupCoords, dropoffCoords)));
    const previewStage = resolveNineDeliveryStage(order.status, 'ASSIGNED', 0, null);
    res.json({
      initialized: false,
      orderId: order.id,
      orderStatus: order.status,
      fulfilment: order.fulfilment,
      contactVisible: showFullContact,
      canUpdateLocation,
      canSimulate,
      order: {
        id: order.id,
        status: order.status,
        fulfilment: order.fulfilment,
        lastMile: order.lastMile ?? null,
        buyerId: order.buyerId,
        farmerId: order.farmerId,
        buyerName: order.buyer?.name ?? null,
        farmerName: order.farmer?.name ?? null,
        batch: order.batch ?? null,
        contactVisible: showFullContact,
      },
      tracking: {
        id: null,
        orderId: order.id,
        batchId: order.batchId ?? null,
        deliveryPartnerId: null,
        status: 'ASSIGNED' as TrackingStatus,
        deliveryStage: previewStage,
        deliveryStages: buildNineStageTimeline(previewStage),
        driverName: 'Pending Dispatch Assignment',
        driverPhone: maskDriverPhone('9876543210', false),
        vehicleNumber: 'Awaiting acceptance',
        pickupLat: pickupCoords.lat,
        pickupLng: pickupCoords.lng,
        pickupLabel,
        dropoffLat: dropoffCoords.lat,
        dropoffLng: dropoffCoords.lng,
        dropoffLabel,
        currentLat: pickupCoords.lat,
        currentLng: pickupCoords.lng,
        pickup: { lat: pickupCoords.lat, lng: pickupCoords.lng, label: pickupLabel },
        dropoff: { lat: dropoffCoords.lat, lng: dropoffCoords.lng, label: dropoffLabel },
        current: { lat: pickupCoords.lat, lng: pickupCoords.lng },
        headingDeg: computeHeadingDeg(pickupCoords, dropoffCoords),
        speedKmh: 0,
        accuracyMeters: null,
        isLivePingActive: false,
        isStale: false,
        ageSeconds: 0,
        totalRouteKm,
        distanceRemainingKm: totalRouteKm,
        etaMinutes: computeEtaMinutes(totalRouteKm, 38, 'ASSIGNED'),
        progressPct: 0,
        lastPingAt: order.updatedAt,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        points: [{ id: 'preview-origin', trackingId: 'preview', lat: pickupCoords.lat, lng: pickupCoords.lng, recordedAt: order.createdAt }],
        plannedWaypoints: interpolateWaypoints(pickupCoords, dropoffCoords, 18),
      },
    });
    return;
  }

  res.json(formatTrackingPayload(existing, order, showFullContact, canUpdateLocation, canSimulate));
});

const NINE_STAGE_ENUM = NINE_DELIVERY_STAGES.map((s) => s.stage) as [NineDeliveryStage, ...NineDeliveryStage[]];

const LocationUpdateSchema = z.object({
  lat: z.number().finite().min(-90, 'lat must be >= -90').max(90, 'lat must be <= 90'),
  lng: z.number().finite().min(-180, 'lng must be >= -180').max(180, 'lng must be <= 180'),
  accuracyMeters: z.number().finite().min(0).max(5000).optional(),
  headingDeg: z.number().finite().min(0).max(360).optional(),
  speedKmh: z.number().finite().min(0).max(200).optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
  status: z.enum(TRACKING_STATUSES).optional(),
  deliveryStage: z.enum(NINE_STAGE_ENUM).optional(),
  driverName: z.string().trim().min(2).max(80).optional(),
  driverPhone: z.string().trim().min(6).max(20).optional(),
  vehicleNumber: z.string().trim().min(4).max(24).optional(),
});

async function applyVerifiedLocationUpdate(params: {
  orderId: string;
  actor: { id: string; role: string };
  input: z.infer<typeof LocationUpdateSchema>;
}) {
  const { orderId, actor, input } = params;
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      buyer: { select: { id: true, name: true } },
      farmer: { select: { id: true, name: true } },
      batch: { select: { id: true, status: true, clusterLabel: true } },
      items: { include: { product: { select: { id: true, title: true, location: true } } } },
    },
  });

  if (!order) {
    return { status: 404, body: { error: 'Order not found' } };
  }

  const isAdmin = actor.role === 'ADMIN';
  const isOrderFarmer = actor.id === order.farmerId && actor.role === 'FARMER';
  const isRider = actor.role === 'RIDER';
  if (!isOrderFarmer && !isAdmin && !isRider) {
    return {
      status: 403,
      body: { error: 'Only the assigned farmer, rider, or admin can publish live GPS coordinates' },
    };
  }

  if (order.status === 'CANCELLED') {
    return {
      status: 409,
      body: { error: 'Cannot update delivery tracking on a cancelled order', code: 'ORDER_CANCELLED' },
    };
  }

  const tracking = await ensureTrackingRecord(order);
  if (!tracking) {
    return { status: 500, body: { error: 'Could not initialize delivery tracking' } };
  }

  const { lat, lng, accuracyMeters, speedKmh, deliveryStage, driverName, driverPhone, vehicleNumber } = input;

  const { refreshed, effectiveOrderStatus, nextStatus } = await runTrackingTx(async (tx) => {
    const latestTracking =
      (await tx.deliveryTracking.findUnique({
        where: { id: tracking.id },
        include: { points: { orderBy: { recordedAt: 'asc' } } },
      })) ?? tracking;

    const dropoff: LatLng = { lat: latestTracking.dropoffLat, lng: latestTracking.dropoffLng };
    const prevPos: LatLng = { lat: latestTracking.currentLat, lng: latestTracking.currentLng };
    const nextPos: LatLng = { lat: round5(lat), lng: round5(lng) };
    const distKm = round2(haversineKm(nextPos, dropoff));
    const movedKm = haversineKm(prevPos, nextPos);

    let resolvedStatus: TrackingStatus = input.status ?? (latestTracking.status as TrackingStatus);
    if (!input.status) {
      if (deliveryStage === 'ORDER_DELIVERED' || distKm <= 0.15) resolvedStatus = 'DELIVERED';
      else if (deliveryStage === 'ARRIVING' || distKm <= 2.5) resolvedStatus = 'NEAR_DROP';
      else if (deliveryStage === 'ORDER_PICKED_UP') resolvedStatus = 'PICKED_UP';
      else if (resolvedStatus === 'ASSIGNED') resolvedStatus = 'IN_TRANSIT';
    }

    const resolvedSpeed =
      resolvedStatus === 'DELIVERED' ? 0 : (speedKmh ?? latestTracking.speedKmh ?? 40);
    const resolvedHeading =
      input.headingDeg ??
      (Math.abs(nextPos.lat - prevPos.lat) > 1e-5 || Math.abs(nextPos.lng - prevPos.lng) > 1e-5
        ? computeHeadingDeg(prevPos, nextPos)
        : latestTracking.headingDeg);
    const etaMinutes = computeEtaMinutes(
      resolvedStatus === 'DELIVERED' ? 0 : distKm,
      resolvedSpeed,
      resolvedStatus
    );

    // Retention & storage policy: always update latest location on DeliveryTracking,
    // and only insert a historical TrackingPoint when meaningful movement (>= 15m), status change,
    // or initial trail (< 2 points) occurs.
    const existingPoints = latestTracking.points ?? [];
    const lastRecordedPt = existingPoints[existingPoints.length - 1];
    const elapsedSinceLastPtMs = lastRecordedPt
      ? Date.now() - new Date(lastRecordedPt.recordedAt).getTime()
      : Number.POSITIVE_INFINITY;
    const statusChanged = resolvedStatus !== latestTracking.status;

    if (
      existingPoints.length < 2 ||
      statusChanged ||
      movedKm >= 0.015 ||
      elapsedSinceLastPtMs >= 10_000
    ) {
      await tx.trackingPoint.create({
        data: {
          trackingId: latestTracking.id,
          lat: nextPos.lat,
          lng: nextPos.lng,
          recordedAt: new Date(),
        },
      });
    }

    await tx.deliveryTracking.update({
      where: { id: latestTracking.id },
      data: {
        currentLat: nextPos.lat,
        currentLng: nextPos.lng,
        headingDeg: resolvedHeading,
        speedKmh: resolvedSpeed,
        distanceRemainingKm: resolvedStatus === 'DELIVERED' ? 0 : distKm,
        etaMinutes,
        status: resolvedStatus,
        isLivePingActive: resolvedStatus !== 'DELIVERED',
        lastPingAt: new Date(),
        ...(driverName ? { driverName } : {}),
        ...(driverPhone ? { driverPhone } : {}),
        ...(vehicleNumber ? { vehicleNumber } : {}),
      },
    });

    // Automatically complete READY / OUT_FOR_DELIVERY order when delivery reaches DELIVERED
    let nextOrderStatus = order.status;
    if (
      resolvedStatus === 'DELIVERED' &&
      (order.status === 'READY' || order.status === 'OUT_FOR_DELIVERY')
    ) {
      await tx.order.update({ where: { id: order.id }, data: { status: 'COMPLETED' } });
      nextOrderStatus = 'COMPLETED';
    }

    const updated = await tx.deliveryTracking.findUnique({
      where: { id: latestTracking.id },
      include: { points: { orderBy: { recordedAt: 'asc' } } },
    });

    return {
      refreshed: updated,
      effectiveOrderStatus: nextOrderStatus,
      nextStatus: resolvedStatus,
    };
  });

  trackingHub.setTelemetryMeta(order.id, {
    deliveryPartnerId: actor.id,
    ...(accuracyMeters !== undefined ? { accuracyMeters } : {}),
    ...(deliveryStage ? { deliveryStage } : {}),
    driverOnline: nextStatus !== 'DELIVERED',
    lastUpdatedEpochMs: Date.now(),
  });

  const showFullContact =
    isAdmin || isRider || CONTACT_VISIBLE.includes(effectiveOrderStatus) || effectiveOrderStatus === 'OUT_FOR_DELIVERY';
  const payload = formatTrackingPayload(
    refreshed!,
    { ...order, status: effectiveOrderStatus },
    showFullContact,
    true,
    process.env.NODE_ENV !== 'production'
  );

  trackingHub.broadcastOrderTracking(
    order.id,
    nextStatus === 'DELIVERED' ? 'tracking:completed' : 'tracking:location_updated',
    payload
  );

  return { status: 200, body: payload };
}

// Register WebSocket location update handler so drivers can stream coordinates directly over WS
trackingHub.registerLocationUpdateHandler(async ({ orderId, user, data }) => {
  const parsed = LocationUpdateSchema.safeParse(data);
  if (!parsed.success) return null;
  const result = await applyVerifiedLocationUpdate({
    orderId,
    actor: { id: user.id, role: user.role },
    input: parsed.data,
  });
  return result.body;
});

// POST /api/orders/:id/tracking/location
router.post('/:id/tracking/location', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = LocationUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }

  const result = await applyVerifiedLocationUpdate({
    orderId: req.params.id,
    actor: { id: req.user!.id, role: req.user!.role },
    input: parsed.data,
  });

  res.status(result.status).json(result.body);
});

const SimulateStepSchema = z.object({
  reset: z.boolean().optional(),
});

// POST /api/orders/:id/tracking/simulate-step
router.post('/:id/tracking/simulate-step', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  // PHASE 0 SECURITY HOTFIX: Disable simulated tracking endpoints in production
  if (process.env.NODE_ENV === 'production') {
    res.status(403).json({
      error: 'Simulated delivery tracking is disabled in production.',
      code: 'SIMULATION_DISABLED_IN_PRODUCTION',
    });
    return;
  }

  const order = await prisma.order.findUnique({
    where: { id: req.params.id },
    include: {
      buyer: { select: { id: true, name: true } },
      farmer: { select: { id: true, name: true } },
      batch: { select: { id: true, status: true, clusterLabel: true } },
      items: { include: { product: { select: { id: true, title: true, location: true } } } },
    },
  });

  if (!order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }

  const isAdmin = req.user!.role === 'ADMIN';
  const isRider = req.user!.role === 'RIDER';
  if (order.buyerId !== req.user!.id && order.farmerId !== req.user!.id && !isAdmin && !isRider) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  if (order.status === 'CANCELLED') {
    res.status(409).json({ error: 'Cannot simulate delivery tracking on a cancelled order' });
    return;
  }

  const parsed = SimulateStepSchema.safeParse(req.body ?? {});
  const shouldReset = parsed.success && parsed.data.reset === true;

  const initialTracking = await ensureTrackingRecord(order);
  if (!initialTracking) {
    res.status(500).json({ error: 'Could not initialize delivery tracking' });
    return;
  }

  const { refreshed, effectiveOrderStatus, nextStatus } = await runTrackingTx(async (tx) => {
    const tracking =
      (await tx.deliveryTracking.findUnique({
        where: { id: initialTracking.id },
        include: { points: { orderBy: { recordedAt: 'asc' } } },
      })) ?? initialTracking;

    const pickup: LatLng = { lat: tracking.pickupLat, lng: tracking.pickupLng };
    const dropoff: LatLng = { lat: tracking.dropoffLat, lng: tracking.dropoffLng };
    const waypoints = interpolateWaypoints(pickup, dropoff, 6);

    // Determine current waypoint index from recorded points or closest waypoint
    const pointCount = (tracking.points ?? []).length;
    let nextIdx = shouldReset || tracking.status === 'DELIVERED' ? 0 : Math.min(waypoints.length - 1, pointCount);

    if (!shouldReset && tracking.status !== 'DELIVERED' && nextIdx === 0) {
      nextIdx = 1;
    }

    const nextPos = waypoints[nextIdx];
    const prevPos: LatLng =
      nextIdx === 0
        ? pickup
        : { lat: tracking.currentLat, lng: tracking.currentLng };
    const lookaheadPos = waypoints[Math.min(waypoints.length - 1, nextIdx + 1)];

    const statusByIndex: TrackingStatus[] = [
      'ASSIGNED',
      'PICKED_UP',
      'IN_TRANSIT',
      'IN_TRANSIT',
      'IN_TRANSIT',
      'NEAR_DROP',
      'DELIVERED',
    ];
    const resolvedStatus = statusByIndex[Math.min(nextIdx, statusByIndex.length - 1)];
    const distKm = resolvedStatus === 'DELIVERED' ? 0 : round2(haversineKm(nextPos, dropoff));
    const speedKmh =
      resolvedStatus === 'DELIVERED'
        ? 0
        : resolvedStatus === 'ASSIGNED'
        ? 25
        : resolvedStatus === 'NEAR_DROP'
        ? 28
        : 46;
    const headingDeg =
      resolvedStatus === 'DELIVERED'
        ? computeHeadingDeg(prevPos, dropoff)
        : computeHeadingDeg(nextPos, lookaheadPos);
    const etaMinutes = computeEtaMinutes(distKm, speedKmh, resolvedStatus);

    await tx.trackingPoint.create({
      data: {
        trackingId: tracking.id,
        lat: nextPos.lat,
        lng: nextPos.lng,
        recordedAt: new Date(),
      },
    });

    await tx.deliveryTracking.update({
      where: { id: tracking.id },
      data: {
        currentLat: nextPos.lat,
        currentLng: nextPos.lng,
        headingDeg,
        speedKmh,
        distanceRemainingKm: distKm,
        etaMinutes,
        status: resolvedStatus,
        isLivePingActive: resolvedStatus !== 'DELIVERED',
        lastPingAt: new Date(),
      },
    });

    let nextOrderStatus = order.status;
    if (
      resolvedStatus === 'DELIVERED' &&
      (order.status === 'READY' || order.status === 'OUT_FOR_DELIVERY')
    ) {
      await tx.order.update({ where: { id: order.id }, data: { status: 'COMPLETED' } });
      nextOrderStatus = 'COMPLETED';
    }

    const updated = await tx.deliveryTracking.findUnique({
      where: { id: tracking.id },
      include: { points: { orderBy: { recordedAt: 'asc' } } },
    });

    // When reset is triggered, only return the origin point in the breadcrumb trail
    if (shouldReset && updated?.points && updated.points.length > 1) {
      updated.points = [updated.points[updated.points.length - 1]];
    }

    return { refreshed: updated, effectiveOrderStatus: nextOrderStatus, nextStatus: resolvedStatus };
  });

  const isOrderFarmer = req.user!.id === order.farmerId && req.user!.role === 'FARMER';
  const canUpdateLocation = isOrderFarmer || isAdmin || isRider;
  const showFullContact =
    isAdmin || isRider || CONTACT_VISIBLE.includes(effectiveOrderStatus) || effectiveOrderStatus === 'OUT_FOR_DELIVERY';
  const payload = formatTrackingPayload(
    refreshed!,
    { ...order, status: effectiveOrderStatus },
    showFullContact,
    canUpdateLocation,
    true
  );

  trackingHub.broadcastOrderTracking(
    order.id,
    nextStatus === 'DELIVERED' ? 'tracking:completed' : 'tracking:location_updated',
    payload
  );
  res.json(payload);
});

// GET /api/orders/:id/tracking/stream (Authenticated SSE stream supporting Bearer header OR ?token= query param)
router.get('/:id/tracking/stream', async (req: AuthRequest, res: Response): Promise<void> => {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  const rawToken = bearerToken || queryToken;

  if (!rawToken) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  let user: { id: string; email: string; role: string; name: string };
  try {
    user = jwt.verify(rawToken, getJwtSecret()) as {
      id: string;
      email: string;
      role: string;
      name: string;
    };
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }

  const order = await prisma.order.findUnique({ where: { id: req.params.id } });
  if (!order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }

  const isAdmin = user.role === 'ADMIN';
  const isRider = user.role === 'RIDER';
  if (order.buyerId !== user.id && order.farmerId !== user.id && !isAdmin && !isRider) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const unsubscribe = trackingHub.addSseClient(order.id, res);
  req.on('close', () => {
    unsubscribe();
  });
});

export default router;

