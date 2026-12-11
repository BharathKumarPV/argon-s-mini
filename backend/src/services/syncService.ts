import { prisma } from '../lib/prisma';
import { dataGovProvider, DataGovRecord } from './dataGovProvider';

const INDIAN_STATES = [
  'Andhra Pradesh',
  'Karnataka',
  'Maharashtra',
  'Madhya Pradesh',
  'Uttar Pradesh',
  'Rajasthan',
  'Gujarat',
  'Punjab',
  'Haryana',
  'Tamil Nadu',
  'Telangana',
  'West Bengal',
];

function normalizeStr(str: string): string {
  return str.toLowerCase().trim().replace(/\s+/g, '_');
}

async function upsertMarket(
  name: string,
  state: string,
  district: string
): Promise<string> {
  const existing = await prisma.market.findFirst({
    where: {
      name: { equals: name },
      district: { equals: district },
      state: { equals: state },
    },
  });

  if (existing) return existing.id;

  const created = await prisma.market.create({
    data: { name, state, district },
  });
  return created.id;
}

async function upsertCommodity(name: string): Promise<string> {
  const normalized = normalizeStr(name);
  const existing = await prisma.commodity.findUnique({
    where: { normalizedName: normalized },
  });

  if (existing) return existing.id;

  // Categorize based on commodity name
  const category = categorizeCommodity(name);
  const created = await prisma.commodity.create({
    data: { name, normalizedName: normalized, category },
  });
  return created.id;
}

function categorizeCommodity(name: string): string {
  const n = name.toLowerCase();
  const vegetables = ['tomato', 'onion', 'potato', 'brinjal', 'ladyfinger', 'cabbage', 'cauliflower', 'carrot', 'radish', 'spinach', 'bitter gourd', 'bottle gourd', 'ridge gourd', 'snake gourd', 'drumstick', 'cucumber', 'green chilli', 'capsicum', 'garlic', 'ginger'];
  const fruits = ['mango', 'banana', 'apple', 'orange', 'grapes', 'papaya', 'watermelon', 'muskmelon', 'pineapple', 'pomegranate', 'guava', 'coconut', 'lemon', 'lime', 'kinnow'];
  const grains = ['wheat', 'rice', 'maize', 'jowar', 'bajra', 'ragi', 'barley', 'paddy'];
  const pulses = ['tur', 'urad', 'moong', 'masur', 'chana', 'gram', 'arhar', 'soyabean', 'lentil'];
  const spices = ['turmeric', 'chilli', 'coriander', 'cumin', 'pepper', 'cardamom', 'clove', 'ginger powder', 'fennel', 'fenugreek', 'ajwain'];
  const oilseeds = ['groundnut', 'mustard', 'sunflower', 'sesame', 'linseed', 'castor', 'safflower', 'copra'];

  if (vegetables.some((v) => n.includes(v))) return 'VEGETABLE';
  if (fruits.some((f) => n.includes(f))) return 'FRUIT';
  if (grains.some((g) => n.includes(g))) return 'GRAIN';
  if (pulses.some((p) => n.includes(p))) return 'PULSE';
  if (spices.some((s) => n.includes(s))) return 'SPICE';
  if (oilseeds.some((o) => n.includes(o))) return 'OILSEED';
  return 'OTHER';
}

async function upsertVariety(commodityId: string, name: string): Promise<string | null> {
  if (!name || name === 'Other' || name === 'FAQ' || name.toLowerCase() === 'unspecified') {
    return null;
  }

  const normalized = normalizeStr(name);
  const existing = await prisma.commodityVariety.findFirst({
    where: { commodityId, normalizedName: normalized },
  });

  if (existing) return existing.id;

  const created = await prisma.commodityVariety.create({
    data: { commodityId, name, normalizedName: normalized },
  });
  return created.id;
}

async function upsertDataSource(): Promise<string> {
  const source = await prisma.dataSource.upsert({
    where: { name: 'data.gov.in-agmarknet' },
    create: {
      name: 'data.gov.in-agmarknet',
      url: 'https://api.data.gov.in/resource/9ef84268-d588-465a-a308-a864a43d0070',
      isActive: true,
    },
    update: {},
  });
  return source.id;
}

export async function syncMandiData(states?: string[]): Promise<{
  imported: number;
  errors: string[];
  duration: number;
}> {
  const startTime = Date.now();
  const errors: string[] = [];
  let totalImported = 0;

  const targetStates = states || INDIAN_STATES;
  const sourceId = await upsertDataSource();

  // Create sync log
  const syncLog = await prisma.dataSyncLog.create({
    data: { dataSourceId: sourceId, status: 'RUNNING' },
  });

  await prisma.dataSource.update({
    where: { id: sourceId },
    data: { status: 'RUNNING' },
  });

  try {
    for (const state of targetStates) {
      try {
        console.log(`[SyncService] Fetching prices for ${state}...`);
        const records = await dataGovProvider.fetchAllPagesForState(state);
        console.log(`[SyncService] Got ${records.length} records for ${state}`);

        let stateImported = 0;
        for (const record of records) {
          try {
            await processRecord(record);
            stateImported++;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const marketName = record.Market || record.market || 'UnknownMarket';
            const commodityName = record.Commodity || record.commodity || 'UnknownCommodity';
            errors.push(`${state}/${marketName}/${commodityName}: ${msg}`);
          }
        }
        totalImported += stateImported;
        console.log(`[SyncService] Imported ${stateImported} records for ${state}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Failed to fetch ${state}: ${msg}`);
        console.error(`[SyncService] Error for ${state}:`, msg);
      }
    }

    const duration = Date.now() - startTime;

    await prisma.dataSyncLog.update({
      where: { id: syncLog.id },
      data: {
        status: errors.length === 0 ? 'SUCCESS' : 'PARTIAL',
        completedAt: new Date(),
        recordsImported: totalImported,
        errors: JSON.stringify(errors.slice(0, 100)),
        duration,
      },
    });

    await prisma.dataSource.update({
      where: { id: sourceId },
      data: {
        status: errors.length === 0 ? 'SUCCESS' : 'PARTIAL',
        lastSyncAt: new Date(),
        recordsImported: { increment: totalImported },
        errorCount: { increment: errors.length },
      },
    });

    return { imported: totalImported, errors, duration };
  } catch (err) {
    const duration = Date.now() - startTime;
    const msg = err instanceof Error ? err.message : String(err);

    await prisma.dataSyncLog.update({
      where: { id: syncLog.id },
      data: {
        status: 'FAILED',
        completedAt: new Date(),
        errors: JSON.stringify([msg]),
        duration,
      },
    });

    await prisma.dataSource.update({
      where: { id: sourceId },
      data: { status: 'FAILED' },
    });

    throw err;
  }
}

async function processRecord(record: DataGovRecord): Promise<void> {
  const arrivalDateRaw = record.Arrival_Date || record.arrival_date || new Date().toISOString();
  const minRaw = record['Min_x0020_Price'] || record.Min_Price || record.min_price || '0';
  const maxRaw = record['Max_x0020_Price'] || record.Max_Price || record.max_price || '0';
  const modalRaw = record['Modal_x0020_Price'] || record.Modal_Price || record.modal_price || '0';
  const marketRaw = record.Market || record.market || '';
  const stateRaw = record.State || record.state || '';
  const districtRaw = record.District || record.district || '';
  const commodityRaw = record.Commodity || record.commodity || '';
  const varietyRaw = record.Variety || record.variety || '';

  if (!marketRaw || !stateRaw || !commodityRaw) return;

  const priceDate = dataGovProvider.parseDate(arrivalDateRaw);
  const minPrice = dataGovProvider.parsePrice(minRaw);
  const maxPrice = dataGovProvider.parsePrice(maxRaw);
  const modalPrice = dataGovProvider.parsePrice(modalRaw);

  // Skip invalid prices
  if (modalPrice <= 0) return;

  const marketId = await upsertMarket(marketRaw, stateRaw, districtRaw);
  const commodityId = await upsertCommodity(commodityRaw);
  const varietyId = await upsertVariety(commodityId, varietyRaw);

  // Check for existing record (same market, commodity, variety, date)
  const existing = await prisma.marketPrice.findFirst({
    where: {
      marketId,
      commodityId,
      varietyId: varietyId ?? undefined,
      priceDate,
    },
  });

  if (existing) {
    // Update with latest data
    await prisma.marketPrice.update({
      where: { id: existing.id },
      data: {
        minPrice,
        maxPrice,
        modalPrice,
        retrievedAt: new Date(),
        rawData: JSON.stringify(record),
      },
    });
  } else {
    await prisma.marketPrice.create({
      data: {
        marketId,
        commodityId,
        varietyId,
        minPrice,
        maxPrice,
        modalPrice,
        priceDate,
        source: 'data.gov.in',
        sourceUrl: 'https://data.gov.in/resource/current-daily-price-various-commodities-various-markets-mandi',
        rawData: JSON.stringify(record),
      },
    });
  }
}

interface LiveSyncFilters {
  state?: string;
  district?: string;
  market?: string;
  commodity?: string;
  limit?: number;
}

export interface EnsureLiveSyncOptions extends LiveSyncFilters {
  hasExistingRows?: boolean;
  lastSyncAt?: Date | null;
  force?: boolean;
}

export interface EnsureLiveSyncResult {
  attempted: boolean;
  imported: number;
  error?: string;
}

const inFlightSyncs = new Map<string, Promise<EnsureLiveSyncResult>>();
const lastAttemptState = new Map<string, { at: number; ok: boolean; imported: number }>();

export function resetLiveSyncCache(): void {
  inFlightSyncs.clear();
  lastAttemptState.clear();
}

async function runInBatches<T>(items: T[], batchSize: number, worker: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    await Promise.all(items.slice(i, i + batchSize).map(worker));
  }
}

export async function importDataGovRecords(records: DataGovRecord[]): Promise<number> {
  interface ParsedRow {
    market: string;
    state: string;
    district: string;
    commodity: string;
    variety: string;
    priceDate: Date;
    minPrice: number;
    maxPrice: number;
    modalPrice: number;
    raw: DataGovRecord;
  }

  const parsed: ParsedRow[] = [];
  for (const record of records) {
    const market = (record.Market || record.market || '').trim();
    const state = (record.State || record.state || '').trim();
    const district = (record.District || record.district || '').trim();
    const commodity = (record.Commodity || record.commodity || '').trim();
    const variety = (record.Variety || record.variety || '').trim();
    if (!market || !state || !commodity) continue;

    const modalPrice = dataGovProvider.parsePrice(
      record['Modal_x0020_Price'] || record.Modal_Price || record.modal_price || '0'
    );
    if (modalPrice <= 0) continue;

    const minPrice = dataGovProvider.parsePrice(
      record['Min_x0020_Price'] || record.Min_Price || record.min_price || '0'
    );
    const maxPrice = dataGovProvider.parsePrice(
      record['Max_x0020_Price'] || record.Max_Price || record.max_price || '0'
    );
    const arrivalDateRaw = record.Arrival_Date || record.arrival_date || new Date().toISOString();
    const priceDate = dataGovProvider.parseDate(arrivalDateRaw);
    if (Number.isNaN(priceDate.getTime())) continue;

    parsed.push({
      market,
      state,
      district,
      commodity,
      variety,
      priceDate,
      minPrice: minPrice > 0 ? minPrice : modalPrice,
      maxPrice: maxPrice > 0 ? maxPrice : modalPrice,
      modalPrice,
      raw: record,
    });
  }

  if (parsed.length === 0) return 0;

  // Deduplicate markets and commodities before writing so remote Postgres stays fast
  const marketCache = new Map<string, string>();
  const uniqueMarkets = new Map<string, { name: string; state: string; district: string }>();
  for (const row of parsed) {
    const mkKey = `${row.state}::${row.district}::${row.market}`;
    if (!uniqueMarkets.has(mkKey)) {
      uniqueMarkets.set(mkKey, { name: row.market, state: row.state, district: row.district });
    }
  }
  await runInBatches(Array.from(uniqueMarkets.entries()), 8, async ([mkKey, m]) => {
    const id = await upsertMarket(m.name, m.state, m.district);
    marketCache.set(mkKey, id);
  });

  const commodityCache = new Map<string, string>();
  const uniqueCommodities = new Map<string, string>();
  for (const row of parsed) {
    const norm = normalizeStr(row.commodity);
    if (!uniqueCommodities.has(norm)) {
      uniqueCommodities.set(norm, row.commodity);
    }
  }
  await runInBatches(Array.from(uniqueCommodities.entries()), 8, async ([norm, name]) => {
    const id = await upsertCommodity(name);
    commodityCache.set(norm, id);
  });

  const varietyCache = new Map<string, string | null>();
  const uniqueVarieties = new Map<string, { commodityId: string; name: string }>();
  for (const row of parsed) {
    if (!row.variety || row.variety === 'Other' || row.variety === 'FAQ' || row.variety.toLowerCase() === 'unspecified') {
      continue;
    }
    const commodityId = commodityCache.get(normalizeStr(row.commodity));
    if (!commodityId) continue;
    const vKey = `${commodityId}::${normalizeStr(row.variety)}`;
    if (!uniqueVarieties.has(vKey)) {
      uniqueVarieties.set(vKey, { commodityId, name: row.variety });
    }
  }
  await runInBatches(Array.from(uniqueVarieties.entries()), 8, async ([vKey, v]) => {
    const id = await upsertVariety(v.commodityId, v.name);
    varietyCache.set(vKey, id);
  });

  let imported = 0;
  await runInBatches(parsed, 8, async (row) => {
    const marketId = marketCache.get(`${row.state}::${row.district}::${row.market}`);
    const commodityId = commodityCache.get(normalizeStr(row.commodity));
    if (!marketId || !commodityId) return;

    const varietyId = row.variety
      ? (varietyCache.get(`${commodityId}::${normalizeStr(row.variety)}`) ?? null)
      : null;

    const existing = await prisma.marketPrice.findFirst({
      where: {
        marketId,
        commodityId,
        varietyId: varietyId ?? undefined,
        priceDate: row.priceDate,
      },
      select: { id: true },
    });

    if (existing) {
      await prisma.marketPrice.update({
        where: { id: existing.id },
        data: {
          minPrice: row.minPrice,
          maxPrice: row.maxPrice,
          modalPrice: row.modalPrice,
          source: 'data.gov.in',
          retrievedAt: new Date(),
          rawData: JSON.stringify(row.raw),
        },
      });
    } else {
      await prisma.marketPrice.create({
        data: {
          marketId,
          commodityId,
          varietyId,
          minPrice: row.minPrice,
          maxPrice: row.maxPrice,
          modalPrice: row.modalPrice,
          priceDate: row.priceDate,
          source: 'data.gov.in',
          sourceUrl: 'https://data.gov.in/resource/current-daily-price-various-commodities-various-markets-mandi',
          rawData: JSON.stringify(row.raw),
        },
      });
    }
    imported++;
  });

  return imported;
}

export async function syncLivePricesQuick(options: LiveSyncFilters = {}): Promise<{ imported: number }> {
  const limit = Math.min(Math.max(options.limit ?? 100, 10), 200);
  const data = await dataGovProvider.fetchPrices({
    state: options.state,
    district: options.district,
    market: options.market,
    commodity: options.commodity,
    limit,
    offset: 0,
    timeoutMs: 8000,
  });

  const records = Array.isArray(data?.records) ? data.records : [];
  const imported = await importDataGovRecords(records);

  if (imported > 0) {
    const sourceId = await upsertDataSource();
    await prisma.dataSource.update({
      where: { id: sourceId },
      data: {
        status: 'SUCCESS',
        lastSyncAt: new Date(),
        recordsImported: { increment: imported },
      },
    });
  }

  return { imported };
}

export async function ensureFreshLivePrices(options: EnsureLiveSyncOptions = {}): Promise<EnsureLiveSyncResult> {
  if (!dataGovProvider.isConfigured() || typeof dataGovProvider.fetchPrices !== 'function') {
    return { attempted: false, imported: 0 };
  }

  const state = options.state?.trim() || undefined;
  const district = options.district?.trim() || undefined;
  const market = options.market?.trim() || undefined;
  const commodity = options.commodity?.trim() || undefined;
  const hasFilter = Boolean(state || district || market || commodity);
  const key = `${state ?? ''}|${district ?? ''}|${market ?? ''}|${commodity ?? ''}`.toLowerCase();

  const syncHours = Math.max(1, parseInt(process.env.SYNC_INTERVAL_HOURS || '6', 10) || 6);
  const staleMs = syncHours * 60 * 60 * 1000;
  const now = Date.now();

  const isStale = !options.lastSyncAt || now - options.lastSyncAt.getTime() > staleMs;
  const needsFetch = Boolean(options.force) || !options.hasExistingRows || isStale;
  if (!needsFetch) {
    return { attempted: false, imported: 0 };
  }

  const prev = lastAttemptState.get(key);
  if (prev) {
    const cooldownMs = options.force
      ? 60_000
      : !prev.ok || prev.imported === 0
        ? 5 * 60_000
        : hasFilter
          ? 15 * 60_000
          : staleMs;
    if (now - prev.at < cooldownMs) {
      return { attempted: false, imported: 0 };
    }
  }

  const existingPromise = inFlightSyncs.get(key);
  if (existingPromise) {
    return existingPromise;
  }

  const promise = (async (): Promise<EnsureLiveSyncResult> => {
    try {
      const { imported } = await syncLivePricesQuick({
        state,
        district,
        market,
        commodity,
        limit: options.limit ?? 100,
      });
      lastAttemptState.set(key, { at: Date.now(), ok: true, imported });
      return { attempted: true, imported };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastAttemptState.set(key, { at: Date.now(), ok: false, imported: 0 });
      return { attempted: true, imported: 0, error: msg };
    } finally {
      inFlightSyncs.delete(key);
    }
  })();

  inFlightSyncs.set(key, promise);
  return promise;
}

export async function getSyncStatus(): Promise<{
  isConfigured: boolean;
  lastSync: Date | null;
  totalRecords: number;
  recentLogs: Array<{ status: string; recordsImported: number; startedAt: Date; duration: number | null }>;
}> {
  const source = await prisma.dataSource.findUnique({
    where: { name: 'data.gov.in-agmarknet' },
    include: {
      syncLogs: {
        orderBy: { startedAt: 'desc' },
        take: 5,
        select: {
          status: true,
          recordsImported: true,
          startedAt: true,
          duration: true,
        },
      },
    },
  });

  const totalRecords = await prisma.marketPrice.count();

  return {
    isConfigured: dataGovProvider.isConfigured(),
    lastSync: source?.lastSyncAt ?? null,
    totalRecords,
    recentLogs: (source?.syncLogs ?? []).map((l: NonNullable<typeof source>['syncLogs'][number]) => ({
      status: l.status,
      recordsImported: l.recordsImported,
      startedAt: l.startedAt,
      duration: l.duration,
    })),
  };
}
