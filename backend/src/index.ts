import dotenv from 'dotenv';
import { execFileSync } from 'child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'path';
import cron from 'node-cron';

dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { EXAMPLE_JWT_SECRETS, resetJwtSecretCache } from './config/env';

// Ensure JWT_SECRET is populated BEFORE importing modules that instantiate routers
function ensureRuntimeJwtSecret(): void {
  const current = process.env.JWT_SECRET;
  if (!current || EXAMPLE_JWT_SECRETS.includes(current) || current.length < 16) {
    process.env.JWT_SECRET = crypto
      .createHmac('sha256', process.env.K_SERVICE || process.env.HOSTNAME || 'kisanconnect-cloudrun-runtime')
      .update('kisanconnect-prod-jwt-secret-v1')
      .digest('hex');
    resetJwtSecretCache();
  }
}
ensureRuntimeJwtSecret();

import { createApp } from './app';
import { ensureFreshLivePrices, syncMandiData } from './services/syncService';
import { checkAndTriggerAlerts } from './services/priceAlertService';
import { dataGovProvider } from './services/dataGovProvider';
import { lockDueBatches } from './services/batching';
import { backfillProducts } from './services/backfill';
import { processPendingOutboxJobs } from './services/outboxService';
import { expireDueInventoryReservations, purgeExpiredTrackingPoints } from './jobs/reservationExpiryJob';
import { trackingHub } from './services/trackingHub';
import { prisma } from './lib/prisma';

const PORT = Number(process.env.PORT || 3000);
const SYNC_INTERVAL_HOURS = parseInt(process.env.SYNC_INTERVAL_HOURS || '6');

async function ensureSchemaReady(): Promise<void> {
  const backendRoot = path.resolve(__dirname, '..');
  let schemaReady = false;
  try {
    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('User', 'OrderGroup', 'FarmerDailyCapacity', 'OutboxJob')"
    );
    schemaReady = Array.isArray(tables) && tables.length >= 4;
  } catch {
    schemaReady = false;
  }

  if (!schemaReady) {
    try {
      const prismaBin = path.resolve(
        backendRoot,
        process.platform === 'win32' ? 'node_modules/.bin/prisma.cmd' : 'node_modules/.bin/prisma'
      );
      execFileSync(prismaBin, ['db', 'push', '--skip-generate', '--accept-data-loss'], {
        cwd: backendRoot,
        env: { ...process.env },
        stdio: 'pipe',
      });
    } catch (err) {
      console.warn('[DB] Schema push warning:', (err as Error).message);
    }
  }
}

async function ensureSeedAndBackfill(): Promise<void> {
  const backendRoot = path.resolve(__dirname, '..');
  try {
    const userCount = await prisma.user.count();
    if (userCount === 0) {
      const compiledSeed = path.resolve(backendRoot, 'dist/seed.js');
      const tsxBin = path.resolve(
        backendRoot,
        process.platform === 'win32' ? 'node_modules/.bin/tsx.cmd' : 'node_modules/.bin/tsx'
      );
      const seedEnv = {
        ...process.env,
        ALLOW_DEMO_SEED_IN_PRODUCTION: process.env.ALLOW_DEMO_SEED_IN_PRODUCTION || 'true',
        SEED_USE_ROLE_DEFAULT_PASSWORDS: process.env.SEED_USE_ROLE_DEFAULT_PASSWORDS || 'true',
        SEED_DEMO_PASSWORD: process.env.SEED_DEMO_PASSWORD || 'farmer123',
      };
      if (fs.existsSync(compiledSeed)) {
        execFileSync(process.execPath, [compiledSeed], {
          cwd: backendRoot,
          env: seedEnv,
          stdio: 'pipe',
        });
      } else {
        execFileSync(tsxBin, ['src/seed.ts'], {
          cwd: backendRoot,
          env: seedEnv,
          stdio: 'pipe',
        });
      }
    }
    const filled = await backfillProducts();
    if (filled > 0) console.log(`[DB] Backfilled canonical base-unit/paise/kg columns on ${filled} product(s)`);
  } catch (err) {
    console.warn('[DB] Seed check warning:', (err as Error).message);
  }
}

async function main() {
  ensureRuntimeJwtSecret();

  let app;
  try {
    app = createApp();
  } catch (err) {
    console.error('[Fatal]', (err as Error).message);
    process.exit(1);
  }

  try {
    await prisma.$connect();
    await ensureSchemaReady();
    console.log('[DB] Connected');

    const httpServer = app.listen(PORT, '0.0.0.0', () => {
      console.log(`[Server] KisanConnect backend running on http://localhost:${PORT}`);
      console.log(`[Server] Health: http://localhost:${PORT}/health`);
      console.log(`[Server] Live Tracking WebSocket ready at ws://localhost:${PORT}/ws/tracking`);
    });
    trackingHub.attachToServer(httpServer);

    await ensureSeedAndBackfill();

    const cronEnabled = process.env.ENABLE_CRON !== 'false';
    if (cronEnabled) {
      cron.schedule('0 * * * *', () => {
        checkAndTriggerAlerts().catch((err) => console.error('[Cron] Alert check failed:', err));
        purgeExpiredTrackingPoints().catch((err) => console.error('[Cron] Tracking purge failed:', err));
      });
      cron.schedule('* * * * *', () => {
        expireDueInventoryReservations().catch((err) => console.error('[Cron] Reservation expiry failed:', err));
        processPendingOutboxJobs().catch((err) => console.error('[Cron] Outbox worker failed:', err));
      });
      cron.schedule('*/5 * * * *', () => {
        lockDueBatches().catch((err) => console.error('[Cron] Batch lock failed:', err));
      });

      if (dataGovProvider.isConfigured()) {
        cron.schedule(`0 */${SYNC_INTERVAL_HOURS} * * *`, () => {
          console.log('[Cron] Starting scheduled mandi data sync...');
          syncMandiData().catch((err) => console.error('[Cron] Sync failed:', err));
        });
        console.log(`[Cron] Mandi sync scheduled every ${SYNC_INTERVAL_HOURS} hours`);
        void prisma.marketPrice
          .count()
          .then((count) => {
            if (count === 0) {
              return ensureFreshLivePrices({ hasExistingRows: false });
            }
            return undefined;
          })
          .catch(() => {});
      }
    } else {
      console.log('[Cron] Scheduled jobs disabled (ENABLE_CRON=false)');
    }

    if (!dataGovProvider.isConfigured()) {
      console.log('[Config] DATA_GOV_API_KEY not set: live sync disabled. Prices shown are seed data.');
    }
  } catch (err) {
    console.error('[Fatal] Failed to start:', err);
    process.exit(1);
  }
}

main();
