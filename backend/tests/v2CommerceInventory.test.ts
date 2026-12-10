import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { makeFakePrisma } from './helpers/fakePrisma';

const h = vi.hoisted(() => ({ prisma: {} as Record<string, unknown> }));
vi.mock('../src/lib/prisma', () => ({ prisma: h.prisma }));

import { createApp } from '../src/app';
import { resolveJwtSecret, getPaymentGatewayConfig } from '../src/config/env';
import { verifyDataParity } from '../src/scripts/verifyDataParity';
import { setOutboxHttpTransport, processPendingOutboxJobs } from '../src/services/outboxService';
import { buildMultiFarmerFinancialBreakdown } from '../src/services/feeAllocationService';
import { expireDueInventoryReservations } from '../src/jobs/reservationExpiryJob';

const fake = makeFakePrisma();
Object.assign(h.prisma, fake);
const db = fake.__db as Record<string, Array<Record<string, any>>>;

const app = createApp({ ...process.env, AUTH_RATE_LIMIT_MAX: '1000' } as NodeJS.ProcessEnv);

function makeToken(userId: string, role: string, email = `${userId}@test.local`) {
  return jwt.sign({ id: userId, role, email }, resolveJwtSecret(), { expiresIn: '1h' });
}

describe('Revision 2.1 Commerce, Canonical Inventory, Capacity, Payments, Outbox & OTP Suite', () => {
  let buyerToken: string;
  let buyer2Token: string;
  let farmer1Token: string;
  let _farmer2Token: string;
  let riderToken: string;

  let buyerId: string;
  let buyer2Id: string;
  let farmer1Id: string;
  let farmer2Id: string;
  let riderId: string;

  let productGramId: string;
  let productPieceId: string;
  let productMlId: string;
  let addressId: string;
  let serviceZoneId: string;

  beforeEach(async () => {
    for (const k of Object.keys(db)) {
      if (Array.isArray(db[k])) db[k].length = 0;
    }
    setOutboxHttpTransport(null);

    const passwordHash = await bcrypt.hash('Password123', 4);
    const farmer1 = await fake.user.create({
      data: {
        name: 'Kaveri Farms',
        email: 'kaveri@test.local',
        passwordHash,
        role: 'FARMER',
        phone: '+919845011111',
        isActive: true,
      },
    });
    const farmer2 = await fake.user.create({
      data: {
        name: 'Nandi Dairy & Orchards',
        email: 'nandi@test.local',
        passwordHash,
        role: 'FARMER',
        phone: '+919845022222',
        isActive: true,
      },
    });
    const buyer = await fake.user.create({
      data: {
        name: 'Asha Rao',
        email: 'asha@test.local',
        passwordHash,
        role: 'BUYER',
        phone: '+919880011111',
        isActive: true,
      },
    });
    const buyer2 = await fake.user.create({
      data: {
        name: 'Rohan Kulkarni',
        email: 'rohan@test.local',
        passwordHash,
        role: 'BUYER',
        phone: '+919880022222',
        isActive: true,
      },
    });
    const rider = await fake.user.create({
      data: {
        name: 'Ramesh Delivery',
        email: 'rider@test.local',
        passwordHash,
        role: 'RIDER',
        phone: '+919880033333',
        isActive: true,
      },
    });

    farmer1Id = farmer1.id as string;
    farmer2Id = farmer2.id as string;
    buyerId = buyer.id as string;
    buyer2Id = buyer2.id as string;
    riderId = rider.id as string;

    const fp1 = await fake.farmerProfile.create({
      data: {
        userId: farmer1Id,
        farmName: 'Kaveri Organic Farm',
        state: 'Karnataka',
        district: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
        serviceRadiusKm: 35,
        maxDailyOrders: 20,
        maxDailyWeightGrams: 50000,
        minOrderPaise: 5000,
        leadTimeHours: 2,
        operatingDaysJson: '["MON","TUE","WED","THU","FRI","SAT","SUN"]',
        slotsJson: '["07:00-10:00","16:00-19:00"]',
        isAcceptingOrders: true,
        verificationStatus: 'VERIFIED',
      },
    });
    const fp2 = await fake.farmerProfile.create({
      data: {
        userId: farmer2Id,
        farmName: 'Nandi Dairy & Orchards',
        state: 'Karnataka',
        district: 'Bengaluru',
        latitude: 12.975,
        longitude: 77.598,
        serviceRadiusKm: 35,
        maxDailyOrders: 20,
        maxDailyWeightGrams: 50000,
        minOrderPaise: 5000,
        leadTimeHours: 2,
        operatingDaysJson: '["MON","TUE","WED","THU","FRI","SAT","SUN"]',
        slotsJson: '["07:00-10:00","16:00-19:00"]',
        isAcceptingOrders: true,
        verificationStatus: 'VERIFIED',
      },
    });

    const sz = await fake.serviceZone.create({
      data: {
        name: 'Bengaluru Metro Core',
        city: 'Bengaluru',
        district: 'Bengaluru',
        state: 'Karnataka',
        centerLat: 12.9716,
        centerLng: 77.5946,
        defaultRadiusKm: 45,
        verifiedPincodesJson: '["560001","560002","560034","560038"]',
        isActive: true,
      },
    });
    serviceZoneId = sz.id as string;

    await fake.farmerServiceZone.create({
      data: {
        farmerProfileId: fp1.id,
        serviceZoneId,
        maxRadiusKm: 35,
        deliveryFeePaise: 2500,
        minOrderPaise: 5000,
        isActive: true,
      },
    });
    await fake.farmerServiceZone.create({
      data: {
        farmerProfileId: fp2.id,
        serviceZoneId,
        maxRadiusKm: 35,
        deliveryFeePaise: 2500,
        minOrderPaise: 5000,
        isActive: true,
      },
    });

    const commVeg = await fake.commodity.create({
      data: {
        name: 'Tomato',
        normalizedName: 'tomato',
        category: 'VEGETABLE',
        unit: 'KG',
      },
    });
    const commFruit = await fake.commodity.create({
      data: {
        name: 'Coconut',
        normalizedName: 'coconut',
        category: 'FRUIT',
        unit: 'PIECE',
      },
    });
    const commDairy = await fake.commodity.create({
      data: {
        name: 'Ghee',
        normalizedName: 'ghee',
        category: 'DAIRY',
        unit: 'L',
      },
    });

    // Product 1: Weight-based GRAM (1 kg pack = 1000g, 20 kg on hand = 20,000g)
    const pGram = await fake.product.create({
      data: {
        farmerId: farmer1Id,
        commodityId: commVeg.id,
        title: 'Heirloom Tomatoes',
        price: 60,
        pricePaise: 6000,
        quantity: 20,
        quantityKg: 20,
        unit: 'kg',
        baseUnitType: 'GRAM',
        saleUnitLabel: '1 kg',
        saleUnitSizeBase: 1000,
        minOrderSteps: 1,
        maxOrderSteps: 15,
        onHandBaseUnits: 20000,
        reservedBaseUnits: 0,
        lowStockThresholdBaseUnits: 5000,
        transportWeightGramsPerSaleUnit: 1000,
        gstRateBps: 0,
        isPerishable: true,
        hasTransactions: false,
        location: 'Bengaluru, Karnataka',
        isActive: true,
        isDemo: false,
      },
    });
    productGramId = pGram.id as string;

    // Product 2: Count-based PIECE (Tender Coconut, 1 piece = 1 base unit, transportWeight = 1200g)
    const pPiece = await fake.product.create({
      data: {
        farmerId: farmer1Id,
        commodityId: commFruit.id,
        title: 'Maddur Tender Coconut',
        price: 45,
        pricePaise: 4500,
        quantity: 30,
        quantityKg: null,
        unit: 'piece',
        baseUnitType: 'PIECE',
        saleUnitLabel: '1 pc',
        saleUnitSizeBase: 1,
        minOrderSteps: 1,
        maxOrderSteps: 20,
        onHandBaseUnits: 30,
        reservedBaseUnits: 0,
        lowStockThresholdBaseUnits: 5,
        transportWeightGramsPerSaleUnit: 1200,
        gstRateBps: 0,
        isPerishable: true,
        hasTransactions: false,
        location: 'Bengaluru, Karnataka',
        isActive: true,
        isDemo: false,
      },
    });
    productPieceId = pPiece.id as string;

    // Product 3: Volume-based MILLILITER (500 ml A2 Ghee jar = 500 mL base units, transportWeight = 750g)
    const pMl = await fake.product.create({
      data: {
        farmerId: farmer2Id,
        commodityId: commDairy.id,
        title: 'Hallikar A2 Cultured Ghee (500 ml)',
        price: 450,
        pricePaise: 45000,
        quantity: 10,
        quantityKg: null,
        unit: '500 ml',
        baseUnitType: 'MILLILITER',
        saleUnitLabel: '500 ml',
        saleUnitSizeBase: 500,
        minOrderSteps: 1,
        maxOrderSteps: 10,
        onHandBaseUnits: 5000,
        reservedBaseUnits: 0,
        lowStockThresholdBaseUnits: 1500,
        transportWeightGramsPerSaleUnit: 750,
        gstRateBps: 500, // 5% GST
        isPerishable: false,
        hasTransactions: false,
        location: 'Bengaluru, Karnataka',
        isActive: true,
        isDemo: false,
      },
    });
    productMlId = pMl.id as string;

    const addr = await fake.address.create({
      data: {
        userId: buyerId,
        label: 'Home',
        recipientName: 'Asha Rao',
        phone: '+919880011111',
        line1: '14 MG Road, Indiranagar',
        city: 'Bengaluru',
        district: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560038',
        latitude: 12.9725,
        longitude: 77.5955,
        isDefault: true,
        isDeleted: false,
      },
    });
    addressId = addr.id as string;

    await fake.address.create({
      data: {
        userId: buyer2Id,
        label: 'Home',
        recipientName: 'Rohan Kulkarni',
        phone: '+919880022222',
        line1: '22 Brigade Road',
        city: 'Bengaluru',
        district: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560001',
        latitude: 12.972,
        longitude: 77.595,
        isDefault: true,
        isDeleted: false,
      },
    });

    farmer1Token = makeToken(farmer1Id, 'FARMER');
    _farmer2Token = makeToken(farmer2Id, 'FARMER');
    buyerToken = makeToken(buyerId, 'BUYER');
    buyer2Token = makeToken(buyer2Id, 'BUYER');
    riderToken = makeToken(riderId, 'RIDER');
  });

  it('1. Security hotfix: rejects forged kc_google_chooser:* tokens with 401 INVALID_GOOGLE_TOKEN', async () => {
    const res = await request(app)
      .post('/api/auth/google')
      .send({ idToken: 'kc_google_chooser:admin@test.local:Admin Ops' });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_GOOGLE_TOKEN');
  });

  it('2. Canonical base units (GRAM, PIECE, MILLILITER), sellable stock sync, reserved floor & unit immutability', async () => {
    const checkoutRes = await request(app)
      .post('/api/checkout/order-group')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('Idempotency-Key', 'idem-canonical-units-1')
      .send({
        addressId,
        items: [
          { productId: productGramId, saleUnits: 3 },
          { productId: productPieceId, saleUnits: 2 },
          { productId: productMlId, saleUnits: 2 },
        ],
      });

    expect(checkoutRes.status).toBe(201);

    const pGramAfter = db.product.find((p) => p.id === productGramId)!;
    expect(pGramAfter.onHandBaseUnits).toBe(20000);
    expect(pGramAfter.reservedBaseUnits).toBe(3000);
    expect(pGramAfter.quantity).toBe(17);
    expect(pGramAfter.quantityKg).toBe(17);

    const pPieceAfter = db.product.find((p) => p.id === productPieceId)!;
    expect(pPieceAfter.onHandBaseUnits).toBe(30);
    expect(pPieceAfter.reservedBaseUnits).toBe(2);
    expect(pPieceAfter.quantity).toBe(28);
    expect(pPieceAfter.quantityKg).toBeNull();

    const pMlAfter = db.product.find((p) => p.id === productMlId)!;
    expect(pMlAfter.onHandBaseUnits).toBe(5000);
    expect(pMlAfter.reservedBaseUnits).toBe(1000);
    expect(pMlAfter.quantity).toBe(8);

    // Farmer cannot reduce onHandBaseUnits below reservedBaseUnits (3000g = 3 kg)
    const reduceBelowReserved = await request(app)
      .patch(`/api/marketplace/products/${productGramId}`)
      .set('Authorization', `Bearer ${farmer1Token}`)
      .send({ quantity: 2 });
    expect(reduceBelowReserved.status).toBe(409);
    expect(reduceBelowReserved.body.code).toBe('CANNOT_REDUCE_BELOW_RESERVED');

    // Farmer cannot change fundamental baseUnit or saleUnitSizeBase after transactions exist
    const changeUnitRes = await request(app)
      .patch(`/api/marketplace/products/${productGramId}`)
      .set('Authorization', `Bearer ${farmer1Token}`)
      .send({ unit: 'piece', baseUnit: 'PIECE' });
    expect(changeUnitRes.status).toBe(409);
    expect(changeUnitRes.body.code).toBe('UNIT_CHANGE_FORBIDDEN_AFTER_TRANSACTIONS');

    const parityReport = await verifyDataParity();
    expect(parityReport.passed).toBe(true);
    expect(parityReport.violations).toHaveLength(0);
  });

  it('3. Atomic FarmerDailyCapacity reservation rejects orders exceeding maxDailyOrders or maxDailyWeightGrams', async () => {
    const fp1 = db.farmerProfile.find((f) => f.userId === farmer1Id)!;
    fp1.maxDailyOrders = 1;
    fp1.maxDailyWeightGrams = 4000;

    const res1 = await request(app)
      .post('/api/checkout/order-group')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        addressId,
        serviceDate: '2026-12-12',
        items: [{ productId: productGramId, saleUnits: 3 }],
      });
    expect(res1.status).toBe(201);

    const capRow = db.farmerDailyCapacity.find(
      (c) => c.farmerId === farmer1Id && c.serviceDate === '2026-12-12'
    )!;
    expect(capRow.reservedOrders).toBe(1);
    expect(capRow.reservedWeightGrams).toBe(3000);

    const buyer2Addr = db.address.find((a) => a.userId === buyer2Id)!;
    const res2 = await request(app)
      .post('/api/checkout/order-group')
      .set('Authorization', `Bearer ${buyer2Token}`)
      .send({
        addressId: buyer2Addr.id,
        serviceDate: '2026-12-12',
        items: [{ productId: productGramId, saleUnits: 2 }],
      });
    expect(res2.status).toBe(409);
    expect(res2.body.code).toBe('FARMER_DAILY_CAPACITY_EXCEEDED');
  });

  it('4. Safe Routes API degraded mode: returns 503 ROUTE_VERIFICATION_TEMPORARILY_UNAVAILABLE instead of 1.35 Haversine when outside conservative radius/pincode', async () => {
    const edgeAddr = await request(app)
      .post('/api/addresses')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        label: 'FARMHOUSE',
        recipientName: 'Asha Rao',
        recipientPhone: '+919880011111',
        line1: 'Hoskote Outskirts Road',
        city: 'Bengaluru Rural',
        state: 'Karnataka',
        postalCode: '562114',
        latitude: 13.195,
        longitude: 77.65,
      });
    expect(edgeAddr.status).toBe(201);

    const quoteRes = await request(app)
      .post('/api/checkout/quote')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        addressId: edgeAddr.body.address.id,
        items: [{ productId: productGramId, saleUnits: 2 }],
      });

    expect(quoteRes.status).toBe(503);
    expect(quoteRes.body.code).toBe('ROUTE_VERIFICATION_TEMPORARILY_UNAVAILABLE');
  });

  it('5. Multi-farmer Largest-Remainder fee/discount/GST allocation & partial line-item cancellation refund reconciliation', async () => {
    const allocation = buildMultiFarmerFinancialBreakdown({
      items: [
        {
          productId: productGramId,
          farmerId: farmer1Id,
          title: 'Heirloom Tomatoes',
          unit: 'kg',
          saleUnits: 3,
          baseUnitsOrdered: 3000,
          transportWeightGrams: 3000,
          unitPricePaise: 6000,
          gstRateBps: 0,
        },
        {
          productId: productPieceId,
          farmerId: farmer1Id,
          title: 'Maddur Tender Coconut',
          unit: 'piece',
          saleUnits: 2,
          baseUnitsOrdered: 2,
          transportWeightGrams: 2400,
          unitPricePaise: 4500,
          gstRateBps: 0,
        },
        {
          productId: productMlId,
          farmerId: farmer2Id,
          title: 'Hallikar A2 Cultured Ghee (500 ml)',
          unit: '500 ml',
          saleUnits: 1,
          baseUnitsOrdered: 500,
          transportWeightGrams: 750,
          unitPricePaise: 45000,
          gstRateBps: 500,
        },
      ],
      sellerDeliveries: [
        { farmerId: farmer1Id, deliveryFeePaise: 2500 },
        { farmerId: farmer2Id, deliveryFeePaise: 2500 },
      ],
      groupHandlingFeePaise: 1000,
      groupPlatformFeePaise: 500,
      groupDiscountPaise: 3333,
    });

    const sumSellerTotals = allocation.sellerOrders.reduce((acc, s) => acc + s.totalPaise, 0);
    expect(sumSellerTotals).toBe(allocation.totalPaise);

    const createRes = await request(app)
      .post('/api/checkout/order-group')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        addressId,
        couponCode: 'KISAN10',
        items: [
          { productId: productGramId, saleUnits: 4 },
          { productId: productMlId, saleUnits: 2 },
        ],
      });
    expect(createRes.status).toBe(201);
    const paymentId = createRes.body.payment.id;
    const gatewayOrderId = createRes.body.payment.gatewayOrderId;
    const childOrders = createRes.body.orders as Array<{ id: string; farmerId: string; items: Array<{ id: string }> }>;
    expect(childOrders).toHaveLength(2);

    const gatewayPaymentId = 'pay_grouped_v21_01';
    const sig = crypto
      .createHmac('sha256', getPaymentGatewayConfig().secret)
      .update(`${gatewayOrderId}|${gatewayPaymentId}`)
      .digest('hex');

    const verifyRes = await request(app)
      .post('/api/payments/verify')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        paymentId,
        gatewayOrderId,
        gatewayPaymentId,
        gatewaySignature: sig,
      });
    expect(verifyRes.status).toBe(200);

    const pGramCommitted = db.product.find((p) => p.id === productGramId)!;
    expect(pGramCommitted.onHandBaseUnits).toBe(16000);
    expect(pGramCommitted.reservedBaseUnits).toBe(0);

    const farmer1Order = childOrders.find((o) => o.farmerId === farmer1Id)!;
    const tomatoItemId = farmer1Order.items[0].id;

    const partialCancelRes = await request(app)
      .post(`/api/orders/${farmer1Order.id}/items/${tomatoItemId}/cancel`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ cancelSaleUnits: 1, reason: 'Need only 3 kg' });

    expect(partialCancelRes.status).toBe(200);
    expect(partialCancelRes.body.refund.amountPaise).toBeGreaterThan(0);
    expect(db.product.find((p) => p.id === productGramId)!.onHandBaseUnits).toBe(17000);

    const fullSellerCancelRes = await request(app)
      .post(`/api/orders/${farmer1Order.id}/items/${tomatoItemId}/cancel`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ cancelSaleUnits: 3, reason: 'Cancel rest of seller 1 order' });

    expect(fullSellerCancelRes.status).toBe(200);
    expect(fullSellerCancelRes.body.order.status).toBe('CANCELLED');

    const farmer1Alloc = db.orderPaymentAllocation.find((a) => a.orderId === farmer1Order.id)!;
    expect(farmer1Alloc.refundedPaise).toBe(farmer1Alloc.allocatedPaise);
    expect(farmer1Alloc.status).toBe('REFUNDED');

    const parity = await verifyDataParity();
    expect(parity.passed).toBe(true);
  });

  it('6. PaymentAttempt retry isolation, x-razorpay-event-id deduplication & monotonic webhook state lattice', async () => {
    const createRes = await request(app)
      .post('/api/checkout/order-group')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        addressId,
        items: [{ productId: productGramId, saleUnits: 2 }],
      });
    expect(createRes.status).toBe(201);
    const paymentId = createRes.body.payment.id as string;
    const attempt1GatewayOrderId = createRes.body.paymentAttempt.gatewayOrderId as string;

    const retryRes = await request(app)
      .post(`/api/payments/${paymentId}/retry`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ method: 'UPI' });
    expect(retryRes.status).toBe(201);
    const attempt2GatewayOrderId = retryRes.body.attempt.gatewayOrderId as string;
    expect(attempt2GatewayOrderId).not.toBe(attempt1GatewayOrderId);

    const secret = getPaymentGatewayConfig().webhookSecret;

    const capturedBody = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_attempt2_captured',
            order_id: attempt2GatewayOrderId,
            amount: createRes.body.payment.amountPaise,
            method: 'upi',
          },
        },
      },
    });
    const capturedSig = crypto.createHmac('sha256', secret).update(capturedBody).digest('hex');

    const whCaptured = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', capturedSig)
      .set('x-razorpay-event-id', 'evt_rzp_captured_001')
      .send(capturedBody);
    expect(whCaptured.status).toBe(200);
    expect(whCaptured.body.paymentStatus).toBe('CAPTURED');

    const whDup = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', capturedSig)
      .set('x-razorpay-event-id', 'evt_rzp_captured_001')
      .send(capturedBody);
    expect(whDup.status).toBe(200);
    expect(whDup.body.idempotent).toBe(true);

    const authBody = JSON.stringify({
      event: 'payment.authorized',
      payload: {
        payment: {
          entity: {
            id: 'pay_attempt2_captured',
            order_id: attempt2GatewayOrderId,
            amount: createRes.body.payment.amountPaise,
          },
        },
      },
    });
    const authSig = crypto.createHmac('sha256', secret).update(authBody).digest('hex');
    const whAuth = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', authSig)
      .set('x-razorpay-event-id', 'evt_rzp_authorized_delayed_002')
      .send(authBody);
    expect(whAuth.status).toBe(200);
    expect(db.payment.find((p) => p.id === paymentId)!.status).toBe('CAPTURED');

    const failAttempt1Body = JSON.stringify({
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_attempt1_failed',
            order_id: attempt1GatewayOrderId,
            error_description: 'UPI collect expired on attempt 1',
          },
        },
      },
    });
    const failSig = crypto.createHmac('sha256', secret).update(failAttempt1Body).digest('hex');
    const whFail1 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', failSig)
      .set('x-razorpay-event-id', 'evt_rzp_fail_attempt1_003')
      .send(failAttempt1Body);
    expect(whFail1.status).toBe(200);
    expect(db.payment.find((p) => p.id === paymentId)!.status).toBe('CAPTURED');
    expect(
      db.paymentAttempt.find((a) => a.gatewayOrderId === attempt1GatewayOrderId)!.status
    ).toBe('FAILED');
  });

  it('7. OutboxJob atomic claiming with fenceToken & X-Refund-Idempotency exact persisted payload', async () => {
    const capturedHeaders: Record<string, string>[] = [];
    const capturedPayloads: string[] = [];

    const createRes = await request(app)
      .post('/api/checkout/order-group')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        addressId,
        items: [{ productId: productGramId, saleUnits: 2 }],
      });
    const paymentId = createRes.body.payment.id as string;
    const gatewayOrderId = createRes.body.payment.gatewayOrderId as string;
    const orderId = createRes.body.order.id as string;
    const orderItemId = createRes.body.order.items[0].id as string;

    const gatewayPaymentId = 'pay_outbox_rfnd_01';
    const sig = crypto
      .createHmac('sha256', getPaymentGatewayConfig().secret)
      .update(`${gatewayOrderId}|${gatewayPaymentId}`)
      .digest('hex');
    await request(app)
      .post('/api/payments/verify')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentId, gatewayOrderId, gatewayPaymentId, gatewaySignature: sig });

    const cancelRes = await request(app)
      .post(`/api/orders/${orderId}/items/${orderItemId}/cancel`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ cancelSaleUnits: 1 });
    expect(cancelRes.status).toBe(200);

    const refundRow = db.refund[0];
    expect(refundRow).toBeDefined();
    expect(refundRow.requestPayloadJson).toContain('"amount":');

    setOutboxHttpTransport(async (req) => {
      capturedHeaders.push(req.headers);
      capturedPayloads.push(req.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'rfnd_rzp_live_001', status: 'processed' }),
      };
    });

    const result = await processPendingOutboxJobs('test-worker-1', 10);

    expect(result.claimed).toBeGreaterThanOrEqual(1);
    expect(result.completed).toBeGreaterThanOrEqual(1);
    expect(capturedHeaders[0]['X-Refund-Idempotency']).toBe(refundRow.idempotencyKey);
    expect(capturedPayloads[0]).toBe(refundRow.requestPayloadJson);
    expect(db.refund[0].status).toBe('PROCESSED');
    expect(db.refund[0].gatewayRefundId).toBe('rfnd_rzp_live_001');
  });

  it('8. Unified 240-min DELIVERY_HANDOFF OTP lifecycle: dispatch issuance, rider verification & post-delivery ReturnRequest QC', async () => {
    const createRes = await request(app)
      .post('/api/checkout/order-group')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        addressId,
        items: [{ productId: productGramId, saleUnits: 4 }],
      });
    const orderId = createRes.body.order.id as string;
    const orderItemId = createRes.body.order.items[0].id as string;
    const paymentId = createRes.body.payment.id as string;
    const gatewayOrderId = createRes.body.payment.gatewayOrderId as string;

    const gatewayPaymentId = 'pay_otp_handoff_01';
    const sig = crypto
      .createHmac('sha256', getPaymentGatewayConfig().secret)
      .update(`${gatewayOrderId}|${gatewayPaymentId}`)
      .digest('hex');
    await request(app)
      .post('/api/payments/verify')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentId, gatewayOrderId, gatewayPaymentId, gatewaySignature: sig });

    const dispatchRes = await request(app)
      .post(`/api/rider/deliveries/${orderId}/accept`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({});
    expect(dispatchRes.status).toBe(200);
    expect(dispatchRes.body.deliveryOtp).toBeDefined();
    const activeOtpCode = dispatchRes.body.deliveryOtp.devPreviewCode as string;
    expect(activeOtpCode).toMatch(/^\d{6}$/);

    const locRes = await request(app)
      .post(`/api/rider/deliveries/${orderId}/ping`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: 12.9722, lng: 77.5951, speedKmh: 35 });
    expect(locRes.status).toBe(200);

    const verifyOtpRes = await request(app)
      .post(`/api/orders/${orderId}/delivery/otp/verify`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ code: activeOtpCode });
    expect(verifyOtpRes.status).toBe(200);
    expect(verifyOtpRes.body.order.status).toBe('COMPLETED');

    const locAfterDeliver = await request(app)
      .post(`/api/rider/deliveries/${orderId}/ping`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: 12.9725, lng: 77.5955 });
    expect(locAfterDeliver.status).toBe(409);

    const returnReqRes = await request(app)
      .post('/api/returns')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        orderId,
        orderItemId,
        reasonCode: 'DAMAGED',
        description: 'Crushed during transit',
        requestedPaise: 6000,
        restockBaseUnits: 1000,
      });
    expect(returnReqRes.status).toBe(201);
    const returnId = returnReqRes.body.returnRequest.id as string;

    const stockBeforeWriteOff = db.product.find((p) => p.id === productGramId)!.onHandBaseUnits;
    const resolveRes = await request(app)
      .post(`/api/returns/${returnId}/resolve`)
      .set('Authorization', `Bearer ${farmer1Token}`)
      .send({
        status: 'APPROVED',
        qcOutcome: 'DAMAGED_WRITEOFF',
        resolutionNote: 'Verified transit damage; refunding and writing off 1 kg',
      });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.refund.amountPaise).toBeGreaterThan(0);
    expect(db.product.find((p) => p.id === productGramId)!.onHandBaseUnits).toBe(stockBeforeWriteOff);
    expect(
      db.inventoryLedger.some(
        (l) => l.productId === productGramId && l.eventType === 'WRITE_OFF' && l.deltaOnHandBase === 0
      )
    ).toBe(true);
  });

  it('9. Unpaid reservation expiry job releases expired ACTIVE reservations and restores sellable stock & capacity', async () => {
    const createRes = await request(app)
      .post('/api/checkout/order-group')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        addressId,
        serviceDate: '2026-12-15',
        items: [{ productId: productGramId, saleUnits: 5 }],
      });
    expect(createRes.status).toBe(201);
    expect(db.product.find((p) => p.id === productGramId)!.reservedBaseUnits).toBe(5000);
    expect(db.product.find((p) => p.id === productGramId)!.quantity).toBe(15);

    for (const r of db.inventoryReservation) {
      r.expiresAt = new Date(Date.now() - 60_000);
    }

    const cycle = await expireDueInventoryReservations();
    expect(cycle.expiredOrders).toBe(1);
    expect(db.product.find((p) => p.id === productGramId)!.reservedBaseUnits).toBe(0);
    expect(db.product.find((p) => p.id === productGramId)!.quantity).toBe(20);
  });
});
