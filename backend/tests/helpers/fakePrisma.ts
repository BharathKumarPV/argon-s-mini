/**
 * Minimal in-memory stand-in for PrismaClient, used because the real engine cannot be downloaded in the
 * review sandbox. It implements only what the routes/services use. It supports transactions with rollback.
 * It is NOT a substitute for running scripts/e2e.ts against the real SQLite database.
 */
let counter = 0;
const newId = (p: string) => `${p}_${(++counter).toString(36).padStart(6, '0')}`;

type Row = Record<string, any>;

function cmp(v: any, cond: any): boolean {
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
    for (const [op, arg] of Object.entries(cond)) {
      const a = v instanceof Date ? v.getTime() : v;
      const b = arg instanceof Date ? (arg as Date).getTime() : (arg as any);
      switch (op) {
        case 'equals':
          if (a !== b) return false;
          break;
        case 'not':
          if (cmp(v, arg)) return false;
          break;
        case 'in':
          if (!(arg as any[]).includes(v)) return false;
          break;
        case 'notIn':
          if ((arg as any[]).includes(v)) return false;
          break;
        case 'gte':
          if (a == null || !(a >= b)) return false;
          break;
        case 'gt':
          if (a == null || !(a > b)) return false;
          break;
        case 'lte':
          if (a == null || !(a <= b)) return false;
          break;
        case 'lt':
          if (a == null || !(a < b)) return false;
          break;
        case 'contains':
          if (!String(v ?? '').toLowerCase().includes(String(arg).toLowerCase())) return false;
          break;
        default:
          return false;
      }
    }
    return true;
  }
  return v === cond;
}

function match(row: Row, where: Row = {}, resolveRelation?: (row: Row, key: string) => any): boolean {
  for (const [k, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (k === 'OR') {
      if (!(cond as Row[]).some((w) => match(row, w, resolveRelation))) return false;
      continue;
    }
    if (k === 'AND') {
      if (!(cond as Row[]).every((w) => match(row, w, resolveRelation))) return false;
      continue;
    }
    if (k === 'NOT') {
      const notList = Array.isArray(cond) ? cond : [cond];
      if (notList.some((w) => match(row, w, resolveRelation))) return false;
      continue;
    }
    const targetVal = row[k] !== undefined ? row[k] : resolveRelation ? resolveRelation(row, k) : undefined;
    if (
      cond !== null &&
      typeof cond === 'object' &&
      !(cond instanceof Date) &&
      targetVal !== undefined &&
      typeof targetVal === 'object' &&
      targetVal !== null &&
      !(targetVal instanceof Date)
    ) {
      if (!match(targetVal, cond as Row)) return false;
      continue;
    }
    if (!cmp(targetVal, cond)) return false;
  }
  return true;
}

function applyData(row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !(v instanceof Date) && ('increment' in v || 'decrement' in v)) {
      row[k] = (row[k] ?? 0) + ((v as any).increment ?? 0) - ((v as any).decrement ?? 0);
    } else {
      row[k] = v;
    }
  }
  row.updatedAt = new Date();
}

// Apply Prisma-style projection: `select` limits fields; nested `include`/`select` on relations recurse.
function project(value: any, spec: Row | undefined): any {
  if (value == null || !spec) return value;
  if (Array.isArray(value)) return value.map((v) => project(v, spec));
  if (spec.select) {
    const out: Row = {};
    for (const [k, v] of Object.entries(spec.select)) {
      if (!v) continue;
      out[k] = v === true ? value[k] : project(value[k], v as Row);
    }
    return out;
  }
  if (spec.include) {
    const out: Row = { ...value };
    for (const [k, v] of Object.entries(spec.include)) {
      if (v && typeof v === 'object') out[k] = project(value[k], v as Row);
    }
    return out;
  }
  return value;
}

export function makeFakePrisma() {
  let txQueue: Promise<unknown> = Promise.resolve();
  const db: Record<string, Row[]> = {
    user: [],
    product: [],
    productImage: [],
    order: [],
    orderItem: [],
    orderGroup: [],
    batch: [],
    notification: [],
    notificationLog: [],
    review: [],
    payment: [],
    paymentAttempt: [],
    orderPaymentAllocation: [],
    refund: [],
    webhookEvent: [],
    outboxJob: [],
    idempotencyRecord: [],
    otpChallenge: [],
    orderStatusEvent: [],
    returnRequest: [],
    supportTicket: [],
    auditLog: [],
    farmerProfile: [],
    buyerProfile: [],
    address: [],
    serviceZone: [],
    farmerServiceZone: [],
    farmerDailyCapacity: [],
    routeDistanceCache: [],
    cart: [],
    cartItem: [],
    inventoryReservation: [],
    inventoryLedger: [],
    referencePrice: [],
    commodity: [],
    commodityVariety: [],
    market: [],
    marketPrice: [],
    dataSource: [],
    dataSyncLog: [],
    farmerCrop: [],
    priceAlert: [],
    favorite: [],
    deliveryTracking: [],
    trackingPoint: [],
  };

  const resolveFarmerProfile = (fp: Row | undefined) => {
    if (!fp) return null;
    const serviceZones = db.farmerServiceZone
      .filter((fsz) => fsz.farmerProfileId === fp.id && fsz.isActive !== false)
      .map((fsz) => ({
        ...fsz,
        serviceZone: db.serviceZone.find((sz) => sz.id === fsz.serviceZoneId) ?? null,
      }));
    return { ...fp, serviceZones };
  };

  const resolveUser = (u: Row | undefined) =>
    u && {
      ...u,
      farmerProfile: resolveFarmerProfile(db.farmerProfile.find((p) => p.userId === u.id)),
      buyerProfile: db.buyerProfile.find((p) => p.userId === u.id) ?? null,
      _count: {
        products: db.product.filter((p) => p.farmerId === u.id).length,
        ordersAsBuyer: db.order.filter((o) => o.buyerId === u.id).length,
        ordersAsFarmer: db.order.filter((o) => o.farmerId === u.id).length,
      },
    };

  const resolveProduct = (p: Row | undefined) =>
    p && {
      ...p,
      commodity: db.commodity.find((c) => c.id === p.commodityId) ?? null,
      farmer: resolveUser(db.user.find((u) => u.id === p.farmerId)) ?? null,
      productImages: db.productImage
        .filter((img) => img.productId === p.id)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
      _count: {
        favorites: db.favorite.filter((f) => f.productId === p.id).length,
      },
    };

  const resolveOrder = (o: Row | undefined, include?: Row) => {
    if (!o) return null;
    const out: Row = { ...o };
    if (include?.items) {
      out.items = db.orderItem
        .filter((i) => i.orderId === o.id)
        .map((i) => ({ ...i, product: resolveProduct(db.product.find((p) => p.id === i.productId)) }));
    }
    if (include?.batch) out.batch = o.batchId ? db.batch.find((b) => b.id === o.batchId) ?? null : null;
    if (include?.buyer) out.buyer = db.user.find((u) => u.id === o.buyerId) ?? null;
    if (include?.farmer) out.farmer = db.user.find((u) => u.id === o.farmerId) ?? null;
    if (include?.rider) out.rider = o.riderId ? db.user.find((u) => u.id === o.riderId) ?? null : null;
    if (include?.address) out.address = o.addressId ? db.address.find((a) => a.id === o.addressId) ?? null : null;
    if (include?.orderGroup) out.orderGroup = o.orderGroupId ? db.orderGroup.find((g) => g.id === o.orderGroupId) ?? null : null;
    if (include?.reviews) out.reviews = db.review.filter((r) => r.orderId === o.id);
    if (include?.statusEvents) {
      out.statusEvents = db.orderStatusEvent
        .filter((e) => e.orderId === o.id)
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    }
    if (include?.returnRequests) out.returnRequests = db.returnRequest.filter((r) => r.orderId === o.id);
    if (include?.reservations) out.reservations = db.inventoryReservation.filter((r) => r.orderId === o.id);
    if (include?.paymentAllocations) out.paymentAllocations = db.orderPaymentAllocation.filter((a) => a.orderId === o.id);
    if (include?.refunds) out.refunds = db.refund.filter((r) => r.orderId === o.id);
    if (include?.payments) out.payments = db.payment.filter((p) => p.orderId === o.id);
    if (include?.deliveryTracking) out.deliveryTracking = db.deliveryTracking.find((t) => t.orderId === o.id) ?? null;
    return out;
  };

  const resolveOrderGroup = (g: Row | undefined, include?: Row) => {
    if (!g) return null;
    const out: Row = { ...g };
    if (include?.orders) {
      const subInc = typeof include.orders === 'object' ? (include.orders as Row).include : undefined;
      out.orders = db.order.filter((o) => o.orderGroupId === g.id).map((o) => resolveOrder(o, subInc));
    }
    if (include?.payments) {
      out.payments = db.payment.filter((p) => p.orderGroupId === g.id);
    }
    if (include?.buyer) out.buyer = db.user.find((u) => u.id === g.buyerId) ?? null;
    if (include?.address) out.address = g.addressId ? db.address.find((a) => a.id === g.addressId) ?? null : null;
    return out;
  };

  const resolveReview = (r: Row | undefined) =>
    r && { ...r, reviewer: db.user.find((u) => u.id === r.reviewerId) ?? null };

  const resolvePayment = (p: Row | undefined, include?: Row) => {
    if (!p) return null;
    const out: Row = { ...p };
    if (include?.order) {
      out.order = p.orderId
        ? resolveOrder(
            db.order.find((o) => o.id === p.orderId),
            typeof include.order === 'object' ? (include.order as Row).include : undefined
          )
        : null;
    }
    if (include?.orderGroup) {
      out.orderGroup = p.orderGroupId
        ? resolveOrderGroup(
            db.orderGroup.find((g) => g.id === p.orderGroupId),
            typeof include.orderGroup === 'object' ? (include.orderGroup as Row).include : undefined
          )
        : null;
    }
    if (include?.attempts) {
      out.attempts = db.paymentAttempt
        .filter((a) => a.paymentId === p.id)
        .sort((a, b) => (a.attemptNumber ?? 0) - (b.attemptNumber ?? 0));
    }
    if (include?.allocations) {
      out.allocations = db.orderPaymentAllocation.filter((a) => a.paymentId === p.id);
    }
    if (include?.refunds) {
      out.refunds = db.refund.filter((r) => r.paymentId === p.id);
    }
    return out;
  };

  const resolvePaymentAttempt = (a: Row | undefined, include?: Row) => {
    if (!a) return null;
    const out: Row = { ...a };
    if (include?.payment) {
      out.payment = resolvePayment(
        db.payment.find((p) => p.id === a.paymentId),
        typeof include.payment === 'object' ? (include.payment as Row).include : undefined
      );
    }
    return out;
  };

  const resolveCart = (c: Row | undefined, include?: Row) => {
    if (!c) return null;
    const out: Row = { ...c };
    if (include?.items) {
      out.items = db.cartItem
        .filter((ci) => ci.cartId === c.id)
        .map((ci) => ({
          ...ci,
          product: resolveProduct(db.product.find((p) => p.id === ci.productId)),
        }));
    }
    return out;
  };

  const resolveDeliveryTracking = (tRow: Row | undefined, include?: Row) => {
    if (!tRow) return null;
    const out: Row = { ...tRow };
    if (include?.points) {
      out.points = db.trackingPoint
        .filter((pt) => pt.trackingId === tRow.id)
        .sort((a, b) => new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime());
    }
    if (include?.order) {
      out.order = resolveOrder(db.order.find((o) => o.id === tRow.orderId));
    }
    return out;
  };

  const resolveRelationForMatch = (modelName: string) => (row: Row, key: string) => {
    if (modelName === 'product' && key === 'commodity') {
      return db.commodity.find((c) => c.id === row.commodityId) ?? null;
    }
    if (modelName === 'product' && key === 'farmer') {
      return resolveUser(db.user.find((u) => u.id === row.farmerId)) ?? null;
    }
    if (modelName === 'order' && key === 'buyer') {
      return db.user.find((u) => u.id === row.buyerId) ?? null;
    }
    if (modelName === 'order' && key === 'farmer') {
      return db.user.find((u) => u.id === row.farmerId) ?? null;
    }
    return undefined;
  };

  const flattenCompoundWhere = (where: Row = {}): Row => {
    const w: Row = {};
    for (const [k, v] of Object.entries(where)) {
      if (
        v &&
        typeof v === 'object' &&
        !(v instanceof Date) &&
        !Array.isArray(v) &&
        k.includes('_') &&
        !('equals' in v || 'in' in v || 'gte' in v || 'gt' in v || 'lte' in v || 'lt' in v || 'contains' in v || 'not' in v)
      ) {
        Object.assign(w, v);
      } else {
        w[k] = v;
      }
    }
    return w;
  };

  const model = (name: string, defaults: () => Row, post?: (r: Row, include?: Row) => Row | null) => {
    const t = () => db[name];
    const relResolver = resolveRelationForMatch(name);
    const out = (r: Row | undefined, include?: Row, select?: Row) => {
      if (!r) return null;
      const full = post ? post(r, include) : { ...r };
      return select ? project(full, { select }) : project(full, include ? { include } : undefined);
    };
    return {
      findUnique: async ({ where, include, select }: Row) => {
        const w = flattenCompoundWhere(where);
        return out(t().find((r) => match(r, w, relResolver)), include, select);
      },
      findFirst: async ({ where, include, select, orderBy }: Row = {}) => {
        const w = flattenCompoundWhere(where);
        let rows = t().filter((r) => match(r, w, relResolver));
        if (orderBy) {
          const [[k, d]] = Object.entries(Array.isArray(orderBy) ? orderBy[0] : orderBy) as any;
          rows = [...rows].sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * (d === 'desc' ? -1 : 1));
        }
        return out(rows[0], include, select);
      },
      findMany: async ({ where, include, select, orderBy, take, skip }: Row = {}) => {
        const w = flattenCompoundWhere(where);
        let rows = t().filter((r) => match(r, w, relResolver));
        if (orderBy) {
          const orders = Array.isArray(orderBy) ? orderBy : [orderBy];
          rows = [...rows].sort((a, b) => {
            for (const o of orders) {
              const [[k, d]] = Object.entries(o) as any;
              const cmpRes = a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0;
              if (cmpRes !== 0) return cmpRes * (d === 'desc' ? -1 : 1);
            }
            return 0;
          });
        }
        if (skip) rows = rows.slice(skip);
        if (take) rows = rows.slice(0, take);
        return rows.map((r) => out(r, include, select));
      },
      count: async ({ where }: Row = {}) => {
        const w = flattenCompoundWhere(where);
        return t().filter((r) => match(r, w, relResolver)).length;
      },
      create: async ({ data, include, select }: Row) => {
        const row: Row = { id: newId(name), createdAt: new Date(), updatedAt: new Date(), ...defaults() };
        const nested: Row = {};
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && !(v instanceof Date) && 'create' in (v as any)) {
            nested[k] = (v as any).create;
          } else {
            row[k] = v;
          }
        }
        if (name === 'batch' && row.openSlot) {
          const dup = t().find(
            (b) =>
              b.openSlot === row.openSlot &&
              b.commodityId === row.commodityId &&
              b.farmerId === row.farmerId &&
              b.clusterKey === row.clusterKey
          );
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'user') {
          const dup = t().find(
            (u) => (row.email && u.email === row.email) || (row.googleSub && u.googleSub === row.googleSub)
          );
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'payment') {
          const dup = t().find(
            (p) =>
              (row.gatewayOrderId && p.gatewayOrderId === row.gatewayOrderId) ||
              (row.gatewayPaymentId && p.gatewayPaymentId === row.gatewayPaymentId) ||
              (row.idempotencyKey && p.idempotencyKey === row.idempotencyKey) ||
              (row.activeLockOrderId && p.activeLockOrderId === row.activeLockOrderId) ||
              (row.orderGroupId && p.orderGroupId === row.orderGroupId)
          );
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'paymentAttempt') {
          const dup = t().find(
            (a) =>
              (row.gatewayOrderId && a.gatewayOrderId === row.gatewayOrderId) ||
              (row.gatewayPaymentId && a.gatewayPaymentId === row.gatewayPaymentId) ||
              (a.paymentId === row.paymentId && a.attemptNumber === row.attemptNumber)
          );
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'webhookEvent') {
          const dup = t().find((w) => w.externalEventId === row.externalEventId);
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'outboxJob') {
          const dup = t().find((j) => j.dedupeKey === row.dedupeKey);
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'refund') {
          const dup = t().find(
            (r) =>
              (row.idempotencyKey && r.idempotencyKey === row.idempotencyKey) ||
              (row.gatewayRefundId && r.gatewayRefundId === row.gatewayRefundId)
          );
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'inventoryReservation') {
          const dup = t().find((r) => row.idempotencyKey && r.idempotencyKey === row.idempotencyKey);
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'farmerDailyCapacity') {
          const dup = t().find(
            (c) =>
              c.farmerId === row.farmerId &&
              c.serviceZoneId === row.serviceZoneId &&
              c.serviceDate === row.serviceDate
          );
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'idempotencyRecord') {
          const dup = t().find(
            (r) => r.userId === row.userId && r.scope === row.scope && r.key === row.key
          );
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        if (name === 'deliveryTracking') {
          const dup = t().find((d) => d.orderId === row.orderId);
          if (dup) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        t().push(row);
        if (name === 'order' && nested.items) {
          for (const it of [].concat(nested.items)) {
            db.orderItem.push({
              id: newId('item'),
              orderId: row.id,
              saleUnits: 1,
              baseUnitsOrdered: 0,
              baseUnitsCancelled: 0,
              baseUnitsReturned: 0,
              transportWeightGrams: 0,
              lineSubtotalPaise: 0,
              allocatedDiscountPaise: 0,
              allocatedTaxPaise: 0,
              refundedPaise: 0,
              itemStatus: 'ACTIVE',
              ...(it as Row),
            });
          }
        }
        if (name === 'user' && nested.farmerProfile) {
          db.farmerProfile.push({
            id: newId('farmerProfile'),
            userId: row.id,
            serviceRadiusKm: 50,
            maxDailyOrders: 50,
            maxDailyWeightGrams: 500000,
            minOrderPaise: 10000,
            leadTimeHours: 4,
            cutoffHourLocal: 18,
            isAcceptingOrders: true,
            verificationStatus: 'VERIFIED',
            createdAt: new Date(),
            updatedAt: new Date(),
            ...(nested.farmerProfile as Row),
          });
        }
        if (name === 'user' && nested.buyerProfile) {
          db.buyerProfile.push({
            id: newId('buyerProfile'),
            userId: row.id,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...(nested.buyerProfile as Row),
          });
        }
        return out(row, include, select);
      },
      update: async ({ where, data, include, select }: Row) => {
        const w = flattenCompoundWhere(where);
        const row = t().find((r) => match(r, w, relResolver));
        if (!row) throw Object.assign(new Error(`${name} not found`), { code: 'P2025' });
        applyData(row, data);
        return out(row, include, select);
      },
      updateMany: async ({ where, data }: Row) => {
        const w = flattenCompoundWhere(where);
        const rows = t().filter((r) => match(r, w, relResolver));
        rows.forEach((r) => applyData(r, data));
        return { count: rows.length };
      },
      delete: async ({ where }: Row) => {
        const w = flattenCompoundWhere(where);
        const idx = t().findIndex((r) => match(r, w, relResolver));
        if (idx === -1) throw Object.assign(new Error(`${name} not found`), { code: 'P2025' });
        const [removed] = t().splice(idx, 1);
        return removed;
      },
      deleteMany: async ({ where }: Row = {}) => {
        const w = flattenCompoundWhere(where);
        const before = t().length;
        const keep = t().filter((r) => !match(r, w, relResolver));
        t().splice(0, t().length, ...keep);
        return { count: before - keep.length };
      },
      groupBy: async ({ where, by }: Row) => {
        const w = flattenCompoundWhere(where);
        const rows = t().filter((r) => match(r, w, relResolver));
        const groups = new Map<string, Row[]>();
        rows.forEach((r) => {
          const k = r[by[0]];
          groups.set(k, [...(groups.get(k) ?? []), r]);
        });
        return [...groups.entries()].map(([k, rs]) => ({
          [by[0]]: k,
          _avg: { rating: rs.reduce((a, r) => a + (r.rating ?? 0), 0) / rs.length },
          _count: { rating: rs.length, id: rs.length },
          _sum: { totalKg: rs.reduce((a, r) => a + (r.totalKg ?? 0), 0) },
        }));
      },
      upsert: async ({ where, create, update, include, select }: Row) => {
        const w = flattenCompoundWhere(where);
        const row = t().find((r) => match(r, w, relResolver));
        if (row) {
          applyData(row, update);
          return out(row, include, select);
        }
        const created: Row = {
          id: newId(name),
          createdAt: new Date(),
          updatedAt: new Date(),
          ...defaults(),
          ...create,
        };
        t().push(created);
        return out(created, include, select);
      },
    };
  };

  const prisma: Row = {
    __db: db,
    user: model('user', () => ({ isActive: true, authProvider: 'LOCAL', role: 'FARMER' }), (r) => resolveUser(r) as Row),
    product: model(
      'product',
      () => ({
        isActive: true,
        isDemo: false,
        unit: 'Quintal',
        baseUnitType: 'GRAM',
        saleUnitSizeBase: 100000,
        transportWeightGramsPerSaleUnit: 100000,
        onHandBaseUnits: 0,
        reservedBaseUnits: 0,
        lowStockThresholdBaseUnits: 5000,
        minOrderSaleUnits: 1,
        maxOrderSaleUnits: 100,
        stepSaleUnits: 1,
        gstRateBps: 0,
        version: 1,
        hasTransactions: false,
        organicCertified: false,
        gradeLabel: 'Grade A',
      }),
      (r) => resolveProduct(r) as Row
    ),
    productImage: model('productImage', () => ({ sortOrder: 0 })),
    orderGroup: model(
      'orderGroup',
      () => ({
        status: 'PAYMENT_PENDING',
        deliveryFeePaise: 0,
        handlingFeePaise: 0,
        platformFeePaise: 0,
        discountPaise: 0,
        taxPaise: 0,
      }),
      resolveOrderGroup
    ),
    order: model(
      'order',
      () => ({
        status: 'PENDING',
        acknowledgedAboveReference: false,
        fulfilment: 'SINGLE',
        deliveryFeePaise: 0,
        handlingFeePaise: 0,
        platformFeePaise: 0,
        discountPaise: 0,
        taxPaise: 0,
        transportWeightGrams: 0,
      }),
      resolveOrder
    ),
    orderItem: model('orderItem', () => ({
      saleUnits: 1,
      baseUnitsOrdered: 0,
      baseUnitsCancelled: 0,
      baseUnitsReturned: 0,
      transportWeightGrams: 0,
      lineSubtotalPaise: 0,
      allocatedDiscountPaise: 0,
      allocatedTaxPaise: 0,
      refundedPaise: 0,
      itemStatus: 'ACTIVE',
    })),
    inventoryReservation: model('inventoryReservation', () => ({ status: 'ACTIVE' })),
    inventoryLedger: model('inventoryLedger', () => ({ deltaOnHandBase: 0, deltaReservedBase: 0 })),
    batch: model('batch', () => ({
      status: 'OPEN',
      openSlot: 'OPEN',
      totalKg: 0,
      _count: { orders: 0 },
    })),
    payment: model(
      'payment',
      () => ({
        status: 'CREATED',
        provider: 'TEST_GATEWAY',
        currency: 'INR',
        capturedPaise: 0,
        refundedPaise: 0,
        version: 1,
      }),
      resolvePayment
    ),
    paymentAttempt: model(
      'paymentAttempt',
      () => ({ status: 'INITIATED' }),
      resolvePaymentAttempt
    ),
    orderPaymentAllocation: model('orderPaymentAllocation', () => ({ refundedPaise: 0, status: 'PENDING' })),
    refund: model('refund', () => ({ status: 'PENDING' })),
    webhookEvent: model('webhookEvent', () => ({ status: 'RECEIVED' })),
    outboxJob: model('outboxJob', () => ({
      status: 'PENDING',
      attempts: 0,
      maxAttempts: 8,
      nextRunAt: new Date(),
      fenceToken: 0,
    })),
    idempotencyRecord: model('idempotencyRecord', () => ({ status: 'IN_PROGRESS' })),
    otpChallenge: model('otpChallenge', () => ({
      attempts: 0,
      maxAttempts: 5,
      resendCount: 0,
      maxResends: 5,
      lastSentAt: new Date(),
      status: 'ACTIVE',
    })),
    orderStatusEvent: model('orderStatusEvent', () => ({})),
    returnRequest: model('returnRequest', () => ({ restockBaseUnits: 0, status: 'REQUESTED' })),
    supportTicket: model('supportTicket', () => ({ status: 'OPEN', priority: 'NORMAL' })),
    notificationLog: model('notificationLog', () => ({ status: 'SENT' })),
    auditLog: model('auditLog', () => ({})),
    notification: model('notification', () => ({ isRead: false, isDemo: false })),
    review: model('review', () => ({}), (r) => resolveReview(r) as Row),
    farmerProfile: model('farmerProfile', () => ({
      serviceRadiusKm: 50,
      maxDailyOrders: 50,
      maxDailyWeightGrams: 500000,
      minOrderPaise: 10000,
      leadTimeHours: 4,
      cutoffHourLocal: 18,
      isAcceptingOrders: true,
      verificationStatus: 'VERIFIED',
    })),
    buyerProfile: model('buyerProfile', () => ({ buyerType: 'TRADER' })),
    address: model('address', () => ({ label: 'Home', country: 'IN', isDefault: false, isDeleted: false })),
    serviceZone: model('serviceZone', () => ({
      defaultRadiusKm: 35,
      baseDeliveryFeePaise: 3000,
      perKmFeePaise: 400,
      minOrderPaise: 10000,
      cutoffHourLocal: 18,
      slotsJson: '["07:00-10:00","16:00-19:00"]',
      verifiedPincodesJson: '[]',
      isActive: true,
    })),
    farmerServiceZone: model('farmerServiceZone', () => ({
      maxRadiusKm: 35,
      minOrderPaise: 10000,
      isActive: true,
    })),
    farmerDailyCapacity: model('farmerDailyCapacity', () => ({
      maxOrders: 50,
      reservedOrders: 0,
      committedOrders: 0,
      maxWeightGrams: 500000,
      reservedWeightGrams: 0,
      committedWeightGrams: 0,
      version: 1,
    })),
    routeDistanceCache: model('routeDistanceCache', () => ({ provider: 'GOOGLE_ROUTES_V2' })),
    cart: model('cart', () => ({ version: 1 }), resolveCart),
    cartItem: model('cartItem', () => ({ saleUnits: 1 })),
    referencePrice: model('referencePrice', () => ({ isDemo: true, source: 'demo-assumption' })),
    commodity: model('commodity', () => ({ unit: 'Quintal' })),
    commodityVariety: model('commodityVariety', () => ({})),
    market: model('market', () => ({ isActive: true, eNamStatus: false })),
    marketPrice: model('marketPrice', () => ({ unit: 'Quintal', source: 'data.gov.in' })),
    dataSource: model('dataSource', () => ({ isActive: true, recordsImported: 0, errorCount: 0, status: 'IDLE' })),
    dataSyncLog: model('dataSyncLog', () => ({ status: 'RUNNING', recordsImported: 0 })),
    farmerCrop: model('farmerCrop', () => ({ unit: 'Quintal', isAvailable: true })),
    priceAlert: model('priceAlert', () => ({ isActive: true, condition: 'ABOVE' })),
    favorite: model('favorite', () => ({})),
    deliveryTracking: model(
      'deliveryTracking',
      () => ({
        status: 'ASSIGNED',
        driverName: 'Vikram Chauhan',
        driverPhone: '9876543210',
        vehicleNumber: 'MH-15-KC-4021',
        headingDeg: 0,
        speedKmh: 38,
        distanceRemainingKm: 0,
        etaMinutes: 0,
        isLivePingActive: false,
        lastPingAt: new Date(),
      }),
      resolveDeliveryTracking
    ),
    trackingPoint: model('trackingPoint', () => ({ recordedAt: new Date() })),
    $queryRaw: async () => [{ 1: 1 }],
    $queryRawUnsafe: async () => [{ name: 'User' }, { name: 'OrderGroup' }],
    $executeRaw: async () => 1,
    $executeRawUnsafe: async () => 1,
    $connect: async () => undefined,
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      // Serialise transactions like SQLite's single writer.
      const run = async () => {
        const snapshot = Object.fromEntries(
          Object.entries(db).map(([k, v]) => [k, v.map((r) => ({ ...r }))])
        );
        try {
          return await fn(prisma);
        } catch (e) {
          for (const k of Object.keys(db)) db[k].splice(0, db[k].length, ...snapshot[k]);
          throw e;
        }
      };
      const next = txQueue.then(run, run);
      txQueue = next.catch(() => undefined);
      return next;
    },
  };

  return prisma;
}

export type FakePrisma = ReturnType<typeof makeFakePrisma>;
