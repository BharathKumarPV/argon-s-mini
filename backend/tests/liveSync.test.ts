import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

const mocks = vi.hoisted(() => ({
  prisma: {
    market: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    commodity: {
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    commodityVariety: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    marketPrice: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    dataSource: {
      upsert: vi.fn(),
      update: vi.fn(),
      findUnique: vi.fn(),
    },
  },
}));

vi.mock('../src/lib/prisma', () => ({ prisma: mocks.prisma }));

import { DataGovProvider, dataGovProvider } from '../src/services/dataGovProvider';
import { ensureFreshLivePrices, resetLiveSyncCache } from '../src/services/syncService';

describe('DataGovProvider.fetchPrices filter fallback', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('retries with capitalized filter keys when lowercase filters return 0 records', async () => {
    const getSpy = vi
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({
        data: { records: [], total: 0, count: 0, offset: 0, limit: 100 },
      })
      .mockResolvedValueOnce({
        data: {
          records: [
            {
              State: 'Maharashtra',
              District: 'Pune',
              Market: 'Pune',
              Commodity: 'Onion',
              Modal_Price: '2200',
              Arrival_Date: '10/12/2026',
            },
          ],
          total: 1,
          count: 1,
          offset: 0,
          limit: 100,
        },
      });

    const provider = new DataGovProvider('test-api-key-123456');
    const result = await provider.fetchPrices({ state: 'Maharashtra', commodity: 'Onion', limit: 50, timeoutMs: 5000 });

    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(getSpy.mock.calls[0][1]?.params).toMatchObject({
      'filters[state]': 'Maharashtra',
      'filters[commodity]': 'Onion',
    });
    expect(getSpy.mock.calls[1][1]?.params).toMatchObject({
      'filters[State]': 'Maharashtra',
      'filters[Commodity]': 'Onion',
    });
    expect(result.records).toHaveLength(1);
  });
});

describe('ensureFreshLivePrices on-demand sync', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetLiveSyncCache();

    mocks.prisma.market.findFirst.mockResolvedValue(null);
    mocks.prisma.market.create.mockResolvedValue({ id: 'mkt-1' });
    mocks.prisma.commodity.findUnique.mockResolvedValue(null);
    mocks.prisma.commodity.create.mockResolvedValue({ id: 'cmd-1' });
    mocks.prisma.commodityVariety.findFirst.mockResolvedValue(null);
    mocks.prisma.commodityVariety.create.mockResolvedValue({ id: 'var-1' });
    mocks.prisma.marketPrice.findFirst.mockResolvedValue(null);
    mocks.prisma.marketPrice.create.mockResolvedValue({ id: 'mp-1' });
    mocks.prisma.dataSource.upsert.mockResolvedValue({ id: 'ds-1' });
    mocks.prisma.dataSource.update.mockResolvedValue({ id: 'ds-1' });
  });

  it('fetches and imports live AGMARKNET rows when DB is empty and respects cooldown on repeat calls', async () => {
    vi.spyOn(dataGovProvider, 'isConfigured').mockReturnValue(true);
    const fetchSpy = vi.spyOn(dataGovProvider, 'fetchPrices').mockResolvedValue({
      records: [
        {
          state: 'Karnataka',
          district: 'Bangalore',
          market: 'Yeshwanthpur',
          commodity: 'Tomato',
          variety: 'Hybrid',
          arrival_date: '10/12/2026',
          min_price: '1200',
          max_price: '1800',
          modal_price: '1500',
        },
      ],
      total: 1,
      count: 1,
      offset: 0,
      limit: 100,
    });

    const first = await ensureFreshLivePrices({ hasExistingRows: false, lastSyncAt: null });
    expect(first).toEqual({ attempted: true, imported: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.marketPrice.create).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.dataSource.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'SUCCESS' }),
      })
    );

    // Immediate second call hits cooldown instead of hammering data.gov.in
    const second = await ensureFreshLivePrices({ hasExistingRows: false, lastSyncAt: null });
    expect(second).toEqual({ attempted: false, imported: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('catches upstream network errors gracefully without throwing', async () => {
    vi.spyOn(dataGovProvider, 'isConfigured').mockReturnValue(true);
    vi.spyOn(dataGovProvider, 'fetchPrices').mockRejectedValue(new Error('ETIMEDOUT'));

    const res = await ensureFreshLivePrices({ hasExistingRows: false, lastSyncAt: null });
    expect(res.attempted).toBe(true);
    expect(res.imported).toBe(0);
    expect(res.error).toContain('ETIMEDOUT');
  });

  it('skips live fetch when API key is not configured', async () => {
    vi.spyOn(dataGovProvider, 'isConfigured').mockReturnValue(false);
    const fetchSpy = vi.spyOn(dataGovProvider, 'fetchPrices');

    const res = await ensureFreshLivePrices({ hasExistingRows: false, lastSyncAt: null });
    expect(res).toEqual({ attempted: false, imported: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
