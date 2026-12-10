import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakePrisma } from './helpers/fakePrisma';

const h = vi.hoisted(() => ({ prisma: {} as Record<string, unknown> }));
vi.mock('../src/lib/prisma', () => ({ prisma: h.prisma }));

import { createApp } from '../src/app';
import { getJwtSecret } from '../src/config/env';

let fakePrisma = makeFakePrisma();
Object.assign(h.prisma, fakePrisma);

process.env.JWT_SECRET = 'test-jwt-secret-key-32-chars-minimum';

const app = createApp({
  ...process.env,
  JWT_SECRET: 'test-jwt-secret-key-32-chars-minimum',
  AUTH_RATE_LIMIT_MAX: '1000',
} as NodeJS.ProcessEnv);

function makeTok(id: string, email: string, role: string, name: string): string {
  return jwt.sign({ id, email, role, name }, getJwtSecret(), { expiresIn: '1h' });
}

describe('Order Delivery & Live Rider Tracking API (/api/orders/:id/tracking)', () => {
  const farmerTok = makeTok('u-farmer-1', 'ramesh@farm.in', 'FARMER', 'Ramesh Patil');
  const buyerTok = makeTok('u-buyer-1', 'metro@buyer.in', 'BUYER', 'Metro Fresh Buyers');
  const outsiderTok = makeTok('u-outsider-9', 'other@buyer.in', 'BUYER', 'Unrelated User');
  const adminTok = makeTok('u-admin-1', 'admin@kisan.in', 'ADMIN', 'Admin User');

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-jwt-secret-key-32-chars-minimum';
    fakePrisma = makeFakePrisma();
    Object.assign(h.prisma, fakePrisma);

    fakePrisma.user.create({
      data: {
        id: 'u-farmer-1',
        name: 'Ramesh Patil',
        email: 'ramesh@farm.in',
        mobile: '9876543210',
        passwordHash: 'x',
        role: 'FARMER',
        isActive: true,
      },
    });
    fakePrisma.farmerProfile.create({
      data: {
        userId: 'u-farmer-1',
        district: 'Nashik',
        state: 'Maharashtra',
        latitude: 19.9975,
        longitude: 73.7898,
      },
    });

    fakePrisma.user.create({
      data: {
        id: 'u-buyer-1',
        name: 'Metro Fresh Buyers',
        email: 'metro@buyer.in',
        mobile: '9123456780',
        passwordHash: 'x',
        role: 'BUYER',
        isActive: true,
      },
    });
    fakePrisma.buyerProfile.create({
      data: {
        userId: 'u-buyer-1',
        district: 'Pune',
        state: 'Maharashtra',
        latitude: 18.5204,
        longitude: 73.8567,
      },
    });

    fakePrisma.user.create({
      data: {
        id: 'u-outsider-9',
        name: 'Unrelated User',
        email: 'other@buyer.in',
        passwordHash: 'x',
        role: 'BUYER',
        isActive: true,
      },
    });

    fakePrisma.user.create({
      data: {
        id: 'u-admin-1',
        name: 'Admin User',
        email: 'admin@kisan.in',
        passwordHash: 'x',
        role: 'ADMIN',
        isActive: true,
      },
    });
  });

  it('rejects unauthenticated or unrelated users with 401/403', async () => {
    await fakePrisma.order.create({
      data: {
        id: 'ord-100',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'ACCEPTED',
        totalAmount: 1500,
      },
    });

    const unauth = await request(app).get('/api/orders/ord-100/tracking');
    expect(unauth.status).toBe(401);

    const forbiddenGet = await request(app)
      .get('/api/orders/ord-100/tracking')
      .set('Authorization', `Bearer ${outsiderTok}`);
    expect(forbiddenGet.status).toBe(403);

    const forbiddenPost = await request(app)
      .post('/api/orders/ord-100/tracking/location')
      .set('Authorization', `Bearer ${outsiderTok}`)
      .send({ lat: 19.2, lng: 73.8 });
    expect(forbiddenPost.status).toBe(403);

    const forbiddenBuyerPost = await request(app)
      .post('/api/orders/ord-100/tracking/location')
      .set('Authorization', `Bearer ${buyerTok}`)
      .send({ lat: 19.2, lng: 73.8 });
    expect(forbiddenBuyerPost.status).toBe(403);
  });

  it('returns null tracking while PENDING and masks driverPhone until ACCEPTED', async () => {
    await fakePrisma.order.create({
      data: {
        id: 'ord-pending',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'PENDING',
        totalAmount: 1200,
      },
    });

    const pendingRes = await request(app)
      .get('/api/orders/ord-pending/tracking')
      .set('Authorization', `Bearer ${buyerTok}`);
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body.initialized).toBe(false);
    expect(pendingRes.body.contactVisible).toBe(false);
    expect(pendingRes.body.tracking.driverPhone).toContain('••••');

    // Once order becomes ACCEPTED, GET /tracking auto-initializes pickup/dropoff & reveals driverPhone
    await fakePrisma.order.update({
      where: { id: 'ord-pending' },
      data: { status: 'ACCEPTED' },
    });

    const acceptedRes = await request(app)
      .get('/api/orders/ord-pending/tracking')
      .set('Authorization', `Bearer ${buyerTok}`);
    expect(acceptedRes.status).toBe(200);
    expect(acceptedRes.body.contactVisible).toBe(true);
    expect(acceptedRes.body.tracking).toBeTruthy();
    expect(acceptedRes.body.tracking.pickupLabel).toContain('Nashik');
    expect(acceptedRes.body.tracking.dropoffLabel).toContain('Pune');
    expect(acceptedRes.body.tracking.driverPhone).toBe('9876543210');
    expect(acceptedRes.body.tracking.distanceRemainingKm).toBeGreaterThan(100);
    expect(acceptedRes.body.tracking.points).toHaveLength(1);
  });

  it('validates coordinates with Zod and updates location + breadcrumb points via POST /location', async () => {
    await fakePrisma.order.create({
      data: {
        id: 'ord-live',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'READY',
        totalAmount: 2400,
      },
    });

    // Invalid latitude (> 90)
    const badCoords = await request(app)
      .post('/api/orders/ord-live/tracking/location')
      .set('Authorization', `Bearer ${farmerTok}`)
      .send({ lat: 125.5, lng: 73.8 });
    expect(badCoords.status).toBe(400);

    // Valid live ping midway between Nashik and Pune
    const pingRes = await request(app)
      .post('/api/orders/ord-live/tracking/location')
      .set('Authorization', `Bearer ${farmerTok}`)
      .send({
        lat: 19.25,
        lng: 73.82,
        headingDeg: 175,
        speedKmh: 48,
        status: 'IN_TRANSIT',
        driverName: 'Suresh Jadhav',
        vehicleNumber: 'MH-15-KC-4021',
      });
    expect(pingRes.status).toBe(200);
    expect(pingRes.body.tracking.currentLat).toBeCloseTo(19.25, 4);
    expect(pingRes.body.tracking.currentLng).toBeCloseTo(73.82, 4);
    expect(pingRes.body.tracking.status).toBe('IN_TRANSIT');
    expect(pingRes.body.tracking.driverName).toBe('Suresh Jadhav');
    expect(pingRes.body.tracking.vehicleNumber).toBe('MH-15-KC-4021');
    expect(pingRes.body.tracking.points.length).toBeGreaterThanOrEqual(2);

    // Marking DELIVERED transitions a READY order to COMPLETED
    const deliveredRes = await request(app)
      .post('/api/orders/ord-live/tracking/location')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({
        lat: 18.5204,
        lng: 73.8567,
        status: 'DELIVERED',
      });
    expect(deliveredRes.status).toBe(200);
    expect(deliveredRes.body.tracking.status).toBe('DELIVERED');
    expect(deliveredRes.body.tracking.etaMinutes).toBe(0);
    expect(deliveredRes.body.orderStatus).toBe('COMPLETED');
  });

  it('smoothly advances rider along waypoints via POST /simulate-step until DELIVERED', async () => {
    await fakePrisma.order.create({
      data: {
        id: 'ord-sim',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'READY',
        totalAmount: 1800,
      },
    });

    const step1 = await request(app)
      .post('/api/orders/ord-sim/tracking/simulate-step')
      .set('Authorization', `Bearer ${buyerTok}`);
    expect(step1.status).toBe(200);
    expect(step1.body.tracking).toBeTruthy();
    const dist1 = step1.body.tracking.distanceRemainingKm as number;

    const step2 = await request(app)
      .post('/api/orders/ord-sim/tracking/simulate-step')
      .set('Authorization', `Bearer ${buyerTok}`);
    expect(step2.status).toBe(200);
    const dist2 = step2.body.tracking.distanceRemainingKm as number;
    expect(dist2).toBeLessThan(dist1);

    // Advance remaining steps to completion
    let lastRes = step2;
    for (let i = 0; i < 6; i++) {
      lastRes = await request(app)
        .post('/api/orders/ord-sim/tracking/simulate-step')
        .set('Authorization', `Bearer ${buyerTok}`);
    }
    expect(lastRes.status).toBe(200);
    expect(lastRes.body.tracking.status).toBe('DELIVERED');
    expect(lastRes.body.tracking.distanceRemainingKm).toBe(0);
    expect(lastRes.body.orderStatus).toBe('COMPLETED');
  });

  it('maintains ACID concurrency under simultaneous tracking initializations and load-balances across fleet drivers while coalescing pooled batches', async () => {
    await fakePrisma.order.create({
      data: {
        id: 'ord-fleet-1',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'ACCEPTED',
        fulfilment: 'SINGLE',
        totalAmount: 1500,
      },
    });
    await fakePrisma.order.create({
      data: {
        id: 'ord-fleet-2',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'ACCEPTED',
        fulfilment: 'SINGLE',
        totalAmount: 1900,
      },
    });
    await fakePrisma.order.create({
      data: {
        id: 'ord-batch-a',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        batchId: 'batch-shared-99',
        status: 'PROCESSING',
        fulfilment: 'BATCH',
        totalAmount: 2100,
      },
    });
    await fakePrisma.order.create({
      data: {
        id: 'ord-batch-b',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        batchId: 'batch-shared-99',
        status: 'PROCESSING',
        fulfilment: 'BATCH',
        totalAmount: 2400,
      },
    });

    // Fire 3 concurrent GET /tracking calls for ord-fleet-1 to verify ACID P2002 / transaction safety
    const [concurrent1, concurrent2, concurrent3] = await Promise.all([
      request(app).get('/api/orders/ord-fleet-1/tracking').set('Authorization', `Bearer ${buyerTok}`),
      request(app).get('/api/orders/ord-fleet-1/tracking').set('Authorization', `Bearer ${farmerTok}`),
      request(app).get('/api/orders/ord-fleet-1/tracking').set('Authorization', `Bearer ${adminTok}`),
    ]);
    expect(concurrent1.status).toBe(200);
    expect(concurrent2.status).toBe(200);
    expect(concurrent3.status).toBe(200);
    expect(concurrent1.body.tracking.id).toBe(concurrent2.body.tracking.id);

    // Second active single order in the same corridor deviates to the next available nearby driver
    const secondOrderRes = await request(app)
      .get('/api/orders/ord-fleet-2/tracking')
      .set('Authorization', `Bearer ${buyerTok}`);
    expect(secondOrderRes.status).toBe(200);
    expect(secondOrderRes.body.tracking.driverPhone).not.toBe(concurrent1.body.tracking.driverPhone);
    expect(secondOrderRes.body.tracking.vehicleNumber).not.toBe(concurrent1.body.tracking.vehicleNumber);

    // Two orders sharing the same pooled batchId coalesce onto the exact same cluster truck & driver
    const batchARes = await request(app)
      .get('/api/orders/ord-batch-a/tracking')
      .set('Authorization', `Bearer ${buyerTok}`);
    const batchBRes = await request(app)
      .get('/api/orders/ord-batch-b/tracking')
      .set('Authorization', `Bearer ${buyerTok}`);
    expect(batchARes.status).toBe(200);
    expect(batchBRes.status).toBe(200);
    expect(batchARes.body.tracking.driverPhone).toBe(batchBRes.body.tracking.driverPhone);
    expect(batchARes.body.tracking.vehicleNumber).toBe(batchBRes.body.tracking.vehicleNumber);
  });

  it('completes end-to-end 9-stage live GPS delivery partner tracking lifecycle from dispatch to OTP handoff and stops tracking automatically', async () => {
    await fakePrisma.order.create({
      data: {
        id: 'ord-e2e-9stage',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'READY',
        fulfilment: 'SINGLE',
        totalAmount: 1850,
      },
    });

    // 1. Customer opens live tracking when order is READY (stage 3: READY_FOR_PICKUP / partner assigned)
    const initialRes = await request(app)
      .get('/api/orders/ord-e2e-9stage/tracking')
      .set('Authorization', `Bearer ${buyerTok}`);
    expect(initialRes.status).toBe(200);
    expect(initialRes.body.deliveryStages).toHaveLength(9);
    expect(initialRes.body.tracking.deliveryPartnerId).toBeTruthy();

    // 2. Delivery partner accepts & starts dispatch -> generates 6-digit handoff OTP and activates live GPS tracking
    const acceptRes = await request(app)
      .post('/api/rider/deliveries/ord-e2e-9stage/accept')
      .set('Authorization', `Bearer ${farmerTok}`)
      .send({});
    expect(acceptRes.status).toBe(200);
    const otpCode = acceptRes.body.deliveryOtp?.devPreviewCode as string;
    expect(otpCode).toMatch(/^\d{6}$/);

    // 3. Delivery partner streams continuous GPS updates along the road with accuracy & stage progression
    const ping1 = await request(app)
      .post('/api/rider/deliveries/ord-e2e-9stage/ping')
      .set('Authorization', `Bearer ${farmerTok}`)
      .send({
        lat: 19.65,
        lng: 73.81,
        accuracyMeters: 11,
        speedKmh: 45,
        headingDeg: 172,
        deliveryStage: 'TRAVELLING_TO_CUSTOMER',
      });
    expect(ping1.status).toBe(200);

    // 4. Customer receives updated coordinates, accuracy, 9-stage timeline, and decreasing distance/ETA
    const customerPoll1 = await request(app)
      .get('/api/orders/ord-e2e-9stage/tracking')
      .set('Authorization', `Bearer ${buyerTok}`);
    expect(customerPoll1.status).toBe(200);
    expect(customerPoll1.body.tracking.currentLat).toBeCloseTo(19.65, 4);
    expect(customerPoll1.body.tracking.accuracyMeters).toBe(11);
    expect(customerPoll1.body.tracking.deliveryStage).toBe('TRAVELLING_TO_CUSTOMER');
    expect(customerPoll1.body.tracking.isStale).toBe(false);

    // 5. Delivery partner approaches customer doorstep (< 8km -> ARRIVING / NEAR_DROP)
    const pingNear = await request(app)
      .post('/api/orders/ord-e2e-9stage/tracking/location')
      .set('Authorization', `Bearer ${farmerTok}`)
      .send({
        lat: 18.55,
        lng: 73.85,
        accuracyMeters: 8,
        speedKmh: 24,
        deliveryStage: 'ARRIVING',
      });
    expect(pingNear.status).toBe(200);
    expect(pingNear.body.tracking.status).toBe('NEAR_DROP');
    expect(pingNear.body.tracking.deliveryStage).toBe('ARRIVING');
    const pointsBeforeDuplicate = pingNear.body.tracking.points.length as number;

    // 6. Sub-15m duplicate GPS jitter updates currentLat/currentLng immediately without bloating historical points
    const jitterPing = await request(app)
      .post('/api/orders/ord-e2e-9stage/tracking/location')
      .set('Authorization', `Bearer ${farmerTok}`)
      .send({
        lat: 18.55002,
        lng: 73.85002,
        accuracyMeters: 7,
        speedKmh: 22,
      });
    expect(jitterPing.status).toBe(200);
    expect(jitterPing.body.tracking.points.length).toBe(pointsBeforeDuplicate);

    // 7. Delivery partner verifies customer 6-digit OTP at doorstep -> order completes & live tracking stops
    const verifyRes = await request(app)
      .post('/api/orders/ord-e2e-9stage/delivery/otp/verify')
      .set('Authorization', `Bearer ${farmerTok}`)
      .send({ code: otpCode });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.order.status).toBe('COMPLETED');
    expect(verifyRes.body.otpVerified).toBe(true);

    // 8. Further GPS pings after delivery completion are rejected with 409 LIVE_PING_STOPPED
    const postCompletionPing = await request(app)
      .post('/api/rider/deliveries/ord-e2e-9stage/ping')
      .set('Authorization', `Bearer ${farmerTok}`)
      .send({ lat: 18.5204, lng: 73.8567 });
    expect(postCompletionPing.status).toBe(409);
    expect(postCompletionPing.body.code).toBe('LIVE_PING_STOPPED');
  });
});

