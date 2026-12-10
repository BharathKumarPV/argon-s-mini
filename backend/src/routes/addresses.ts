import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';

const router = Router();

const AddressBaseSchema = z.object({
  label: z.string().trim().min(1).max(40).default('Home'),
  recipientName: z.string().trim().min(2).max(80),
  phone: z.string().trim().min(10).max(16).optional(),
  recipientPhone: z.string().trim().min(10).max(16).optional(),
  line1: z.string().trim().min(3).max(160),
  line2: z.string().trim().max(160).optional(),
  landmark: z.string().trim().max(120).optional(),
  area: z.string().trim().max(100).optional(),
  city: z.string().trim().min(2).max(80),
  district: z.string().trim().min(2).max(80).optional(),
  state: z.string().trim().min(2).max(80),
  pincode: z.string().trim().regex(/^\d{6}$/, 'Enter a valid 6-digit Indian pincode').optional(),
  postalCode: z.string().trim().regex(/^\d{6}$/, 'Enter a valid 6-digit Indian pincode').optional(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  placeId: z.string().trim().max(200).optional(),
  formattedAddress: z.string().trim().max(300).optional(),
  deliveryNotes: z.string().trim().max(240).optional(),
  isDefault: z.boolean().optional(),
});

const AddressInputSchema = AddressBaseSchema.transform((val) => ({
  ...val,
  phone: val.phone ?? val.recipientPhone ?? '+919876543210',
  district: val.district ?? val.city,
  pincode: val.pincode ?? val.postalCode ?? '560001',
}));

const AddressPatchSchema = AddressBaseSchema.partial();

// GET /api/addresses
router.get('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const addresses = await prisma.address.findMany({
    where: { userId: req.user!.id, isDeleted: false },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
  });
  res.json({ addresses });
});

// POST /api/addresses
router.post('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = AddressInputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;

  const created = await enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx) => {
      const existingCount = await tx.address.count({
        where: { userId: req.user!.id, isDeleted: false },
      });
      const makeDefault = d.isDefault === true || existingCount === 0;

      if (makeDefault) {
        await tx.address.updateMany({
          where: { userId: req.user!.id, isDeleted: false, isDefault: true },
          data: { isDefault: false },
        });
      }

      return tx.address.create({
        data: {
          userId: req.user!.id,
          label: d.label,
          recipientName: d.recipientName,
          phone: d.phone,
          line1: d.line1,
          line2: d.line2 ?? null,
          landmark: d.landmark ?? null,
          area: d.area ?? null,
          city: d.city,
          district: d.district,
          state: d.state,
          pincode: d.pincode,
          latitude: d.latitude,
          longitude: d.longitude,
          placeId: d.placeId ?? null,
          formattedAddress: d.formattedAddress ?? `${d.line1}, ${d.city}, ${d.state} - ${d.pincode}`,
          deliveryNotes: d.deliveryNotes ?? null,
          isDefault: makeDefault,
          isDeleted: false,
        },
      });
    });
  }).waitPromise;

  res.status(201).json({ address: created });
});

// PATCH /api/addresses/:id
router.patch('/:id', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const existing = await prisma.address.findUnique({ where: { id: req.params.id } });
  if (!existing || existing.isDeleted || existing.userId !== req.user!.id) {
    res.status(404).json({ error: 'Address not found' });
    return;
  }

  const parsed = AddressPatchSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
  }
  if (!parsed.success) return;
  const { recipientPhone, postalCode, ...rest } = parsed.data;
  const updateData = {
    ...rest,
    ...(recipientPhone && !rest.phone ? { phone: recipientPhone } : {}),
    ...(postalCode && !rest.pincode ? { pincode: postalCode } : {}),
  };

  const updated = await enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx) => {
      if (updateData.isDefault === true) {
        await tx.address.updateMany({
          where: { userId: req.user!.id, isDeleted: false, isDefault: true },
          data: { isDefault: false },
        });
      }
      return tx.address.update({
        where: { id: existing.id },
        data: updateData,
      });
    });
  }).waitPromise;

  res.json({ address: updated });
});

// DELETE /api/addresses/:id (soft-delete preserving historical order links)
router.delete('/:id', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const existing = await prisma.address.findUnique({ where: { id: req.params.id } });
  if (!existing || existing.isDeleted || existing.userId !== req.user!.id) {
    res.status(404).json({ error: 'Address not found' });
    return;
  }

  await enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx) => {
      await tx.address.update({
        where: { id: existing.id },
        data: { isDeleted: true, isDefault: false },
      });
      if (existing.isDefault) {
        const nextAddr = await tx.address.findFirst({
          where: { userId: req.user!.id, isDeleted: false },
          orderBy: { createdAt: 'desc' },
        });
        if (nextAddr) {
          await tx.address.update({
            where: { id: nextAddr.id },
            data: { isDefault: true },
          });
        }
      }
    });
  }).waitPromise;

  res.json({ success: true });
});

export default router;
