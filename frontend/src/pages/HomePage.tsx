import { useState, useEffect, useCallback, FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ShoppingBag,
  ArrowRight,
  Sprout,
  AlertTriangle,
  Search,
  Truck,
  ShieldCheck,
  Navigation,
} from 'lucide-react';
import apiClient, { apiError } from '../api/client';
import { marketplaceApi } from '../api/marketplace';
import PriceCard from '../components/Mandi/PriceCard';
import ProductCard from '../components/Marketplace/ProductCard';
import LoadingSkeleton from '../components/UI/LoadingSkeleton';
import ErrorState from '../components/UI/ErrorState';
import type { MarketPrice, Product } from '../types';

interface Stats {
  markets: number;
  commodities: number;
  products: number;
  states: number;
}

const QUICK_CATEGORIES = [
  { label: 'Fresh Vegetables', to: '/marketplace?category=Vegetables' },
  { label: 'Orchard Fruits', to: '/marketplace?category=Fruits' },
  { label: 'Grains & Cereals', to: '/marketplace?category=Grains' },
  { label: 'Dal & Pulses', to: '/marketplace?category=Pulses' },
  { label: 'Whole Spices', to: '/marketplace?category=Spices' },
  { label: 'Live Order Tracking', to: '/mandi-map?tab=tracking' },
];

const EVERYDAY_PRIORITY_COMMODITIES = new Set([
  'onion',
  'tomato',
  'potato',
  'wheat',
  'rice',
  'apple',
  'banana',
  'green chilli',
  'garlic',
  'ginger',
  'coriander',
  'turmeric',
  'soybean',
  'mustard',
]);

function selectDiverseMandiPrices(prices: MarketPrice[], maxCount = 6): MarketPrice[] {
  if (!Array.isArray(prices) || prices.length <= 1) return prices || [];

  const byCommodity = new Map<string, MarketPrice>();
  for (const item of prices) {
    const key = (item.commodity?.id || item.commodity?.name || item.id).toLowerCase().trim();
    if (!byCommodity.has(key)) {
      byCommodity.set(key, item);
    }
  }

  const uniqueList = Array.from(byCommodity.values());
  uniqueList.sort((a, b) => {
    const aName = (a.commodity?.name || '').toLowerCase();
    const bName = (b.commodity?.name || '').toLowerCase();
    const aPriority = EVERYDAY_PRIORITY_COMMODITIES.has(aName) ? 0 : 1;
    const bPriority = EVERYDAY_PRIORITY_COMMODITIES.has(bName) ? 0 : 1;
    if (aPriority !== bPriority) return aPriority - bPriority;
    return 0;
  });

  if (uniqueList.length >= Math.min(maxCount, prices.length)) {
    return uniqueList.slice(0, maxCount);
  }

  return uniqueList;
}

export default function HomePage() {
  const navigate = useNavigate();
  const [searchQuery, setSearchQuery] = useState('');
  const [stats, setStats] = useState<Stats | null>(null);
  const [latestPrices, setLatestPrices] = useState<MarketPrice[]>([]);
  const [pricesLoading, setPricesLoading] = useState(true);
  const [pricesError, setPricesError] = useState<string | null>(null);
  const [featuredProducts, setFeaturedProducts] = useState<Product[]>([]);

  const loadLatestPrices = useCallback(() => {
    setPricesLoading(true);
    setPricesError(null);
    apiClient
      .get('/prices/latest', { params: { limit: 60 } })
      .then(({ data }) => {
        const raw: MarketPrice[] = Array.isArray(data?.data) ? data.data : [];
        setLatestPrices(selectDiverseMandiPrices(raw, 6));
      })
      .catch((err) => setPricesError(apiError(err, 'Failed to load mandi prices.').message))
      .finally(() => setPricesLoading(false));
  }, []);

  useEffect(() => {
    apiClient
      .get('/dashboard/stats')
      .then(({ data }) => setStats(data))
      .catch(() => undefined);
    loadLatestPrices();

    Promise.resolve(marketplaceApi.listProducts({ limit: 6 }))
      .then((res) => {
        const items = res?.data?.data;
        if (Array.isArray(items)) {
          setFeaturedProducts(items.slice(0, 6));
        }
      })
      .catch(() => undefined);
  }, [loadLatestPrices]);

  const handleHeroSearch = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = searchQuery.trim();
    if (trimmed) {
      navigate(`/marketplace?search=${encodeURIComponent(trimmed)}`);
    } else {
      navigate('/marketplace');
    }
  };

  return (
    <div>
      {/* Consumer Hero with Instant Produce Search & Quick Category Discovery */}
      <section className="bg-[#14532D] text-white">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12 lg:py-16">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
            <div className="lg:col-span-7">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/10 border border-white/15 mb-4">
                <Sprout className="w-4 h-4 text-green-300 shrink-0" strokeWidth={1.75} />
                <span className="text-green-100 text-xs font-medium">
                  Farm-fresh produce delivered direct to your doorstep
                </span>
              </div>

              <h1 className="text-2xl sm:text-4xl lg:text-5xl font-semibold leading-tight mb-3 sm:mb-4 tracking-[-0.02em]">
                Fresh Harvest from Local Farmers,{' '}
                <span className="text-amber-300">At Honest Mandi Rates.</span>
              </h1>

              <p className="text-sm sm:text-base lg:text-lg text-green-100 mb-6 leading-relaxed max-w-2xl">
                Order fresh vegetables, fruits, grains, and spices directly from verified farms with live
                APMC price benchmarks and real-time GPS delivery tracking.
              </p>

              {/* Consumer Instant Search Bar */}
              <form
                onSubmit={handleHeroSearch}
                className="flex flex-col sm:flex-row gap-2 max-w-xl mb-5"
                role="search"
                aria-label="Search fresh farm produce"
              >
                <div className="relative flex-1">
                  <Search className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search onion, tomato, apple, rice, spices..."
                    className="w-full h-11 pl-10 pr-4 rounded-xl bg-white text-gray-900 placeholder-gray-400 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400"
                  />
                </div>
                <button
                  type="submit"
                  className="h-11 px-5 rounded-xl bg-amber-500 hover:bg-amber-400 text-gray-950 font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors shrink-0 cursor-pointer"
                >
                  <ShoppingBag className="w-4 h-4" />
                  <span>Find Produce</span>
                </button>
              </form>

              {/* Quick Consumer Category Chips */}
              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                {QUICK_CATEGORIES.map((cat) => (
                  <Link
                    key={cat.to}
                    to={cat.to}
                    className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-medium text-green-50 transition-colors whitespace-nowrap"
                  >
                    {cat.label}
                  </Link>
                ))}
              </div>
            </div>

            {/* Right Consumer Live Dispatch & Direct Action Card */}
            <div className="lg:col-span-5">
              <div className="rounded-2xl bg-white/10 backdrop-blur-xs border border-white/20 p-5 sm:p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-amber-300">
                    <span className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
                    Consumer Direct Benefits
                  </span>
                  <Link
                    to="/mandi-map?tab=tracking"
                    className="text-xs font-semibold text-white hover:text-amber-300 inline-flex items-center gap-1"
                  >
                    <Navigation className="w-3.5 h-3.5" />
                    Live Tracker →
                  </Link>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-3">
                  <div className="rounded-xl bg-white/10 p-3.5 flex items-start gap-3">
                    <div className="w-9 h-9 rounded-lg bg-amber-400/20 text-amber-300 flex items-center justify-center shrink-0">
                      <ShieldCheck className="w-5 h-5" />
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-white">Compare Live Mandi Benchmark</p>
                      <p className="text-xs text-green-100 mt-0.5">
                        Every farm listing sits alongside daily APMC market prices so you never overpay.
                      </p>
                    </div>
                  </div>

                  <div className="rounded-xl bg-white/10 p-3.5 flex items-start gap-3">
                    <div className="w-9 h-9 rounded-lg bg-green-400/20 text-green-300 flex items-center justify-center shrink-0">
                      <Truck className="w-5 h-5" />
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-white">Real-Time Driver & Doorstep PIN</p>
                      <p className="text-xs text-green-100 mt-0.5">
                        Track your assigned delivery vehicle live on the map and verify handoff with OTP.
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2.5 pt-1">
                  <Link
                    to="/marketplace"
                    className="flex-1 min-w-[150px] btn-accent text-xs sm:text-sm py-2.5 px-4 justify-center whitespace-nowrap"
                  >
                    Shop Marketplace <ArrowRight className="w-4 h-4" />
                  </Link>
                  <Link
                    to="/mandi-prices"
                    className="flex-1 min-w-[150px] bg-white/15 hover:bg-white/25 text-white border border-white/25 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg font-medium transition-colors text-xs sm:text-sm whitespace-nowrap"
                  >
                    Check Mandi Prices
                  </Link>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Stats bar */}
      {stats && (
        <section className="bg-white border-b border-[#171717]/[0.08]">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-5">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 sm:gap-6">
              {[
                { label: 'APMC Markets', value: stats.markets.toLocaleString('en-IN') },
                { label: 'Commodities Tracked', value: stats.commodities.toLocaleString('en-IN') },
                { label: 'States Covered', value: stats.states.toLocaleString('en-IN') },
                { label: 'Marketplace Listings', value: stats.products.toLocaleString('en-IN') },
              ].map(({ label, value }) => (
                <div key={label} className="text-center">
                  <p className="text-xl sm:text-2xl font-semibold text-[#15803D] tabular-nums">{value}</p>
                  <p className="text-xs sm:text-sm text-[#525252]">{label}</p>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Fresh From Verified Farms — Direct Consumer Shopping Grid (shown when products are loaded) */}
      {featuredProducts.length > 0 && (
        <section className="py-8 sm:py-10 bg-white border-b border-[#171717]/[0.06]">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
              <div>
                <h2 className="section-heading">Fresh Produce Ready for Delivery</h2>
                <p className="section-subheading">
                  Order directly from verified farmers with instant cart checkout
                </p>
              </div>
              <Link to="/marketplace" className="btn-secondary text-xs sm:text-sm">
                Browse all produce <ArrowRight className="w-4 h-4" />
              </Link>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {featuredProducts.map((product) => (
                <ProductCard key={product.id} product={product} />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Today's Mandi Prices — Deduplicated across commodities */}
      <section className="py-8 sm:py-10 bg-[#F8F9F7]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
            <div>
              <h2 className="section-heading">Today&apos;s Mandi Prices</h2>
              <p className="section-subheading">
                Daily wholesale benchmarks across key everyday commodities
              </p>
            </div>
            <Link to="/mandi-prices" className="btn-secondary text-xs sm:text-sm">
              View all prices <ArrowRight className="w-4 h-4" />
            </Link>
          </div>

          {pricesLoading ? (
            <LoadingSkeleton type="card" rows={6} />
          ) : pricesError ? (
            <ErrorState message={pricesError} onRetry={loadLatestPrices} />
          ) : latestPrices.length === 0 ? (
            <div className="card p-8 text-center">
              <AlertTriangle className="w-10 h-10 text-amber-400 mx-auto mb-3" />
              <h3 className="font-semibold text-[#171717] mb-1">No price data yet</h3>
              <p className="text-sm text-[#525252] mb-4">
                Market price records are currently unavailable. Check back shortly or browse the Marketplace.
              </p>
              <Link to="/mandi-prices" className="btn-secondary text-sm">
                Go to Mandi Prices
              </Link>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {latestPrices.map((p) => (
                <PriceCard key={p.id} price={p} />
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
