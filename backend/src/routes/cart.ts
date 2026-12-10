import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';
import { toPaise } from '../lib/money';
import { computeProductStockSnapshot } from '../services/inventoryService';
import { evaluateMultiSellerServiceability } from '../services/serviceabilityService';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';
import { HttpError } from '../lib/httpError';

const router = Router();

async function loadFormattedCart(userId: string) {
  let cart = await prisma.cart.findUnique({
    where: { userId },
    include: {
      items: {
        include: {
          product: {
            include: {
              commodity: { select: { id: true, name: true, category: true, unit: true } },
              farmer: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  });

  if (!cart) {
    cart = await prisma.cart.create({
      data: { userId },
      include: {
        items: {
          include: {
            product: {
              include: {
                commodity: { select: { id: true, name: true, category: true, unit: true } },
                farmer: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });
  }

  const enrichedItems = (cart.items ?? []).map((ci) => {
    const p = ci.product;
    const snap = computeProductStockSnapshot(p);
    const liveUnitPricePaise = p.pricePaise ?? toPaise(p.price);
    const requestedBaseUnits = ci.saleUnits * snap.saleUnitSizeBase;
    const lineSubtotalPaise = liveUnitPricePaise * ci.saleUnits;
    const transportWeightGrams = ci.saleUnits * snap.transportWeightGramsPerSaleUnit;
    const priceChanged = ci.unitPriceSnapshotPaise !== liveUnitPricePaise;
    const insufficientStock = !p.isActive || snap.availableBaseUnits < requestedBaseUnits;

    const maxAvailableSaleUnits = Math.floor(snap.availableBaseUnits / snap.saleUnitSizeBase);

    return {
      id: ci.id,
      productId: ci.productId,
      saleUnits: ci.saleUnits,
      unitPricePaise: liveUnitPricePaise,
      unitPriceSnapshotPaise: ci.unitPriceSnapshotPaise,
      liveUnitPricePaise,
      lineSubtotalPaise,
      requestedBaseUnits,
      transportWeightGrams,
      priceChanged,
      insufficientStock,
      inStock: !insufficientStock,
      availableSaleUnits: maxAvailableSaleUnits,
      maxAvailableSaleUnits,
      product: {
        ...snap,
        id: p.id,
        title: p.title,
        unit: p.unit,
        price: p.price,
        pricePaise: liveUnitPricePaise,
        farmerId: p.farmerId,
        farmerName: p.farmer?.name ?? 'Farmer',
        farmer: p.farmer ? { id: p.farmer.id, name: p.farmer.name } : undefined,
        commodity: p.commodity,
        images: p.images,
        location: p.location,
        gstRateBps: p.gstRateBps ?? 0,
      },
    };
  });

  const itemsSubtotalPaise = enrichedItems.reduce((s, i) => s + i.lineSubtotalPaise, 0);
  const totalSaleUnits = enrichedItems.reduce((s, i) => s + i.saleUnits, 0);
  const totalTransportWeightGrams = enrichedItems.reduce((s, i) => s + i.transportWeightGrams, 0);

  return {
    id: cart.id,
    userId: cart.userId,
    addressId: cart.addressId,
    slotLabel: cart.slotLabel,
    couponCode: cart.couponCode,
    version: cart.version,
    items: enrichedItems,
    summary: {
      itemCount: enrichedItems.length,
      totalSaleUnits,
      itemsSubtotalPaise,
      totalTransportWeightGrams,
      sellerCount: new Set(enrichedItems.map((i) => i.product.farmerId)).size,
      hasStockIssues: enrichedItems.some((i) => i.insufficientStock),
      hasPriceChanges: enrichedItems.some((i) => i.priceChanged),
    },
  };
}

// GET /api/cart
router.get('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const cart = await loadFormattedCart(req.user!.id);
  res.json({ cart });
});

const AddCartItemSchema = z.object({
  productId: z.string().min(1),
  saleUnits: z.number().int().positive().default(1),
});

// POST /api/cart/items
router.post('/items', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = AddCartItemSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const { productId, saleUnits } = parsed.data;

  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product || !product.isActive) {
    res.status(404).json({ error: 'Product not found or inactive', code: 'PRODUCT_NOT_FOUND' });
    return;
  }
  if (product.farmerId === req.user!.id) {
    res.status(400).json({ error: 'You cannot add your own listing to your cart', code: 'OWN_PRODUCT' });
    return;
  }

  const snap = computeProductStockSnapshot(product);
  const unitPricePaise = product.pricePaise ?? toPaise(product.price);

  try {
    await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx) => {
        const cart = await tx.cart.upsert({
          where: { userId: req.user!.id },
          create: { userId: req.user!.id },
          update: { version: { increment: 1 } },
        });
        const existingItem = await tx.cartItem.findUnique({
          where: { cartId_productId: { cartId: cart.id, productId } },
        });
        const targetSaleUnits = (existingItem?.saleUnits ?? 0) + saleUnits;
        const requiredBaseUnits = targetSaleUnits * snap.saleUnitSizeBase;

        if (requiredBaseUnits > snap.availableBaseUnits) {
          throw new HttpError(
            409,
            'OUT_OF_STOCK',
            `Only ${Math.floor(snap.availableBaseUnits / snap.saleUnitSizeBase)} ${product.unit} available in stock.`,
            {
              availableBaseUnits: snap.availableBaseUnits,
              maxAvailableSaleUnits: Math.floor(snap.availableBaseUnits / snap.saleUnitSizeBase),
            }
          );
        }

        if (existingItem) {
          await tx.cartItem.update({
            where: { id: existingItem.id },
            data: {
              saleUnits: targetSaleUnits,
              unitPriceSnapshotPaise: unitPricePaise,
            },
          });
        } else {
          await tx.cartItem.create({
            data: {
              cartId: cart.id,
              productId,
              saleUnits: targetSaleUnits,
              unitPriceSnapshotPaise: unitPricePaise,
            },
          });
        }
      });
    }).waitPromise;

    const updatedCart = await loadFormattedCart(req.user!.id);
    res.json({ cart: updatedCart });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra ?? {}) });
      return;
    }
    throw err;
  }
});

const UpdateCartItemSchema = z.object({
  saleUnits: z.number().int().min(0),
});

// PATCH /api/cart/items/:productId
router.patch('/items/:productId', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = UpdateCartItemSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const { saleUnits } = parsed.data;
  const { productId } = req.params;

  try {
    await enqueueSqliteWrite(async () => {
      return prisma.$transaction(async (tx) => {
        const cart = await tx.cart.findUnique({ where: { userId: req.user!.id } });
        if (!cart) return;

        if (saleUnits === 0) {
          await tx.cartItem.deleteMany({
            where: { cartId: cart.id, productId },
          });
          return;
        }

        const product = await tx.product.findUnique({ where: { id: productId } });
        if (!product || !product.isActive) {
          throw new HttpError(404, 'PRODUCT_NOT_FOUND', 'Product not found or inactive');
        }
        const snap = computeProductStockSnapshot(product);
        const requiredBase = saleUnits * snap.saleUnitSizeBase;
        if (requiredBase > snap.availableBaseUnits) {
          throw new HttpError(
            409,
            'OUT_OF_STOCK',
            `Only ${Math.floor(snap.availableBaseUnits / snap.saleUnitSizeBase)} ${product.unit} available in stock.`,
            {
              availableBaseUnits: snap.availableBaseUnits,
              maxAvailableSaleUnits: Math.floor(snap.availableBaseUnits / snap.saleUnitSizeBase),
            }
          );
        }

        const unitPricePaise = product.pricePaise ?? toPaise(product.price);
        await tx.cartItem.upsert({
          where: { cartId_productId: { cartId: cart.id, productId } },
          create: {
            cartId: cart.id,
            productId,
            saleUnits,
            unitPriceSnapshotPaise: unitPricePaise,
          },
          update: {
            saleUnits,
            unitPriceSnapshotPaise: unitPricePaise,
          },
        });
      });
    }).waitPromise;

    const updatedCart = await loadFormattedCart(req.user!.id);
    res.json({ cart: updatedCart });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra ?? {}) });
      return;
    }
    throw err;
  }
});

// DELETE /api/cart/items/:productId
router.delete('/items/:productId', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  await enqueueSqliteWrite(async () => {
    const cart = await prisma.cart.findUnique({ where: { userId: req.user!.id } });
    if (cart) {
      await prisma.cartItem.deleteMany({
        where: { cartId: cart.id, productId: req.params.productId },
      });
    }
  }).waitPromise;
  const updatedCart = await loadFormattedCart(req.user!.id);
  res.json({ cart: updatedCart });
});

// DELETE /api/cart
router.delete('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  await enqueueSqliteWrite(async () => {
    const cart = await prisma.cart.findUnique({ where: { userId: req.user!.id } });
    if (cart) {
      await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
    }
  }).waitPromise;
  const updatedCart = await loadFormattedCart(req.user!.id);
  res.json({ cart: updatedCart });
});

// POST /api/cart/merge
router.post('/merge', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = z
    .object({
      items: z
        .array(
          z.object({
            productId: z.string().min(1),
            saleUnits: z.number().int().positive(),
          })
        )
        .max(50),
    })
    .safeParse(req.body ?? {});

  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }

  await enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx) => {
      const cart = await tx.cart.upsert({
        where: { userId: req.user!.id },
        create: { userId: req.user!.id },
        update: { version: { increment: 1 } },
      });

      for (const guestItem of parsed.data.items) {
        const product = await tx.product.findUnique({ where: { id: guestItem.productId } });
        if (!product || !product.isActive || product.farmerId === req.user!.id) continue;
        const snap = computeProductStockSnapshot(product);
        const maxSaleUnits = Math.floor(snap.availableBaseUnits / snap.saleUnitSizeBase);
        if (maxSaleUnits <= 0) continue;

        const existing = await tx.cartItem.findUnique({
          where: { cartId_productId: { cartId: cart.id, productId: product.id } },
        });
        const combined = Math.min(maxSaleUnits, (existing?.saleUnits ?? 0) + guestItem.saleUnits);
        const unitPricePaise = product.pricePaise ?? toPaise(product.price);

        await tx.cartItem.upsert({
          where: { cartId_productId: { cartId: cart.id, productId: product.id } },
          create: {
            cartId: cart.id,
            productId: product.id,
            saleUnits: combined,
            unitPriceSnapshotPaise: unitPricePaise,
          },
          update: {
            saleUnits: combined,
            unitPriceSnapshotPaise: unitPricePaise,
          },
        });
      }
    });
  }).waitPromise;

  const updatedCart = await loadFormattedCart(req.user!.id);
  res.json({ cart: updatedCart });
});

// POST /api/cart/validate
router.post('/validate', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = z
    .object({
      addressId: z.string().optional(),
      serviceDate: z.string().optional(),
    })
    .safeParse(req.body ?? {});

  const cart = await loadFormattedCart(req.user!.id);
  const addressId = parsed.success ? parsed.data.addressId ?? cart.addressId : cart.addressId;

  let serviceability = null;
  if (addressId && cart.items.length > 0) {
    const addr = await prisma.address.findUnique({ where: { id: addressId } });
    if (addr && !addr.isDeleted && addr.userId === req.user!.id) {
      const byFarmer = new Map<string, { itemsSubtotalPaise: number; transportWeightGrams: number }>();
      for (const it of cart.items) {
        const cur = byFarmer.get(it.product.farmerId) ?? { itemsSubtotalPaise: 0, transportWeightGrams: 0 };
        cur.itemsSubtotalPaise += it.lineSubtotalPaise;
        cur.transportWeightGrams += it.transportWeightGrams;
        byFarmer.set(it.product.farmerId, cur);
      }

      try {
        serviceability = await evaluateMultiSellerServiceability({
          address: addr,
          sellers: [...byFarmer.entries()].map(([farmerId, v]) => ({
            farmerId,
            itemsSubtotalPaise: v.itemsSubtotalPaise,
            transportWeightGrams: v.transportWeightGrams,
          })),
          serviceDate: parsed.success ? parsed.data.serviceDate : undefined,
        });
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra ?? {}) });
          return;
        }
        throw err;
      }
    }
  }

  res.json({
    valid:
      cart.items.length > 0 &&
      !cart.summary.hasStockIssues &&
      (serviceability ? serviceability.allServiceable : true),
    cart,
    serviceability,
  });
});

export default router;
