import crypto from 'node:crypto';
import { Router, Response } from 'express';
import { z } from 'zod';
import { authenticate, AuthRequest } from '../middleware/auth';

const router = Router();

const UploadUrlSchema = z.object({
  filename: z.string().trim().min(1).max(120),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']).default('image/webp'),
  purpose: z.enum(['PRODUCT_IMAGE', 'DELIVERY_PROOF', 'RETURN_EVIDENCE']).default('PRODUCT_IMAGE'),
});

// POST /api/media/upload-url - Generates a signed upload URL & public CDN asset URL (MediaStorageProvider)
router.post('/upload-url', authenticate, (req: AuthRequest, res: Response): void => {
  const parsed = UploadUrlSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }

  const ext = parsed.data.contentType === 'image/png' ? 'png' : parsed.data.contentType === 'image/jpeg' ? 'jpg' : 'webp';
  const objectKey = `${parsed.data.purpose.toLowerCase()}/${req.user!.id}/${Date.now()}_${crypto
    .randomBytes(6)
    .toString('hex')}.${ext}`;
  const signature = crypto
    .createHmac('sha256', process.env.JWT_SECRET || 'kisanconnect-media-key')
    .update(objectKey)
    .digest('hex');

  res.json({
    objectKey,
    uploadUrl: `/api/media/put/${encodeURIComponent(objectKey)}?sig=${signature}`,
    publicUrl: `/uploads/${objectKey}`,
    expiresInSeconds: 600,
  });
});

export default router;
