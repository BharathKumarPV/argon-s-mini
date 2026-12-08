import fs from 'node:fs';
import path from 'node:path';

/**
 * Returns true when `DATABASE_URL` points to a persistent PostgreSQL database
 * (`postgres://` or `postgresql://`), which is recommended on Vercel so live
 * delivery tracking pings, orders, and payments persist across serverless containers.
 */
export function isPostgresDatabase(url = process.env.DATABASE_URL): boolean {
  const trimmed = (url ?? '').trim();
  return (
    trimmed.startsWith('postgres://') ||
    trimmed.startsWith('postgresql://') ||
    trimmed.startsWith('prisma+postgres://')
  );
}

/**
 * Prepares a writable SQLite copy in `/tmp/kisanconnect.db` on Vercel serverless
 * whenever Postgres (`postgres://` / `postgresql://`) is not configured.
 * Note: `/tmp/kisanconnect.db` is per-container ephemeral storage; configure a
 * PostgreSQL `DATABASE_URL` in Vercel environment variables for multi-container
 * real-time rider tracking persistence.
 */
export function prepareVercelDatabase(): void {
  const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
  if (!isServerless) return;

  if (isPostgresDatabase(process.env.DATABASE_URL)) {
    return;
  }

  const tmpDb = '/tmp/kisanconnect.db';
  if (!fs.existsSync(tmpDb)) {
    const candidates = [
      path.join(process.cwd(), 'backend', 'prisma', 'vercel-seed.db'),
      path.join(__dirname, '..', 'backend', 'prisma', 'vercel-seed.db'),
      path.join(process.cwd(), 'backend', 'database', 'kisanconnect.db'),
      path.join(__dirname, '..', 'backend', 'database', 'kisanconnect.db'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        fs.copyFileSync(candidate, tmpDb);
        break;
      }
    }
  }

  process.env.DATABASE_URL = `file:${tmpDb}`;
}

prepareVercelDatabase();
