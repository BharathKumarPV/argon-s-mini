import { prisma } from '../src/lib/prisma';

/**
 * Executes CREATE INDEX CONCURRENTLY statements OUTSIDE any transaction block on PostgreSQL
 * and adds database-level CHECK constraints for Product and FarmerDailyCapacity invariants.
 */
export const POSTGRES_CONCURRENT_INDEXES_AND_CONSTRAINTS: readonly string[] = [
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_product_active_stock ON "Product" ("isActive", "commodityId", "onHandBaseUnits")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_reservation_expiry ON "InventoryReservation" ("status", "expiresAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_outbox_pending ON "OutboxJob" ("status", "nextRunAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_outbox_lease ON "OutboxJob" ("status", "lockedUntil")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_order_farmer_status ON "Order" ("farmerId", "status", "createdAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_order_buyer_status ON "Order" ("buyerId", "createdAt")`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_capacity_lookup ON "FarmerDailyCapacity" ("farmerId", "serviceZoneId", "serviceDate")`,
  `ALTER TABLE "Product" ADD CONSTRAINT chk_product_stock_valid CHECK ("onHandBaseUnits" >= 0 AND "reservedBaseUnits" >= 0 AND "reservedBaseUnits" <= "onHandBaseUnits" AND "saleUnitSizeBase" > 0 AND "transportWeightGramsPerSaleUnit" > 0) NOT VALID`,
  `ALTER TABLE "Product" VALIDATE CONSTRAINT chk_product_stock_valid`,
  `ALTER TABLE "FarmerDailyCapacity" ADD CONSTRAINT chk_farmer_capacity_valid CHECK ("reservedOrders" >= 0 AND "committedOrders" >= 0 AND ("reservedOrders" + "committedOrders") <= "maxOrders" AND "reservedWeightGrams" >= 0 AND "committedWeightGrams" >= 0 AND ("reservedWeightGrams" + "committedWeightGrams") <= "maxWeightGrams") NOT VALID`,
  `ALTER TABLE "FarmerDailyCapacity" VALIDATE CONSTRAINT chk_farmer_capacity_valid`,
];

export async function applyConcurrentIndexes(): Promise<{ applied: number; skippedSqlite: boolean }> {
  const dbUrl = process.env.DATABASE_URL ?? '';
  if (!dbUrl.startsWith('postgres://') && !dbUrl.startsWith('postgresql://')) {
    return { applied: 0, skippedSqlite: true };
  }
  let applied = 0;
  for (const sql of POSTGRES_CONCURRENT_INDEXES_AND_CONSTRAINTS) {
    await prisma.$executeRawUnsafe(sql);
    applied++;
  }
  return { applied, skippedSqlite: false };
}

if (require.main === module) {
  applyConcurrentIndexes()
    .then((res) => {
      console.log('[Concurrent Indexes]', res);
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Concurrent Indexes Error]', err);
      process.exit(1);
    });
}
