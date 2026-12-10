/**
 * Durable Outbox Worker with Atomic Lease Claiming, Monotonic Fencing Tokens (`fenceToken`),
 * Stale-Worker Protection, Razorpay `X-Refund-Idempotency` Header Enforcement, and At-Least-Once MSG91 SMS.
 */
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma';
import { getPaymentGatewayConfig } from '../config/env';
import { enqueueSqliteWrite } from '../lib/sqliteQueue';
import type { Db } from '../lib/dbTypes';

type Tx = Db;

export const OUTBOX_LEASE_DURATION_MS = 90_000; // 90 seconds, > 30s external HTTP timeout

export interface OutboxHttpTransportRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

export interface OutboxHttpTransportResponse {
  ok: boolean;
  status: number;
  json: () => Promise<Record<string, unknown>>;
}

export type OutboxHttpTransport = (req: OutboxHttpTransportRequest) => Promise<OutboxHttpTransportResponse>;

let customOutboxTransport: OutboxHttpTransport | null = null;

export function setOutboxHttpTransport(fn: OutboxHttpTransport | null): void {
  customOutboxTransport = fn;
}

async function defaultOutboxTransport(req: OutboxHttpTransportRequest): Promise<OutboxHttpTransportResponse> {
  const resp = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
  });
  return {
    ok: resp.ok,
    status: resp.status,
    json: async () => (await resp.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

export interface EnqueueOutboxJobInput {
  jobType: 'RAZORPAY_REFUND' | 'SEND_SMS_OTP' | 'SEND_ORDER_NOTIFICATION' | 'SYNC_SEARCH';
  dedupeKey: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
}

export async function enqueueOutboxJobTx(tx: Tx, input: EnqueueOutboxJobInput) {
  const existing = await tx.outboxJob.findUnique({
    where: { dedupeKey: input.dedupeKey },
  });
  if (existing) return existing;

  return tx.outboxJob.create({
    data: {
      jobType: input.jobType,
      dedupeKey: input.dedupeKey,
      payloadJson: JSON.stringify(input.payload),
      status: 'PENDING',
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 8,
      nextRunAt: new Date(),
      fenceToken: 0,
    },
  });
}

export interface ClaimedOutboxJob {
  id: string;
  jobType: string;
  dedupeKey: string;
  payloadJson: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  fenceToken: number;
  lockedBy: string | null;
  lockedUntil: Date | null;
}

/**
 * Atomically claims up to `batchSize` eligible OutboxJob records (either PENDING with nextRunAt <= now,
 * or PROCESSING whose 90-second lease has expired: lockedUntil < now), incrementing `fenceToken` on claim.
 */
export async function claimOutboxBatch(workerId: string, batchSize = 10, now = new Date()): Promise<ClaimedOutboxJob[]> {
  return enqueueSqliteWrite(async () => {
    return prisma.$transaction(async (tx) => {
      const candidates = await tx.outboxJob.findMany({
        where: {
          OR: [
            { status: 'PENDING', nextRunAt: { lte: now } },
            { status: 'PROCESSING', lockedUntil: { lt: now } },
          ],
        },
        orderBy: { nextRunAt: 'asc' },
        take: batchSize,
      });

      const claimed: ClaimedOutboxJob[] = [];
      const leaseUntil = new Date(now.getTime() + OUTBOX_LEASE_DURATION_MS);

      for (const c of candidates) {
        const expectedFence = c.fenceToken ?? 0;
        const nextFence = expectedFence + 1;
        const cas = await tx.outboxJob.updateMany({
          where: {
            id: c.id,
            fenceToken: expectedFence,
          },
          data: {
            status: 'PROCESSING',
            lockedAt: now,
            lockedUntil: leaseUntil,
            lockedBy: workerId,
            attempts: (c.attempts ?? 0) + 1,
            fenceToken: nextFence,
          },
        });
        if (cas.count === 1) {
          claimed.push({
            id: c.id,
            jobType: c.jobType,
            dedupeKey: c.dedupeKey,
            payloadJson: c.payloadJson,
            status: 'PROCESSING',
            attempts: (c.attempts ?? 0) + 1,
            maxAttempts: c.maxAttempts ?? 8,
            fenceToken: nextFence,
            lockedBy: workerId,
            lockedUntil: leaseUntil,
          });
        }
      }
      return claimed;
    });
  }).waitPromise;
}

/**
 * Completes a claimed OutboxJob ONLY if its `fenceToken` still matches the claiming worker's token.
 * Returns `false` if a newer worker already reclaimed the expired lease (`stale_worker_fenced`).
 */
export async function completeOutboxJobWithFence(
  jobId: string,
  expectedFenceToken: number
): Promise<{ ok: boolean; fenced: boolean }> {
  return enqueueSqliteWrite(async () => {
    const cas = await prisma.outboxJob.updateMany({
      where: {
        id: jobId,
        status: 'PROCESSING',
        fenceToken: expectedFenceToken,
      },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        lockedUntil: null,
      },
    });
    return { ok: cas.count === 1, fenced: cas.count === 0 };
  }).waitPromise;
}

export async function failOutboxJobWithFence(
  job: Pick<ClaimedOutboxJob, 'id' | 'attempts' | 'maxAttempts' | 'fenceToken'>,
  errorMessage: string
): Promise<{ status: 'PENDING' | 'DEAD_LETTER' | 'FENCED' }> {
  return enqueueSqliteWrite(async () => {
    const isDead = job.attempts >= job.maxAttempts;
    const backoffMs = Math.min(3600_000, Math.pow(2, Math.max(0, job.attempts - 1)) * 5000);
    const nextRunAt = new Date(Date.now() + backoffMs);
    const targetStatus: 'PENDING' | 'DEAD_LETTER' = isDead ? 'DEAD_LETTER' : 'PENDING';

    const cas = await prisma.outboxJob.updateMany({
      where: {
        id: job.id,
        status: 'PROCESSING',
        fenceToken: job.fenceToken,
      },
      data: {
        status: targetStatus,
        nextRunAt,
        lockedUntil: null,
        lastError: errorMessage.slice(0, 500),
      },
    });
    if (cas.count === 0) return { status: 'FENCED' as const };
    return { status: targetStatus };
  }).waitPromise;
}

/**
 * Executes a single claimed OutboxJob outside any DB transaction, then commits the outcome
 * guarded by `job.fenceToken`.
 */
export async function executeClaimedOutboxJob(
  job: ClaimedOutboxJob,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ status: 'COMPLETED' | 'PENDING' | 'DEAD_LETTER' | 'FENCED'; gatewayRefundId?: string }> {
  const transport = customOutboxTransport ?? defaultOutboxTransport;
  try {
    const payload = JSON.parse(job.payloadJson) as Record<string, unknown>;

    if (job.jobType === 'RAZORPAY_REFUND') {
      const refundId = String(payload.refundId ?? '');
      const refund = await prisma.refund.findUnique({
        where: { id: refundId },
        include: { payment: true },
      });
      if (!refund) {
        await completeOutboxJobWithFence(job.id, job.fenceToken);
        return { status: 'COMPLETED' };
      }
      if (refund.status === 'PROCESSED' && refund.gatewayRefundId) {
        await completeOutboxJobWithFence(job.id, job.fenceToken);
        return { status: 'COMPLETED', gatewayRefundId: refund.gatewayRefundId };
      }

      const cfg = getPaymentGatewayConfig(env);
      const gatewayPaymentId =
        String(payload.gatewayPaymentId ?? '') ||
        refund.payment?.gatewayPaymentId ||
        `kc_pay_${refund.paymentId}`;

      let gatewayRefundId: string;
      if (cfg.provider === 'RAZORPAY' || customOutboxTransport !== null) {
        const auth = Buffer.from(`${cfg.keyId}:${cfg.secret}`).toString('base64');
        // CRITICAL (Review Item #5): Reuse exact persisted refund.idempotencyKey in X-Refund-Idempotency header
        // and exact persisted refund.requestPayloadJson byte-for-byte on every retry.
        const resp = await transport({
          url: `https://api.razorpay.com/v1/payments/${encodeURIComponent(gatewayPaymentId)}/refund`,
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
            'X-Refund-Idempotency': refund.idempotencyKey,
          },
          body: refund.requestPayloadJson,
        });
        if (!resp.ok) {
          throw new Error(`Razorpay refund API returned HTTP ${resp.status}`);
        }
        const body = await resp.json();
        gatewayRefundId = String(body.id ?? `rfnd_${crypto.createHash('sha256').update(refund.idempotencyKey).digest('hex').slice(0, 14)}`);
      } else {
        gatewayRefundId = `kc_rfnd_${crypto.createHash('sha256').update(refund.idempotencyKey).digest('hex').slice(0, 14)}`;
      }

      // Guard DB update with fenceToken so a stale worker cannot clobber a newer worker
      const completed = await enqueueSqliteWrite(async () => {
        return prisma.$transaction(async (tx) => {
          const fenceCas = await tx.outboxJob.updateMany({
            where: {
              id: job.id,
              status: 'PROCESSING',
              fenceToken: job.fenceToken,
            },
            data: {
              status: 'COMPLETED',
              completedAt: new Date(),
              lockedUntil: null,
            },
          });
          if (fenceCas.count !== 1) return { fenced: true };

          await tx.refund.updateMany({
            where: { id: refund.id, status: { not: 'PROCESSED' } },
            data: {
              status: 'PROCESSED',
              gatewayRefundId,
              processedAt: new Date(),
            },
          });
          return { fenced: false };
        });
      }).waitPromise;

      if (completed.fenced) return { status: 'FENCED' };
      return { status: 'COMPLETED', gatewayRefundId };
    }

    if (job.jobType === 'SEND_SMS_OTP' || job.jobType === 'SEND_ORDER_NOTIFICATION') {
      const recipient = String(payload.recipient ?? payload.targetPhone ?? '');
      const templateKey = String(payload.templateKey ?? job.jobType);
      const smsProvider = (env.SMS_PROVIDER ?? 'console').trim().toLowerCase();
      let providerMessageId = `msg_${crypto.randomBytes(6).toString('hex')}`;

      if (smsProvider === 'msg91' && env.MSG91_AUTH_KEY) {
        const resp = await transport({
          url: 'https://control.msg91.com/api/v5/flow/',
          method: 'POST',
          headers: {
            authkey: env.MSG91_AUTH_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            template_id: payload.templateId ?? env.MSG91_OTP_TEMPLATE_ID ?? 'kc_default_tpl',
            short_url: '0',
            recipients: [
              {
                mobiles: recipient.replace(/^\+/, ''),
                ...(payload.variables && typeof payload.variables === 'object' ? (payload.variables as Record<string, unknown>) : {}),
              },
            ],
          }),
        });
        if (!resp.ok) {
          throw new Error(`MSG91 SMS API returned HTTP ${resp.status}`);
        }
        const body = await resp.json();
        if (body.request_id) providerMessageId = String(body.request_id);
      }

      const fenceRes = await completeOutboxJobWithFence(job.id, job.fenceToken);
      if (fenceRes.fenced) return { status: 'FENCED' };

      await prisma.notificationLog.create({
        data: {
          userId: payload.userId ? String(payload.userId) : null,
          orderId: payload.orderId ? String(payload.orderId) : null,
          channel: 'SMS',
          provider: smsProvider === 'msg91' ? 'MSG91' : 'CONSOLE',
          templateKey,
          recipient,
          status: 'SENT',
          providerMessageId,
        },
      });
      return { status: 'COMPLETED' };
    }

    const fenceRes = await completeOutboxJobWithFence(job.id, job.fenceToken);
    return { status: fenceRes.fenced ? 'FENCED' : 'COMPLETED' };
  } catch (err) {
    const failed = await failOutboxJobWithFence(job, (err as Error).message || 'Outbox execution failed');
    return { status: failed.status };
  }
}

export async function processPendingOutboxJobs(
  workerId = `worker_${process.pid}`,
  batchSize = 10,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ claimed: number; completed: number; failed: number; fenced: number }> {
  const jobs = await claimOutboxBatch(workerId, batchSize);
  let completed = 0;
  let failed = 0;
  let fenced = 0;

  for (const job of jobs) {
    const res = await executeClaimedOutboxJob(job, env);
    if (res.status === 'COMPLETED') completed++;
    else if (res.status === 'FENCED') fenced++;
    else failed++;
  }

  return { claimed: jobs.length, completed, failed, fenced };
}
