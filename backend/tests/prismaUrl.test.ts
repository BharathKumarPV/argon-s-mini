import { describe, expect, it } from 'vitest';
import { isDatabaseUnavailableError, normalizeDatabaseUrl } from '../src/lib/prisma';

describe('normalizeDatabaseUrl', () => {
  it('adds Neon pooler, SSL, and timeout parameters to remote Postgres URLs', () => {
    const raw =
      'postgresql://user:pass@ep-patient-bird-bid07da3-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb';
    const normalized = new URL(normalizeDatabaseUrl(raw));

    expect(normalized.searchParams.get('sslmode')).toBe('require');
    expect(normalized.searchParams.get('connect_timeout')).toBe('15');
    expect(normalized.searchParams.get('pool_timeout')).toBe('15');
    expect(normalized.searchParams.get('pgbouncer')).toBe('true');
  });

  it('preserves explicit query params on Postgres URLs', () => {
    const raw =
      'postgresql://user:pass@ep-demo-pooler.aws.neon.tech/neondb?sslmode=verify-full&connect_timeout=30&pgbouncer=false';
    const normalized = new URL(normalizeDatabaseUrl(raw));

    expect(normalized.searchParams.get('sslmode')).toBe('verify-full');
    expect(normalized.searchParams.get('connect_timeout')).toBe('30');
    expect(normalized.searchParams.get('pool_timeout')).toBe('15');
    expect(normalized.searchParams.get('pgbouncer')).toBe('false');
  });

  it('does not force SSL on localhost Postgres URLs', () => {
    const raw = 'postgresql://postgres:postgres@localhost:5432/kisanconnect';
    const normalized = new URL(normalizeDatabaseUrl(raw));

    expect(normalized.searchParams.get('sslmode')).toBeNull();
    expect(normalized.searchParams.get('pgbouncer')).toBeNull();
    expect(normalized.searchParams.get('connect_timeout')).toBe('15');
  });

  it('leaves SQLite URLs unchanged and falls back to tmp SQLite when empty', () => {
    expect(normalizeDatabaseUrl('file:./dev.db')).toBe('file:./dev.db');
    expect(normalizeDatabaseUrl('')).toMatch(/^file:.*kisanconnect-dev\.db$/);
    expect(normalizeDatabaseUrl(undefined)).toMatch(/^file:.*kisanconnect-dev\.db$/);
  });
});

describe('isDatabaseUnavailableError', () => {
  it('detects Prisma connectivity error codes and initialization errors', () => {
    expect(isDatabaseUnavailableError({ code: 'P1001', message: 'Cannot reach DB' })).toBe(true);
    expect(isDatabaseUnavailableError({ code: 'P1002', message: 'Timed out' })).toBe(true);
    expect(
      isDatabaseUnavailableError({
        name: 'PrismaClientInitializationError',
        message: "Can't reach database server at host:5432",
      })
    ).toBe(true);
    expect(isDatabaseUnavailableError(new Error("Can't reach database server"))).toBe(true);
  });

  it('returns false for unrelated application errors', () => {
    expect(isDatabaseUnavailableError(new Error('Validation failed'))).toBe(false);
    expect(isDatabaseUnavailableError({ code: 'P2002', message: 'Unique constraint' })).toBe(false);
    expect(isDatabaseUnavailableError(null)).toBe(false);
  });
});
