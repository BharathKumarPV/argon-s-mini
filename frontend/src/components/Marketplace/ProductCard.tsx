import { Link } from 'react-router-dom';
import { MapPin, Package, Heart, Plus, Minus, ShoppingCart } from 'lucide-react';
import type { Product } from '../../types';
import { RatingBadge } from '../UI/StarRating';
import { formatCategory, stripDemoTag } from '../../lib/format';
import { getProduceImageUrl } from '../../lib/produceImages';
import { useCart } from '../../context/CartContext';

interface ProductCardProps {
  product: Product;
  onFavorite?: (id: string) => void;
}

export default function ProductCard({ product, onFavorite }: ProductCardProps) {
  const { addToCart, updateQuantity, getProductQuantityInCart } = useCart();
  const cleanTitle = stripDemoTag(product.title);
  const cleanFarmer = stripDemoTag(product.farmer?.name);
  const categoryLabel = formatCategory(product.commodity?.category);
  const imageUrl = getProduceImageUrl(product);

  const availableQty = product.quantityKg != null ? product.quantityKg : product.quantity;
  const isOutOfStock = !product.isActive || availableQty <= 0;
  const isLowStock = !isOutOfStock && availableQty <= 15;

  const qtyInCart = getProductQuantityInCart(product.id);

  return (
    <div className="bg-white rounded-2xl border border-[#171717]/[0.08] p-3.5 flex flex-col hover:border-[#171717]/[0.18] transition-colors">
      {/* Product Photo */}
      <Link
        to={`/marketplace/${product.id}`}
        className="relative block aspect-[4/3] rounded-xl overflow-hidden bg-[#F8F9F7] border border-[#171717]/[0.06] mb-3 group"
      >
        <img
          src={imageUrl}
          alt={cleanTitle}
          className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200 ease-out"
        />
        {categoryLabel && (
          <span className="absolute top-2.5 left-2.5 inline-flex items-center px-2 py-0.5 rounded-md bg-white/95 backdrop-blur-sm border border-[#171717]/[0.08] text-[11px] font-medium text-[#171717]">
            {categoryLabel}
          </span>
        )}
        {isOutOfStock ? (
          <span className="absolute top-2.5 right-2.5 inline-flex items-center px-2 py-0.5 rounded-md bg-red-600 text-white text-[10px] font-semibold">
            Out of Stock
          </span>
        ) : isLowStock ? (
          <span className="absolute top-2.5 right-2.5 inline-flex items-center px-2 py-0.5 rounded-md bg-amber-500 text-white text-[10px] font-semibold">
            Low Stock
          </span>
        ) : null}
      </Link>

      {/* Header */}
      <div className="flex items-start justify-between mb-1.5">
        <div className="flex-1 min-w-0">
          <h3 className="font-medium text-[#171717] text-sm leading-tight truncate">
            <Link to={`/marketplace/${product.id}`} className="hover:text-[#15803D] transition-colors">
              {cleanTitle}
            </Link>
          </h3>
        </div>
        {onFavorite && (
          <button
            onClick={() => onFavorite(product.id)}
            className="p-1 ml-2 text-[#737373] hover:text-red-500 transition-colors flex-shrink-0"
            title="Save to favorites"
          >
            <Heart className="w-4 h-4" strokeWidth={1.5} />
          </button>
        )}
      </div>

      {/* Commodity */}
      <p className="text-xs text-[#525252] mb-2">{product.commodity?.name}</p>

      {/* Price */}
      <div className="flex items-baseline flex-wrap gap-1 mb-2.5">
        <span className="text-lg sm:text-xl font-medium text-[#15803D] tabular-nums">
          ₹{product.price.toLocaleString('en-IN')}
        </span>
        <span className="text-xs text-[#525252]">/{product.unit}</span>
        {product.pricePerKg != null && product.unit.toUpperCase() !== 'KG' && (
          <span className="text-[11px] text-[#737373] ml-1 tabular-nums">
            ≈ ₹{product.pricePerKg.toLocaleString('en-IN', { maximumFractionDigits: 2 })}/kg
          </span>
        )}
      </div>

      {/* Details */}
      <div className="flex items-center justify-between text-xs text-[#525252] mb-2 tabular-nums">
        <div className="flex items-center gap-1">
          <Package className="w-3.5 h-3.5 text-[#737373]" strokeWidth={1.5} />
          {product.quantityKg != null
            ? `${product.quantityKg.toLocaleString('en-IN')} kg available`
            : `${product.quantity.toLocaleString('en-IN')} ${product.unit} available`}
        </div>
      </div>

      {/* Location */}
      <div className="flex items-center gap-1 text-xs text-[#525252] mb-2.5">
        <MapPin className="w-3.5 h-3.5 flex-shrink-0 text-[#737373]" strokeWidth={1.5} />
        <span className="truncate">{product.location}</span>
      </div>

      <div className="mb-3"><RatingBadge rating={product.farmerRating} /></div>

      {/* Add to Cart / Quantity Stepper */}
      <div className="mt-auto space-y-2.5 pt-2.5 border-t border-[#171717]/[0.06]">
        {qtyInCart > 0 ? (
          <div className="flex items-center justify-between gap-2 bg-green-50/70 border border-green-700/20 rounded-xl px-2 py-1">
            <button
              type="button"
              onClick={() => updateQuantity(product.id, Math.max(0, qtyInCart - 1))}
              aria-label="Decrease quantity in cart"
              className="w-8 h-8 rounded-lg bg-white border border-gray-200 flex items-center justify-center text-gray-700 hover:bg-gray-50"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <span className="text-xs font-semibold text-green-900 tabular-nums">
              {qtyInCart} {product.unit} in cart
            </span>
            <button
              type="button"
              disabled={qtyInCart >= availableQty}
              onClick={() => updateQuantity(product.id, qtyInCart + 1)}
              aria-label="Increase quantity in cart"
              className="w-8 h-8 rounded-lg bg-green-700 text-white flex items-center justify-center hover:bg-green-800 disabled:opacity-40"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={isOutOfStock}
            onClick={() => addToCart(product, 1)}
            data-testid={`add-to-cart-${product.id}`}
            className="w-full h-9 rounded-xl bg-[#15803D]/[0.08] hover:bg-[#15803D] text-[#15803D] hover:text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <ShoppingCart className="w-3.5 h-3.5" />
            <span>{isOutOfStock ? 'Out of Stock' : 'Add to Cart'}</span>
          </button>
        )}

        {/* Farmer & Details Link */}
        <div className="flex items-center justify-between gap-2">
          {cleanFarmer ? (
            <span className="text-xs text-[#525252] truncate">
              by <span className="font-medium text-[#171717]">{cleanFarmer}</span>
            </span>
          ) : (
            <span className="text-xs text-[#737373]">Direct farm listing</span>
          )}
          <Link
            to={`/marketplace/${product.id}`}
            className="text-xs font-medium text-[#15803D] hover:text-[#166534] shrink-0"
          >
            View details →
          </Link>
        </div>
      </div>
    </div>
  );
}
