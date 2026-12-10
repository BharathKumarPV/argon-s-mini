import fs from 'node:fs';
import path from 'node:path';

/**
 * Verifies that prisma/schema.prisma, prisma/sqlite/schema.prisma, and prisma/postgres/schema.prisma
 * declare identical model names, fields, defaults, relations, and indexes (differing only in datasource provider).
 */
function normalizeSchema(content: string): string {
  return content
    .replace(/\r\n/g, '\n')
    .replace(/\/\/.*$/gm, '')
    .replace(/provider\s*=\s*"(sqlite|postgresql)"/g, 'provider = "<PROVIDER>"')
    .replace(/directUrl\s*=\s*env\("DIRECT_URL"\)/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

export function verifySchemaParity(): { ok: boolean; reason?: string } {
  const backendRoot = path.resolve(__dirname, '..');
  const rootSchemaPath = path.join(backendRoot, 'prisma', 'schema.prisma');
  const sqliteSchemaPath = path.join(backendRoot, 'prisma', 'sqlite', 'schema.prisma');
  const pgSchemaPath = path.join(backendRoot, 'prisma', 'postgres', 'schema.prisma');

  for (const p of [rootSchemaPath, sqliteSchemaPath, pgSchemaPath]) {
    if (!fs.existsSync(p)) {
      return { ok: false, reason: `Missing schema file: ${p}` };
    }
  }

  const rootNorm = normalizeSchema(fs.readFileSync(rootSchemaPath, 'utf8'));
  const sqliteNorm = normalizeSchema(fs.readFileSync(sqliteSchemaPath, 'utf8'));
  const pgNorm = normalizeSchema(fs.readFileSync(pgSchemaPath, 'utf8'));

  if (rootNorm !== sqliteNorm) {
    return { ok: false, reason: 'prisma/schema.prisma and prisma/sqlite/schema.prisma have diverged' };
  }
  if (sqliteNorm !== pgNorm) {
    return { ok: false, reason: 'prisma/sqlite/schema.prisma and prisma/postgres/schema.prisma have diverged' };
  }

  return { ok: true };
}

if (require.main === module) {
  const res = verifySchemaParity();
  if (!res.ok) {
    console.error(`[Schema Parity Failed] ${res.reason}`);
    process.exit(1);
  }
  console.log('[Schema Parity OK] SQLite and PostgreSQL Prisma schemas are in 100% parity.');
}
