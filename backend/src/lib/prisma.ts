import os from 'os';
import path from 'path';
import { PrismaClient } from '@prisma/client';

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined;
}

if (!process.env.DATABASE_URL) {
  const defaultTmpDb = path.join(os.tmpdir(), 'kisanconnect-dev.db').replace(/\\/g, '/');
  process.env.DATABASE_URL = `file:${defaultTmpDb}`;
}

export const prisma =
  global.__prisma ??
  new PrismaClient({
    log: process.env.PRISMA_VERBOSE_LOGS === 'true' ? ['error', 'warn'] : [],
  });

if (process.env.NODE_ENV !== 'production') {
  global.__prisma = prisma;
}
