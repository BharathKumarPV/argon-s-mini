import { useState, useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Plus, Search, SlidersHorizontal } from 'lucide-react';
import { useMarketplace } from '../hooks/useMarketplace';
import { useAuth } from '../hooks/useAuth';
import ProductCard from '../components/Marketplace/ProductCard';
import { formatCategory } from '../lib/format';
import Pagination from '../components/UI/Pagination';
import LoadingSkeleton from '../components/UI/LoadingSkeleton';
import EmptyState from '../components/UI/EmptyState';
import ErrorState from '../components/UI/ErrorState';

const CATEGORIES = ['', 'VEGETABLE', 'FRUIT', 'GRAIN', 'PULSE', 'SPICE', 'OILSEED', 'OTHER'];

export default function MarketplacePage() {
  const { isAuthenticated, user } = useAuth();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [sortBy, setSortBy] = useState<'newest' | 'price_asc' | 'price_desc' | 'rating'>('newest');
  const [inStockOnly, setInStockOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [searchParams] = useSearchParams();
  const farmerOnly = searchParams.get('farmerOnly') === 'true' && isAuthenticated && user?.role === 'FARMER';

  const { products, total, pages, isLoading, error, refetch } = useMarketplace({
    search: search || undefined,
    commodity: category || undefined,
    page,
    limit: 20,
    farmerOnly,
    pollIntervalMs: 15000,
    revalidateOnFocus: true,
  });

  const handleSearchChange = (val: string) => {
    setSearch(val);
    setPage(1);
  };

  const displayedProducts = useMemo(() => {
    let list = [...products];
    if (inStockOnly) {
      list = list.filter((p) => p.isActive && (p.quantityKg ?? p.quantity) > 0);
    }
    if (sortBy === 'price_asc') {
      list.sort((a, b) => (a.pricePerKg ?? a.price) - (b.pricePerKg ?? b.price));
    } else if (sortBy === 'price_desc') {
      list.sort((a, b) => (b.pricePerKg ?? b.price) - (a.pricePerKg ?? a.price));
    } else if (sortBy === 'rating') {
      list.sort((a, b) => (b.farmerRating?.avg ?? 0) - (a.farmerRating?.avg ?? 0));
    }
    return list;
  }, [products, inStockOnly, sortBy]);

  return (
    <div className="page-container">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <h1 className="section-heading">Marketplace</h1>
          <p className="text-sm text-[#525252]">
            {farmerOnly ? 'Manage your active farm listings.' : 'Fresh produce directly from farmers with upfront delivered pricing.'}
          </p>
        </div>
        {isAuthenticated && user?.role === 'FARMER' && (
          <Link to="/farmer-dashboard" className="btn-primary text-sm">
            <Plus className="w-4 h-4" /> List Produce
          </Link>
        )}
      </div>

      {/* Filters */}
      <div className="card p-4 mb-6 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
            <input
              type="text"
              placeholder="Search produce, location..."
              value={search}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="input pl-10"
            />
          </div>
          <select
            value={category}
            onChange={(e) => { setCategory(e.target.value); setPage(1); }}
            className="select w-full sm:w-44"
            aria-label="Filter by category"
          >
            <option value="">All Categories</option>
            {CATEGORIES.filter(Boolean).map((c) => (
              <option key={c} value={c}>{formatCategory(c)}</option>
            ))}
          </select>
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-gray-400 shrink-0 hidden sm:block" />
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              className="select w-full sm:w-44"
              aria-label="Sort listings"
            >
              <option value="newest">Sort: Featured</option>
              <option value="price_asc">Price: Low to High</option>
              <option value="price_desc">Price: High to Low</option>
              <option value="rating">Farmer Rating</option>
            </select>
          </div>
        </div>

        {/* Category Quick Pills + In-Stock Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 max-w-full">
            {CATEGORIES.map((c) => (
              <button
                key={c || 'ALL'}
                type="button"
                onClick={() => { setCategory(c); setPage(1); }}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${
                  category === c
                    ? 'bg-[#15803D] text-white'
                    : 'bg-[#F8F9F7] text-[#525252] hover:text-[#171717]'
                }`}
              >
                {c ? formatCategory(c) : 'All'}
              </button>
            ))}
          </div>
          <label className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-700 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={inStockOnly}
              onChange={(e) => setInStockOnly(e.target.checked)}
              className="rounded border-gray-300 text-green-700 focus:ring-green-600"
            />
            <span>In stock only</span>
          </label>
        </div>
      </div>

      <p className="text-sm text-gray-600 mb-4">
        <span className="font-medium">{total.toLocaleString('en-IN')}</span> listings available
      </p>

      {error ? (
        <ErrorState message={error} onRetry={refetch} />
      ) : isLoading ? (
        <LoadingSkeleton type="card" rows={8} />
      ) : displayedProducts.length === 0 ? (
        <EmptyState
          title="No listings found"
          description="Try adjusting your search or filters. Farmers can list produce from their dashboard."
          action={
            isAuthenticated && user?.role === 'FARMER' ? (
              <Link to="/farmer-dashboard" className="btn-primary text-sm">List Your Produce</Link>
            ) : null
          }
        />
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {displayedProducts.map((p) => (
              <ProductCard key={p.id} product={p} />
            ))}
          </div>
          <Pagination page={page} pages={pages} total={total} limit={20} onPageChange={setPage} />
        </>
      )}
    </div>
  );
}
