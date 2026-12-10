import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';
import { HttpError } from '../lib/httpError';
import { toPaise } from '../lib/money';
import { computeProductStockSnapshot } from '../services/inventoryService';
import { evaluateMultiSellerServiceability } from '../services/serviceabilityService';
import {
  buildMultiFarmerFinancialBreakdown,
  QuoteInputItem,
} from '../services/feeAllocationService';
import {
  createOrderGroupCheckout,
  CreateOrderGroupSchema,
} from '../services/orderService';

const router = Router();

const CheckoutQuoteSchema = z.object({
  addressId: z.string().min(1),
  serviceDate: z.string().optional(),
  slotLabel: z.string().optional(),
  couponCode: z.string().trim().max(32).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        saleUnits: z.number().int().positive(),
      })
    )
    .optional(),
});

function computeCouponDiscountPaise(couponCode: string | undefined, itemsSubtotalPaise: number): number {
  if (!couponCode) return 0;
  const code = couponCode.trim().toUpperCase();
  if (code === 'KISAN50' && itemsSubtotalPaise >= 20000) {
    return 5000; // Rs 50 flat discount
  }
  if (code === 'FRESH10') {
    return Math.min(15000, Math.round(itemsSubtotalPaise * 0.1)); // 10% up to Rs 150
  }
  return 0;
}

// POST /api/checkout/quote
router.post('/quote', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = CheckoutQuoteSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const { addressId, serviceDate, slotLabel, couponCode } = parsed.data;

  const address = await prisma.address.findUnique({ where: { id: addressId } });
  if (!address || address.isDeleted || address.userId !== req.user!.id) {
    res.status(404).json({ error: 'Delivery address not found', code: 'ADDRESS_NOT_FOUND' });
    return;
  }

  let requestedItems = parsed.data.items;
  if (!requestedItems || requestedItems.length === 0) {
    const cart = await prisma.cart.findUnique({
      where: { userId: req.user!.id },
      include: { items: true },
    });
    requestedItems = (cart?.items ?? []).map((ci) => ({
      productId: ci.productId,
      saleUnits: ci.saleUnits,
    }));
  }

  if (!requestedItems || requestedItems.length === 0) {
    res.status(400).json({ error: 'Your cart is empty', code: 'EMPTY_CART' });
    return;
  }

  try {
    const quoteItems: QuoteInputItem[] = [];
    const sellerTotals = new Map<string, { itemsSubtotalPaise: number; transportWeightGrams: number }>();

    for (const reqItem of requestedItems) {
      const product = await prisma.product.findUnique({ where: { id: reqItem.productId } });
      if (!product || !product.isActive) {
        throw new HttpError(404, 'PRODUCT_NOT_FOUND', `Product ${reqItem.productId} not found or inactive`);
      }
      if (product.farmerId === req.user!.id) {
        throw new HttpError(400, 'OWN_PRODUCT', 'You cannot order your own listing');
      }

      const snap = computeProductStockSnapshot(product);
      const baseUnitsOrdered = reqItem.saleUnits * snap.saleUnitSizeBase;
      if (baseUnitsOrdered > snap.availableBaseUnits) {
        throw new HttpError(
          409,
          'OUT_OF_STOCK',
          `Insufficient stock for "${product.title}". Available: ${Math.floor(
            snap.availableBaseUnits / snap.saleUnitSizeBase
          )} ${product.unit}.`,
          {
            productId: product.id,
            availableBaseUnits: snap.availableBaseUnits,
            requestedBaseUnits: baseUnitsOrdered,
          }
        );
      }

      const unitPricePaise = product.pricePaise ?? toPaise(product.price);
      const transportWeightGrams = reqItem.saleUnits * snap.transportWeightGramsPerSaleUnit;

      quoteItems.push({
        productId: product.id,
        farmerId: product.farmerId,
        title: product.title,
        unit: product.unit,
        saleUnits: reqItem.saleUnits,
        baseUnitsOrdered,
        transportWeightGrams,
        unitPricePaise,
        gstRateBps: product.gstRateBps ?? 0,
      });

      const cur = sellerTotals.get(product.farmerId) ?? { itemsSubtotalPaise: 0, transportWeightGrams: 0 };
      cur.itemsSubtotalPaise += unitPricePaise * reqItem.saleUnits;
      cur.transportWeightGrams += transportWeightGrams;
      sellerTotals.set(product.farmerId, cur);
    }

    const serviceability = await evaluateMultiSellerServiceability({
      address,
      sellers: [...sellerTotals.entries()].map(([farmerId, v]) => ({
        farmerId,
        itemsSubtotalPaise: v.itemsSubtotalPaise,
        transportWeightGrams: v.transportWeightGrams,
      })),
      serviceDate,
    });

    const totalItemsSubtotalPaise = quoteItems.reduce((s, it) => s + it.unitPricePaise * it.saleUnits, 0);
    const groupHandlingFeePaise = 1000; // Rs 10 handling & packaging
    const groupPlatformFeePaise = 500; // Rs 5 platform fee
    const groupDiscountPaise = computeCouponDiscountPaise(couponCode, totalItemsSubtotalPaise);

    const financial = buildMultiFarmerFinancialBreakdown({
      items: quoteItems,
      sellerDeliveries: serviceability.sellers.map((s) => ({
        farmerId: s.farmerId,
        deliveryFeePaise: s.deliveryFeePaise,
        serviceZoneId: s.serviceZoneId,
        serviceDate: s.serviceDate,
      })),
      groupHandlingFeePaise,
      groupPlatformFeePaise,
      groupDiscountPaise,
    });

    res.json({
      address,
      serviceDate: serviceability.serviceDate,
      slotLabel: slotLabel ?? serviceability.sellers[0]?.availableSlots[0] ?? '07:00-10:00',
      couponCode: couponCode ?? null,
      serviceability,
      financial,
    });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra ?? {}) });
      return;
    }
    throw err;
  }
});

// POST /api/checkout/order-group
router.post('/order-group', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user!.role !== 'BUYER' && req.user!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Only buyers can create checkout orders', code: 'FORBIDDEN' });
    return;
  }

  const idemHeader = req.get('Idempotency-Key') ?? req.get('X-Idempotency-Key') ?? undefined;
  const parsed = CreateOrderGroupSchema.safeParse({
    ...(req.body ?? {}),
    ...(idemHeader ? { idempotencyKey: idemHeader.trim() } : {}),
  });
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }

  try {
    const result = await createOrderGroupCheckout(req.user!.id, parsed.data);
    res.status(201).json(result);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra ?? {}) });
      return;
    }
    throw err;
  }
});

export default router;
