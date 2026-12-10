import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';
import { requireAdmin } from '../middleware/roles';

const router = Router();

const CreateTicketSchema = z.object({
  orderId: z.string().optional(),
  category: z.enum(['DELIVERY_ISSUE', 'QUALITY_ISSUE', 'PAYMENT_REFUND', 'ACCOUNT', 'OTHER']),
  subject: z.string().trim().min(3).max(120),
  message: z.string().trim().min(5).max(1000),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).default('NORMAL'),
});

// GET /api/support
router.get('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const where = req.user!.role === 'ADMIN' ? {} : { userId: req.user!.id };
  const tickets = await prisma.supportTicket.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  res.json({ tickets });
});

// POST /api/support
router.post('/', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = CreateTicketSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const ticket = await prisma.supportTicket.create({
    data: {
      userId: req.user!.id,
      orderId: parsed.data.orderId ?? null,
      category: parsed.data.category,
      subject: parsed.data.subject,
      message: parsed.data.message,
      priority: parsed.data.priority,
      status: 'OPEN',
    },
  });
  res.status(201).json({ ticket });
});

// PATCH /api/support/:id
router.patch('/:id', authenticate, requireAdmin, async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = z
    .object({
      status: z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']).optional(),
      adminNotes: z.string().max(600).optional(),
    })
    .safeParse(req.body ?? {});

  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }

  const updated = await prisma.supportTicket.update({
    where: { id: req.params.id },
    data: {
      ...(parsed.data.status ? { status: parsed.data.status } : {}),
      ...(parsed.data.adminNotes !== undefined ? { adminNotes: parsed.data.adminNotes } : {}),
      ...(parsed.data.status === 'RESOLVED' ? { resolvedById: req.user!.id, resolvedAt: new Date() } : {}),
    },
  });
  res.json({ ticket: updated });
});

export default router;
