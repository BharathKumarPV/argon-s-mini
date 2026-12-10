/**
 * Unified OTP Engine (Revision 2.1 Section 4).
 *
 * Single Configurable Policy:
 * - LOGIN / PHONE_VERIFY: 10-minute TTL (600s), 6-digit code, 60s resend cooldown, max 5 resends, 5 failed attempts -> 15m lockout.
 * - DELIVERY_HANDOFF: 240-minute (4-hour) TTL tied to OUT_FOR_DELIVERY state, auto-extended by +120m on delivery delay,
 *   60s resend cooldown rotating codeHash, 5 failed attempts -> 15m lockout, revoked on order cancellation.
 */
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma';
import { HttpError } from '../lib/httpError';
import { getDeliveryOtpTtlMinutes, isProduction, resolveOtpPepper } from '../config/env';
import { enqueueOutboxJobTx } from './outboxService';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';
import type { Db } from '../lib/dbTypes';

type Tx = Db;

export type OtpPurpose = 'LOGIN' | 'PHONE_VERIFY' | 'DELIVERY_HANDOFF';

export const OTP_RESEND_COOLDOWN_MS = 60_000;
export const OTP_LOCKOUT_DURATION_MS = 15 * 60_000;

export function hashOtpCode(
  pepper: string,
  code: string,
  challengeId: string,
  resendCount: number
): string {
  return crypto
    .createHmac('sha256', pepper)
    .update(`${code.trim()}:${challengeId}:${resendCount}`)
    .digest('hex');
}

export function verifyOtpHashConstantTime(
  pepper: string,
  providedCode: string,
  challengeId: string,
  resendCount: number,
  expectedHex: string
): boolean {
  const actualHex = hashOtpCode(pepper, providedCode, challengeId, resendCount);
  if (actualHex.length !== expectedHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

function generateSixDigitOtp(): string {
  const n = crypto.randomInt(100_000, 1_000_000);
  return String(n);
}

export function normalizeIndianPhone(phone: string): string {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return `+${digits}`;
}

export interface IssuedOtpResult {
  challengeId: string;
  purpose: OtpPurpose;
  targetPhone: string;
  expiresAt: Date;
  resendCount: number;
  cooldownSeconds: number;
  /** Only populated in non-production (dev/test) when SMS_PROVIDER is console/test to aid local E2E testing */
  devPreviewCode?: string;
}

/**
 * Issues or rotates (resends) an OTP challenge inside a transaction and enqueues an OutboxJob for SMS delivery.
 */
export async function issueOrResendOtpTx(
  tx: Tx,
  params: {
    purpose: OtpPurpose;
    targetPhone: string;
    userId?: string | null;
    orderId?: string | null;
    forceResend?: boolean;
    now?: Date;
    env?: NodeJS.ProcessEnv;
  }
): Promise<IssuedOtpResult> {
  const now = params.now ?? new Date();
  const env = params.env ?? process.env;
  const pepper = resolveOtpPepper(env);
  const normPhone = normalizeIndianPhone(params.targetPhone);

  const ttlMinutes =
    params.purpose === 'DELIVERY_HANDOFF' ? getDeliveryOtpTtlMinutes(env) : 10;
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);

  // Check if there is an existing ACTIVE or LOCKED challenge for this scope
  const existing = await tx.otpChallenge.findFirst({
    where: {
      purpose: params.purpose,
      ...(params.orderId ? { orderId: params.orderId } : { targetPhone: normPhone }),
      status: { in: ['ACTIVE', 'LOCKED'] },
    },
    orderBy: { createdAt: 'desc' },
  });

  if (existing) {
    if (existing.status === 'LOCKED' && existing.lockedUntil && new Date(existing.lockedUntil) > now) {
      throw new HttpError(
        429,
        'OTP_CHALLENGE_LOCKED',
        'Too many failed OTP attempts. Please wait 15 minutes or contact support.',
        { lockedUntil: existing.lockedUntil }
      );
    }

    const elapsedMs = now.getTime() - new Date(existing.lastSentAt).getTime();
    if (params.forceResend && elapsedMs < OTP_RESEND_COOLDOWN_MS) {
      const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsedMs) / 1000);
      throw new HttpError(
        429,
        'OTP_RESEND_COOLDOWN',
        `Please wait ${waitSec}s before requesting another OTP.`,
        { retryAfterSeconds: waitSec }
      );
    }

    if (existing.resendCount >= existing.maxResends) {
      throw new HttpError(
        429,
        'OTP_MAX_RESENDS_EXCEEDED',
        'Maximum OTP resends reached for this session. Please contact support.'
      );
    }

    const nextResendCount = existing.resendCount + 1;
    const code = generateSixDigitOtp();
    const codeHash = hashOtpCode(pepper, code, existing.id, nextResendCount);

    await tx.otpChallenge.update({
      where: { id: existing.id },
      data: {
        codeHash,
        expiresAt,
        resendCount: nextResendCount,
        attempts: 0,
        status: 'ACTIVE',
        lockedUntil: null,
        lastSentAt: now,
      },
    });

    await enqueueOutboxJobTx(tx, {
      jobType: 'SEND_SMS_OTP',
      dedupeKey: `otp:${existing.id}:r${nextResendCount}`,
      payload: {
        challengeId: existing.id,
        purpose: params.purpose,
        recipient: normPhone,
        userId: params.userId ?? null,
        orderId: params.orderId ?? null,
        templateKey: params.purpose === 'DELIVERY_HANDOFF' ? 'DELIVERY_HANDOFF_OTP' : 'AUTH_LOGIN_OTP',
        variables: { otp: code, ttlMinutes },
      },
    });

    return {
      challengeId: existing.id,
      purpose: params.purpose,
      targetPhone: normPhone,
      expiresAt,
      resendCount: nextResendCount,
      cooldownSeconds: 60,
      ...(!isProduction(env) ? { devPreviewCode: code } : {}),
    };
  }

  // Create a fresh OtpChallenge (two-step so challenge.id is included in the HMAC salt)
  const created = await tx.otpChallenge.create({
    data: {
      purpose: params.purpose,
      targetPhone: normPhone,
      userId: params.userId ?? null,
      orderId: params.orderId ?? null,
      codeHash: 'PENDING_HASH',
      expiresAt,
      attempts: 0,
      maxAttempts: 5,
      resendCount: 0,
      maxResends: 5,
      lastSentAt: now,
      status: 'ACTIVE',
    },
  });

  const code = generateSixDigitOtp();
  const codeHash = hashOtpCode(pepper, code, created.id, 0);

  await tx.otpChallenge.update({
    where: { id: created.id },
    data: { codeHash },
  });

  await enqueueOutboxJobTx(tx, {
    jobType: 'SEND_SMS_OTP',
    dedupeKey: `otp:${created.id}:r0`,
    payload: {
      challengeId: created.id,
      purpose: params.purpose,
      recipient: normPhone,
      userId: params.userId ?? null,
      orderId: params.orderId ?? null,
      templateKey: params.purpose === 'DELIVERY_HANDOFF' ? 'DELIVERY_HANDOFF_OTP' : 'AUTH_LOGIN_OTP',
      variables: { otp: code, ttlMinutes },
    },
  });

  return {
    challengeId: created.id,
    purpose: params.purpose,
    targetPhone: normPhone,
    expiresAt,
    resendCount: 0,
    cooldownSeconds: 60,
    ...(!isProduction(env) ? { devPreviewCode: code } : {}),
  };
}

/**
 * Verifies an OTP code against an active OtpChallenge inside a transaction.
 * Enforces 5-attempt brute-force lockout (15 minutes) and constant-time HMAC comparison.
 */
export async function verifyOtpChallengeTx(
  tx: Tx,
  params: {
    purpose: OtpPurpose;
    code: string;
    targetPhone?: string;
    orderId?: string;
    actorId?: string;
    now?: Date;
    env?: NodeJS.ProcessEnv;
  }
): Promise<{ challengeId: string; targetPhone: string; userId: string | null; orderId: string | null }> {
  const now = params.now ?? new Date();
  const env = params.env ?? process.env;
  const pepper = resolveOtpPepper(env);
  const normPhone = params.targetPhone ? normalizeIndianPhone(params.targetPhone) : undefined;

  const challenge = await tx.otpChallenge.findFirst({
    where: {
      purpose: params.purpose,
      ...(params.orderId ? { orderId: params.orderId } : {}),
      ...(normPhone ? { targetPhone: normPhone } : {}),
      status: { in: ['ACTIVE', 'LOCKED'] },
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!challenge) {
    throw new HttpError(404, 'OTP_CHALLENGE_NOT_FOUND', 'No active OTP found. Please request a new OTP.');
  }

  if (challenge.status === 'LOCKED') {
    if (challenge.lockedUntil && new Date(challenge.lockedUntil) > now) {
      throw new HttpError(
        429,
        'OTP_CHALLENGE_LOCKED',
        'OTP verification is locked for 15 minutes due to repeated failed attempts.',
        { lockedUntil: challenge.lockedUntil }
      );
    }
  }

  if (new Date(challenge.expiresAt) < now) {
    await tx.otpChallenge.update({
      where: { id: challenge.id },
      data: { status: 'EXPIRED' },
    });
    throw new HttpError(410, 'OTP_EXPIRED', 'This OTP has expired. Please request a new OTP.');
  }

  const isMatch = verifyOtpHashConstantTime(
    pepper,
    params.code,
    challenge.id,
    challenge.resendCount,
    challenge.codeHash
  );

  if (!isMatch) {
    const nextAttempts = challenge.attempts + 1;
    const isNowLocked = nextAttempts >= challenge.maxAttempts;
    const lockedUntil = isNowLocked ? new Date(now.getTime() + OTP_LOCKOUT_DURATION_MS) : null;

    await tx.otpChallenge.update({
      where: { id: challenge.id },
      data: {
        attempts: nextAttempts,
        status: isNowLocked ? 'LOCKED' : 'ACTIVE',
        lockedUntil,
      },
    });

    if (isNowLocked) {
      throw new HttpError(
        429,
        'OTP_CHALLENGE_LOCKED',
        'Too many invalid OTP attempts. Verification locked for 15 minutes.',
        { lockedUntil }
      );
    }

    throw new HttpError(
      401,
      'INVALID_OTP_CODE',
      `Invalid OTP code. ${challenge.maxAttempts - nextAttempts} attempt(s) remaining.`,
      { remainingAttempts: challenge.maxAttempts - nextAttempts }
    );
  }

  await tx.otpChallenge.update({
    where: { id: challenge.id },
    data: {
      status: 'VERIFIED',
      verifiedAt: now,
      verifiedById: params.actorId ?? null,
    },
  });

  return {
    challengeId: challenge.id,
    targetPhone: challenge.targetPhone,
    userId: challenge.userId ?? null,
    orderId: challenge.orderId ?? null,
  };
}

/**
 * Automatically extends an active DELIVERY_HANDOFF OTP by +120 minutes if the order is still
 * OUT_FOR_DELIVERY and remaining TTL is under 30 minutes, without changing the customer's 6-digit code.
 */
export async function extendDeliveryOtpIfDelayedTx(
  tx: Tx,
  orderId: string,
  now = new Date()
): Promise<{ extended: boolean; expiresAt?: Date }> {
  const challenge = await tx.otpChallenge.findFirst({
    where: {
      orderId,
      purpose: 'DELIVERY_HANDOFF',
      status: 'ACTIVE',
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!challenge) return { extended: false };

  const remainingMs = new Date(challenge.expiresAt).getTime() - now.getTime();
  if (remainingMs > 30 * 60_000) {
    return { extended: false, expiresAt: challenge.expiresAt };
  }

  const nextExpiresAt = new Date(now.getTime() + 120 * 60_000);
  await tx.otpChallenge.update({
    where: { id: challenge.id },
    data: { expiresAt: nextExpiresAt },
  });
  return { extended: true, expiresAt: nextExpiresAt };
}

/**
 * Revokes any active DELIVERY_HANDOFF OTP when an order is cancelled.
 */
export async function revokeOrderDeliveryOtpTx(tx: Tx, orderId: string): Promise<void> {
  await tx.otpChallenge.updateMany({
    where: {
      orderId,
      purpose: 'DELIVERY_HANDOFF',
      status: { in: ['ACTIVE', 'LOCKED'] },
    },
    data: {
      status: 'SUPERSEDED',
    },
  });
}

export async function requestOtpStandalone(params: {
  purpose: OtpPurpose;
  targetPhone: string;
  userId?: string | null;
  orderId?: string | null;
  forceResend?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<IssuedOtpResult> {
  return enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx) => issueOrResendOtpTx(tx, params));
  }).waitPromise;
}
