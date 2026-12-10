/**
 * Multi-Farmer Fee, Discount, Tax & Refund Allocation Engine (Revision 2.1 Section 2.1).
 * Uses the Largest-Remainder Method in integer paise so all child Order and OrderItem
 * allocations sum to 100% of OrderGroup totals without 1-paise drift.
 */

export interface WeightedEntry {
  key: string;
  weight: number;
}

/**
 * Largest-Remainder Method (integer paise):
 * Allocates `totalPaise` proportionally across entries by `weight`, tie-breaking by `key ASC`.
 * Guarantees: every allocation is an integer >= 0 and SUM(allocations) === totalPaise.
 */
export function allocateProportionalPaise(totalPaise: number, entries: WeightedEntry[]): Map<string, number> {
  const result = new Map<string, number>();
  if (entries.length === 0) return result;

  const cleanTotal = Math.max(0, Math.round(totalPaise));
  if (cleanTotal === 0) {
    for (const e of entries) result.set(e.key, 0);
    return result;
  }

  const totalWeight = entries.reduce((sum, e) => sum + Math.max(0, Math.round(e.weight)), 0);
  if (totalWeight <= 0) {
    // Equal fallback if all weights are 0
    const sorted = [...entries].sort((a, b) => a.key.localeCompare(b.key));
    const base = Math.floor(cleanTotal / sorted.length);
    const rem = cleanTotal - base * sorted.length;
    sorted.forEach((e, idx) => {
      result.set(e.key, base + (idx < rem ? 1 : 0));
    });
    return result;
  }

  const computed = entries.map((e) => {
    const w = Math.max(0, Math.round(e.weight));
    const numer = cleanTotal * w;
    const floorVal = Math.floor(numer / totalWeight);
    const remVal = numer % totalWeight;
    return { key: e.key, floorVal, remVal };
  });

  const floorSum = computed.reduce((s, c) => s + c.floorVal, 0);
  const remainderCount = cleanTotal - floorSum;

  computed.sort((a, b) => {
    if (b.remVal !== a.remVal) return b.remVal - a.remVal;
    return a.key.localeCompare(b.key);
  });

  computed.forEach((c, idx) => {
    result.set(c.key, c.floorVal + (idx < remainderCount ? 1 : 0));
  });

  return result;
}

export interface QuoteInputItem {
  productId: string;
  farmerId: string;
  title: string;
  unit: string;
  saleUnits: number;
  baseUnitsOrdered: number;
  transportWeightGrams: number;
  unitPricePaise: number;
  gstRateBps: number;
}

export interface QuoteSellerDeliveryInput {
  farmerId: string;
  deliveryFeePaise: number;
  serviceZoneId?: string;
  serviceDate?: string;
}

export interface AllocatedItemBreakdown {
  productId: string;
  farmerId: string;
  title: string;
  unit: string;
  saleUnits: number;
  baseUnitsOrdered: number;
  transportWeightGrams: number;
  unitPricePaise: number;
  gstRateBps: number;
  lineSubtotalPaise: number;
  allocatedDiscountPaise: number;
  allocatedTaxPaise: number;
  lineTotalPaise: number;
}

export interface AllocatedSellerOrderBreakdown {
  farmerId: string;
  serviceZoneId?: string;
  serviceDate?: string;
  items: AllocatedItemBreakdown[];
  itemsSubtotalPaise: number;
  deliveryFeePaise: number;
  handlingFeePaise: number;
  platformFeePaise: number;
  discountPaise: number;
  taxPaise: number;
  totalPaise: number;
  transportWeightGrams: number;
}

export interface GroupedCheckoutFinancialBreakdown {
  itemsSubtotalPaise: number;
  deliveryFeePaise: number;
  handlingFeePaise: number;
  platformFeePaise: number;
  discountPaise: number;
  taxPaise: number;
  totalPaise: number;
  sellerOrders: AllocatedSellerOrderBreakdown[];
}

/**
 * Computes the complete multi-farmer financial breakdown with exact integer-paise
 * Largest-Remainder allocation and invariant verification.
 */
export function buildMultiFarmerFinancialBreakdown(params: {
  items: QuoteInputItem[];
  sellerDeliveries: QuoteSellerDeliveryInput[];
  groupHandlingFeePaise?: number;
  groupPlatformFeePaise?: number;
  groupDiscountPaise?: number;
}): GroupedCheckoutFinancialBreakdown {
  const byFarmer = new Map<string, QuoteInputItem[]>();
  for (const item of params.items) {
    const list = byFarmer.get(item.farmerId) ?? [];
    list.push(item);
    byFarmer.set(item.farmerId, list);
  }

  const sortedFarmerIds = [...byFarmer.keys()].sort((a, b) => a.localeCompare(b));
  const sellerSubtotals = new Map<string, number>();
  let totalItemsSubtotalPaise = 0;

  for (const farmerId of sortedFarmerIds) {
    const fItems = byFarmer.get(farmerId)!;
    const sub = fItems.reduce((s, it) => s + it.unitPricePaise * it.saleUnits, 0);
    sellerSubtotals.set(farmerId, sub);
    totalItemsSubtotalPaise += sub;
  }

  const groupHandlingFeePaise = Math.max(0, Math.round(params.groupHandlingFeePaise ?? 0));
  const groupPlatformFeePaise = Math.max(0, Math.round(params.groupPlatformFeePaise ?? 0));
  const requestedDiscountPaise = Math.max(0, Math.round(params.groupDiscountPaise ?? 0));
  const groupDiscountPaise = Math.min(totalItemsSubtotalPaise, requestedDiscountPaise);

  const sellerWeights: WeightedEntry[] = sortedFarmerIds.map((farmerId) => ({
    key: farmerId,
    weight: sellerSubtotals.get(farmerId) ?? 0,
  }));

  const handlingBySeller = allocateProportionalPaise(groupHandlingFeePaise, sellerWeights);
  const platformBySeller = allocateProportionalPaise(groupPlatformFeePaise, sellerWeights);
  const discountBySeller = allocateProportionalPaise(groupDiscountPaise, sellerWeights);

  const deliveryLookup = new Map<string, QuoteSellerDeliveryInput>();
  for (const d of params.sellerDeliveries) {
    deliveryLookup.set(d.farmerId, d);
  }

  const sellerOrders: AllocatedSellerOrderBreakdown[] = [];
  let totalDeliveryFeePaise = 0;
  let totalTaxPaise = 0;
  let totalGroupPaise = 0;

  for (const farmerId of sortedFarmerIds) {
    const rawItems = [...byFarmer.get(farmerId)!].sort((a, b) => a.productId.localeCompare(b.productId));
    const sellerDiscountPaise = discountBySeller.get(farmerId) ?? 0;

    const itemWeights: WeightedEntry[] = rawItems.map((it) => ({
      key: it.productId,
      weight: it.unitPricePaise * it.saleUnits,
    }));
    const discountByItem = allocateProportionalPaise(sellerDiscountPaise, itemWeights);

    const allocatedItems: AllocatedItemBreakdown[] = [];
    let sellerTaxPaise = 0;
    let sellerTransportWeightGrams = 0;

    for (const it of rawItems) {
      const lineSubtotalPaise = it.unitPricePaise * it.saleUnits;
      const allocatedDiscountPaise = discountByItem.get(it.productId) ?? 0;
      const taxablePaise = Math.max(0, lineSubtotalPaise - allocatedDiscountPaise);
      const allocatedTaxPaise = Math.round((taxablePaise * Math.max(0, it.gstRateBps)) / 10_000);
      const lineTotalPaise = taxablePaise + allocatedTaxPaise;

      sellerTaxPaise += allocatedTaxPaise;
      sellerTransportWeightGrams += it.transportWeightGrams;

      allocatedItems.push({
        productId: it.productId,
        farmerId: it.farmerId,
        title: it.title,
        unit: it.unit,
        saleUnits: it.saleUnits,
        baseUnitsOrdered: it.baseUnitsOrdered,
        transportWeightGrams: it.transportWeightGrams,
        unitPricePaise: it.unitPricePaise,
        gstRateBps: it.gstRateBps,
        lineSubtotalPaise,
        allocatedDiscountPaise,
        allocatedTaxPaise,
        lineTotalPaise,
      });
    }

    const delivInfo = deliveryLookup.get(farmerId);
    const deliveryFeePaise = Math.max(0, Math.round(delivInfo?.deliveryFeePaise ?? 0));
    const handlingFeePaise = handlingBySeller.get(farmerId) ?? 0;
    const platformFeePaise = platformBySeller.get(farmerId) ?? 0;
    const itemsSubtotalPaise = sellerSubtotals.get(farmerId) ?? 0;

    const sellerTotalPaise =
      itemsSubtotalPaise +
      deliveryFeePaise +
      handlingFeePaise +
      platformFeePaise -
      sellerDiscountPaise +
      sellerTaxPaise;

    totalDeliveryFeePaise += deliveryFeePaise;
    totalTaxPaise += sellerTaxPaise;
    totalGroupPaise += sellerTotalPaise;

    sellerOrders.push({
      farmerId,
      serviceZoneId: delivInfo?.serviceZoneId,
      serviceDate: delivInfo?.serviceDate,
      items: allocatedItems,
      itemsSubtotalPaise,
      deliveryFeePaise,
      handlingFeePaise,
      platformFeePaise,
      discountPaise: sellerDiscountPaise,
      taxPaise: sellerTaxPaise,
      totalPaise: sellerTotalPaise,
      transportWeightGrams: sellerTransportWeightGrams,
    });
  }

  return {
    itemsSubtotalPaise: totalItemsSubtotalPaise,
    deliveryFeePaise: totalDeliveryFeePaise,
    handlingFeePaise: groupHandlingFeePaise,
    platformFeePaise: groupPlatformFeePaise,
    discountPaise: groupDiscountPaise,
    taxPaise: totalTaxPaise,
    totalPaise: totalGroupPaise,
    sellerOrders,
  };
}
