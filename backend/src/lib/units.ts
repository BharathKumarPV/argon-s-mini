/**
 * Unit handling. Weight units are normalised to kilograms for mandi comparisons,
 * and every product also maps to canonical integer base units (GRAM | PIECE | MILLILITER)
 * with separated transportWeightGramsPerSaleUnit for logistics capacity checks.
 */

export type UnitKind = 'WEIGHT' | 'COUNT' | 'VOLUME';
export type BaseUnitType = 'GRAM' | 'PIECE' | 'MILLILITER';

const WEIGHT_KG: Record<string, number> = {
  KG: 1,
  KGS: 1,
  KILOGRAM: 1,
  QUINTAL: 100,
  QTL: 100,
  TONNE: 1000,
  TON: 1000,
  MT: 1000,
};

const COUNT_UNITS = new Set(['BOX', 'DOZEN', 'PIECE', 'PC', 'PCS']);
const VOLUME_UNITS = new Set(['LITER', 'LITRE', 'L', 'ML', '500ML', '250ML']);

/** Canonical display names for units we accept. */
export const CANONICAL_UNITS: Record<string, string> = {
  KG: 'KG',
  KGS: 'KG',
  KILOGRAM: 'KG',
  QUINTAL: 'Quintal',
  QTL: 'Quintal',
  TONNE: 'Tonne',
  TON: 'Tonne',
  MT: 'Tonne',
  BOX: 'Box',
  DOZEN: 'Dozen',
  PIECE: 'Piece',
  PC: 'Piece',
  PCS: 'Piece',
  LITER: 'Liter',
  LITRE: 'Liter',
  L: 'Liter',
  ML: '500ml',
  '500ML': '500ml',
  '250ML': '250ml',
};

function key(unit: string): string {
  return String(unit ?? '').trim().toUpperCase();
}

export function canonicalUnit(unit: string): string | null {
  return CANONICAL_UNITS[key(unit)] ?? null;
}

export function unitKind(unit: string): UnitKind | null {
  const k = key(unit);
  if (k in WEIGHT_KG) return 'WEIGHT';
  if (COUNT_UNITS.has(k)) return 'COUNT';
  if (VOLUME_UNITS.has(k)) return 'VOLUME';
  return null;
}

/** kg in one `unit`, or null for count/volume/unknown units. */
export function kgPerUnit(unit: string): number | null {
  const v = WEIGHT_KG[key(unit)];
  return v === undefined ? null : v;
}

export function isWeightUnit(unit: string): boolean {
  return kgPerUnit(unit) !== null;
}

/** Quantity in `unit` -> kg. Null if not a weight unit. */
export function toKg(quantity: number, unit: string): number | null {
  const f = kgPerUnit(unit);
  return f === null ? null : quantity * f;
}

/** kg -> quantity in `unit`. Null if not a weight unit. */
export function fromKg(kg: number, unit: string): number | null {
  const f = kgPerUnit(unit);
  return f === null ? null : kg / f;
}

/** Units a buyer may order a listing in: weight listings accept any weight unit; count/volume listings only their own unit. */
export function supportedOrderUnits(listingUnit: string): string[] {
  if (isWeightUnit(listingUnit)) return ['KG', 'Quintal', 'Tonne'];
  const c = canonicalUnit(listingUnit);
  return c ? [c] : [];
}

export interface PriceComparison {
  comparable: boolean;
  reason?: string;
  listingPricePerKg?: number;
  referencePricePerKg?: number;
  diffPct?: number;
}

/**
 * Compare a listing price (per listing unit) with a mandi price (per mandi unit) on a per-kg basis.
 * Returns comparable=false for Box/Dozen/Piece (or unknown) units.
 */
export function comparePerKg(
  listingPrice: number,
  listingUnit: string,
  mandiPrice: number,
  mandiUnit: string
): PriceComparison {
  const lf = kgPerUnit(listingUnit);
  const mf = kgPerUnit(mandiUnit);
  if (lf === null) {
    return {
      comparable: false,
      reason: `Listing unit "${listingUnit}" has no fixed weight, so it cannot be compared with mandi prices.`,
    };
  }
  if (mf === null) {
    return { comparable: false, reason: `Mandi unit "${mandiUnit}" is not a weight unit.` };
  }
  const listingPricePerKg = listingPrice / lf;
  const referencePricePerKg = mandiPrice / mf;
  if (referencePricePerKg <= 0) return { comparable: false, reason: 'Reference price is zero.' };
  const diffPct = ((listingPricePerKg - referencePricePerKg) / referencePricePerKg) * 100;
  return { comparable: true, listingPricePerKg, referencePricePerKg, diffPct };
}

export interface CanonicalUnitMetadata {
  baseUnitType: BaseUnitType;
  saleUnitSizeBase: number;
  defaultTransportWeightGramsPerSaleUnit: number;
  defaultLowStockThresholdBaseUnits: number;
}

/**
 * Resolves canonical integer base-unit parameters for any listing unit.
 * - Weight units -> GRAM (1 KG = 1000, 1 Quintal = 100000, 1 Tonne = 1000000)
 * - Count units -> PIECE (1 Piece = 1, 1 Dozen = 12, 1 Box = default 12 or farmer-specified)
 * - Volume units -> MILLILITER (1 Liter = 1000, 500ml = 500, 250ml = 250)
 * Always separates `saleUnitSizeBase` (inventory deduction) from `defaultTransportWeightGramsPerSaleUnit` (logistics weight).
 */
export function resolveCanonicalUnitMetadata(
  unit: string,
  overrides?: {
    saleUnitSizeBase?: number;
    transportWeightGramsPerSaleUnit?: number;
    lowStockThresholdBaseUnits?: number;
  }
): CanonicalUnitMetadata {
  const k = key(unit);
  let baseUnitType: BaseUnitType = 'GRAM';
  let saleUnitSizeBase = 1000;
  let defaultTransportWeightGramsPerSaleUnit = 1000;
  let defaultLowStockThresholdBaseUnits = 5000;

  if (k === 'KG' || k === 'KGS' || k === 'KILOGRAM') {
    baseUnitType = 'GRAM';
    saleUnitSizeBase = 1000;
    defaultTransportWeightGramsPerSaleUnit = 1000;
    defaultLowStockThresholdBaseUnits = 5000;
  } else if (k === 'QUINTAL' || k === 'QTL') {
    baseUnitType = 'GRAM';
    saleUnitSizeBase = 100_000;
    defaultTransportWeightGramsPerSaleUnit = 100_000;
    defaultLowStockThresholdBaseUnits = 200_000;
  } else if (k === 'TONNE' || k === 'TON' || k === 'MT') {
    baseUnitType = 'GRAM';
    saleUnitSizeBase = 1_000_000;
    defaultTransportWeightGramsPerSaleUnit = 1_000_000;
    defaultLowStockThresholdBaseUnits = 1_000_000;
  } else if (k === 'PIECE' || k === 'PC' || k === 'PCS') {
    baseUnitType = 'PIECE';
    saleUnitSizeBase = 1;
    defaultTransportWeightGramsPerSaleUnit = 250;
    defaultLowStockThresholdBaseUnits = 10;
  } else if (k === 'DOZEN') {
    baseUnitType = 'PIECE';
    saleUnitSizeBase = 12;
    defaultTransportWeightGramsPerSaleUnit = 1500;
    defaultLowStockThresholdBaseUnits = 60;
  } else if (k === 'BOX') {
    baseUnitType = 'PIECE';
    saleUnitSizeBase = overrides?.saleUnitSizeBase && overrides.saleUnitSizeBase > 0 ? Math.round(overrides.saleUnitSizeBase) : 12;
    defaultTransportWeightGramsPerSaleUnit = 5000;
    defaultLowStockThresholdBaseUnits = saleUnitSizeBase * 3;
  } else if (k === 'LITER' || k === 'LITRE' || k === 'L') {
    baseUnitType = 'MILLILITER';
    saleUnitSizeBase = 1000;
    defaultTransportWeightGramsPerSaleUnit = 1050;
    defaultLowStockThresholdBaseUnits = 5000;
  } else if (k === '500ML' || k === 'ML') {
    baseUnitType = 'MILLILITER';
    saleUnitSizeBase = 500;
    defaultTransportWeightGramsPerSaleUnit = 550;
    defaultLowStockThresholdBaseUnits = 2500;
  } else if (k === '250ML') {
    baseUnitType = 'MILLILITER';
    saleUnitSizeBase = 250;
    defaultTransportWeightGramsPerSaleUnit = 275;
    defaultLowStockThresholdBaseUnits = 2500;
  }

  return {
    baseUnitType,
    saleUnitSizeBase:
      overrides?.saleUnitSizeBase && overrides.saleUnitSizeBase > 0
        ? Math.round(overrides.saleUnitSizeBase)
        : saleUnitSizeBase,
    defaultTransportWeightGramsPerSaleUnit:
      overrides?.transportWeightGramsPerSaleUnit && overrides.transportWeightGramsPerSaleUnit > 0
        ? Math.round(overrides.transportWeightGramsPerSaleUnit)
        : defaultTransportWeightGramsPerSaleUnit,
    defaultLowStockThresholdBaseUnits:
      overrides?.lowStockThresholdBaseUnits && overrides.lowStockThresholdBaseUnits >= 0
        ? Math.round(overrides.lowStockThresholdBaseUnits)
        : defaultLowStockThresholdBaseUnits,
  };
}

/**
 * Converts a display quantity in `unit` into canonical integer base units (`onHandBaseUnits`).
 */
export function quantityToBaseUnits(quantity: number, unit: string, saleUnitSizeBaseOverride?: number): number {
  const meta = resolveCanonicalUnitMetadata(unit, { saleUnitSizeBase: saleUnitSizeBaseOverride });
  return Math.max(0, Math.round(quantity * meta.saleUnitSizeBase));
}

/**
 * Converts an order quantity in `orderUnit` for a listing with `listingUnit` into canonical integer base units.
 */
export function orderQuantityToBaseUnits(
  orderQty: number,
  orderUnit: string | undefined,
  listing: { unit: string; baseUnitType?: string; saleUnitSizeBase?: number }
): number {
  const effectiveOrderUnit = orderUnit ? (canonicalUnit(orderUnit) ?? orderUnit) : listing.unit;
  if (isWeightUnit(listing.unit) && isWeightUnit(effectiveOrderUnit)) {
    const kg = toKg(orderQty, effectiveOrderUnit) ?? 0;
    return Math.max(0, Math.round(kg * 1000)); // 1 KG = 1000 GRAM
  }
  const meta = resolveCanonicalUnitMetadata(listing.unit, { saleUnitSizeBase: listing.saleUnitSizeBase });
  return Math.max(0, Math.round(orderQty * meta.saleUnitSizeBase));
}

/**
 * Computes the authoritative legacy display fields (`quantity` and `quantityKg`) from canonical
 * `onHandBaseUnits` and `reservedBaseUnits`.
 * Legacy `quantity` and `quantityKg` ALWAYS represent AVAILABLE SELLABLE STOCK:
 * `availableBaseUnits = Math.max(0, onHandBaseUnits - reservedBaseUnits)`
 */
export function syncLegacyStockFromBaseUnits(product: {
  unit: string;
  baseUnitType?: string | null;
  saleUnitSizeBase?: number | null;
  onHandBaseUnits: number;
  reservedBaseUnits: number;
}): { availableBaseUnits: number; quantity: number; quantityKg: number | null } {
  const meta = resolveCanonicalUnitMetadata(product.unit, {
    saleUnitSizeBase: product.saleUnitSizeBase ?? undefined,
  });
  const baseUnitType = (product.baseUnitType as BaseUnitType | undefined) ?? meta.baseUnitType;
  const saleUnitSizeBase =
    product.saleUnitSizeBase && product.saleUnitSizeBase > 0 ? product.saleUnitSizeBase : meta.saleUnitSizeBase;

  const availableBaseUnits = Math.max(0, Math.round(product.onHandBaseUnits) - Math.round(product.reservedBaseUnits));
  const quantity = Math.round((availableBaseUnits / saleUnitSizeBase) * 1000) / 1000;
  const quantityKg = baseUnitType === 'GRAM' ? Math.round((availableBaseUnits / 1000) * 1000) / 1000 : null;

  return { availableBaseUnits, quantity, quantityKg };
}
