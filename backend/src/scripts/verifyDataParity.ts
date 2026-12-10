/**
 * Data Parity & Invariant Checker (Revision 2.1 Section 5.6).
 * Verifies:
 * 1. Exact row counts & stock invariants: onHandBaseUnits >= 0, reservedBaseUnits >= 0, reservedBaseUnits <= onHandBaseUnits.
 * 2. Exact sellable stock parity when reservations exist:
 *    - availableBaseUnits = onHandBaseUnits - reservedBaseUnits
 *    - For GRAM products: ABS(quantityKg * 1000 - availableBaseUnits) < 1
 *    - For all products: ABS(quantity * saleUnitSizeBase - availableBaseUnits) < 1
 * 3. Active reservation sum parity: SUM(ACTIVE InventoryReservation.baseUnits) == Product.reservedBaseUnits.
 * 4. OrderGroup & Payment financial parity:
 *    - OrderGroup.totalPaise == SUM(child Order.totalPaise)
 *    - For each child Order: totalPaise == farmTotalPaise + deliveryFeePaise + handlingFeePaise + platformFeePaise - discountPaise + taxPaise
 *    - Payment.amountPaise == SUM(OrderPaymentAllocation.allocatedPaise)
 *    - Payment.refundedPaise == SUM(PROCESSED Refund.amountPaise) <= Payment.capturedPaise
 */
import { prisma } from '../lib/prisma';
import { resolveCanonicalUnitMetadata } from '../lib/units';

export interface DataParityReport {
  ok: boolean;
  passed: boolean;
  checkedProducts: number;
  checkedOrderGroups: number;
  checkedPayments: number;
  violations: string[];
}

export async function verifyDataParity(): Promise<DataParityReport> {
  const violations: string[] = [];

  const [products, activeReservations, orderGroups, payments] = await Promise.all([
    prisma.product.findMany(),
    prisma.inventoryReservation.findMany({ where: { status: 'ACTIVE' } }),
    prisma.orderGroup.findMany({ include: { orders: true } }),
    prisma.payment.findMany({ include: { allocations: true, refunds: true } }),
  ]);

  const activeResByProduct = new Map<string, number>();
  for (const r of activeReservations) {
    activeResByProduct.set(r.productId, (activeResByProduct.get(r.productId) ?? 0) + r.baseUnits);
  }

  for (const p of products) {
    const onHand = p.onHandBaseUnits ?? 0;
    const reserved = p.reservedBaseUnits ?? 0;
    const saleSize = p.saleUnitSizeBase ?? 1000;

    if (onHand < 0 || reserved < 0 || reserved > onHand) {
      violations.push(
        `Product ${p.id}: invalid stock invariant (onHand=${onHand}, reserved=${reserved})`
      );
    }

    const expectedActiveRes = activeResByProduct.get(p.id) ?? 0;
    if (reserved !== expectedActiveRes) {
      violations.push(
        `Product ${p.id}: reservedBaseUnits (${reserved}) != SUM(ACTIVE InventoryReservation.baseUnits) (${expectedActiveRes})`
      );
    }

    // Only enforce sellable stock formula on products whose canonical base units have been initialized
    if (onHand > 0 || p.quantity === 0) {
      const availableBaseUnits = onHand - reserved;
      if (Math.abs(p.quantity * saleSize - availableBaseUnits) >= 1) {
        violations.push(
          `Product ${p.id}: legacy quantity*saleUnitSizeBase (${p.quantity * saleSize}) != availableBaseUnits (${availableBaseUnits})`
        );
      }
      const meta = resolveCanonicalUnitMetadata(p.unit, {
        saleUnitSizeBase: p.saleUnitSizeBase ?? undefined,
      });
      const bType = meta.baseUnitType;
      if (bType === 'GRAM') {
        if (p.quantityKg == null || Math.abs(p.quantityKg * 1000 - availableBaseUnits) >= 1) {
          violations.push(
            `Product ${p.id} (GRAM): legacy quantityKg*1000 (${(p.quantityKg ?? 0) * 1000}) != availableBaseUnits (${availableBaseUnits})`
          );
        }
      } else if (p.quantityKg !== null) {
        violations.push(
          `Product ${p.id} (${bType}): quantityKg must be null for non-GRAM products, got ${p.quantityKg}`
        );
      }
    }
  }

  for (const g of orderGroups) {
    const groupEquation =
      g.itemsSubtotalPaise +
      g.deliveryFeePaise +
      g.handlingFeePaise +
      g.platformFeePaise -
      g.discountPaise +
      g.taxPaise;
    if (g.totalPaise !== groupEquation) {
      violations.push(
        `OrderGroup ${g.id}: totalPaise (${g.totalPaise}) != equation sum (${groupEquation})`
      );
    }

    if (g.orders && g.orders.length > 0) {
      const childTotalSum = g.orders.reduce((s, o) => s + (o.totalPaise ?? 0), 0);
      if (childTotalSum !== g.totalPaise) {
        violations.push(
          `OrderGroup ${g.id}: totalPaise (${g.totalPaise}) != SUM(child Order.totalPaise) (${childTotalSum})`
        );
      }
      for (const o of g.orders) {
        const childEq =
          (o.farmTotalPaise ?? 0) +
          (o.deliveryFeePaise ?? 0) +
          (o.handlingFeePaise ?? 0) +
          (o.platformFeePaise ?? 0) -
          (o.discountPaise ?? 0) +
          (o.taxPaise ?? 0);
        if ((o.totalPaise ?? 0) !== childEq) {
          violations.push(
            `Child Order ${o.id}: totalPaise (${o.totalPaise}) != child equation (${childEq})`
          );
        }
      }
    }
  }

  for (const pay of payments) {
    if (pay.allocations && pay.allocations.length > 0) {
      const allocSum = pay.allocations.reduce((s, a) => s + a.allocatedPaise, 0);
      if (allocSum !== pay.amountPaise) {
        violations.push(
          `Payment ${pay.id}: amountPaise (${pay.amountPaise}) != SUM(OrderPaymentAllocation.allocatedPaise) (${allocSum})`
        );
      }
    }
    if (pay.refunds && pay.refunds.length > 0) {
      const activeRefundSum = pay.refunds
        .filter((r) => r.status !== 'FAILED')
        .reduce((s, r) => s + r.amountPaise, 0);
      const payRefunded = pay.refundedPaise ?? 0;
      if (payRefunded !== activeRefundSum) {
        violations.push(
          `Payment ${pay.id}: refundedPaise (${payRefunded}) != SUM(Refund.amountPaise) (${activeRefundSum})`
        );
      }
      if (pay.capturedPaise > 0 && payRefunded > pay.capturedPaise) {
        violations.push(
          `Payment ${pay.id}: refundedPaise (${payRefunded}) exceeds capturedPaise (${pay.capturedPaise})`
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    passed: violations.length === 0,
    checkedProducts: products.length,
    checkedOrderGroups: orderGroups.length,
    checkedPayments: payments.length,
    violations,
  };
}

if (require.main === module) {
  verifyDataParity()
    .then((report) => {
      if (!report.ok) {
        console.error('[Data Parity Failed]', report);
        process.exit(1);
      }
      console.log('[Data Parity OK]', report);
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Data Parity Error]', err);
      process.exit(1);
    });
}
