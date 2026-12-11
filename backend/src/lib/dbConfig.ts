import os from 'os';
import path from 'path';

export function normalizeDatabaseUrl(rawUrl?: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    const defaultTmpDb = path.join(os.tmpdir(), 'kisanconnect-dev.db').replace(/\\/g, '/');
    return `file:${defaultTmpDb}`;
  }

  if (trimmed.startsWith('postgres://') || trimmed.startsWith('postgresql://')) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';

      if (!isLocal && !parsed.searchParams.has('sslmode')) {
        parsed.searchParams.set('sslmode', 'require');
      }
      if (!parsed.searchParams.has('connect_timeout')) {
        parsed.searchParams.set('connect_timeout', '15');
      }
      if (!parsed.searchParams.has('pool_timeout')) {
        parsed.searchParams.set('pool_timeout', '15');
      }
      if (host.includes('-pooler') && !parsed.searchParams.has('pgbouncer')) {
        parsed.searchParams.set('pgbouncer', 'true');
      }
      return parsed.toString();
    } catch {
      return trimmed;
    }
  }

  return trimmed;
}

export function isDatabaseUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const name = typeof e.name === 'string' ? e.name : '';
  const message = typeof e.message === 'string' ? e.message : '';

  return (
    code === 'P1001' ||
    code === 'P1002' ||
    code === 'P1008' ||
    code === 'P1017' ||
    name === 'PrismaClientInitializationError' ||
    /can't reach database server|timed out fetching a new connection/i.test(message)
  );
}
