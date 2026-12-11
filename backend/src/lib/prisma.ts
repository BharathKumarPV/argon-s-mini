import { PrismaClient } from '@prisma/client';
import { isDatabaseUnavailableError, normalizeDatabaseUrl } from './dbConfig';

export { isDatabaseUnavailableError, normalizeDatabaseUrl };

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined;
}

const normalizedUrl = normalizeDatabaseUrl(process.env.DATABASE_URL);
process.env.DATABASE_URL = normalizedUrl;

if (
  (normalizedUrl.startsWith('postgres://') || normalizedUrl.startsWith('postgresql://')) &&
  !(process.env.DIRECT_URL ?? '').trim()
) {
  process.env.DIRECT_URL = normalizedUrl;
}

export const prisma =
  global.__prisma ??
  new PrismaClient({
    log: process.env.PRISMA_VERBOSE_LOGS === 'true' ? ['error', 'warn'] : [],
  });

// Cache PrismaClient across both dev HMR and warm Vercel/Lambda serverless invocations
global.__prisma = prisma;
