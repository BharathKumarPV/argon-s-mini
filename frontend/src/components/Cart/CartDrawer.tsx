import { useNavigate } from 'react-router-dom';
import { ShoppingBag, X, Plus, Minus, Trash2, ArrowRight, Sprout, MapPin, AlertCircle } from 'lucide-react';
import { useCart } from '../../context/CartContext';
import { useDeliveryLocation } from '../../context/LocationContext';
import { rupeesFromPaise, stripDemoTag } from '../../lib/format';
import { useLanguage } from '../../i18n';

export default function CartDrawer() {
  const {
    items,
    sellerGroups,
    itemCount,
    subtotalPaise,
    isCartOpen,
    cartError,
    clearCartError,
    closeCart,
    updateQuantity,
    removeFromCart,
    clearCart,
  } = useCart();
  const { selectedAddress, openAddressModal } = useDeliveryLocation();
  const { t } = useLanguage();
  const navigate = useNavigate();

  if (!isCartOpen) return null;

  const allSellersMeetMin = sellerGroups.every((g) => g.meetsMinOrder);

  const handleCheckout = () => {
    closeCart();
    navigate('/checkout');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Shopping cart drawer"
    >
      <div className="w-full max-w-md bg-white h-full flex flex-col shadow-2xl">
        {/* Header */}
        <div className="px-4 sm:px-5 py-4 border-b border-gray-100 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShoppingBag className="w-5 h-5 text-[#15803D]" />
            <h2 className="text-base font-semibold text-gray-900">
              {t('cart.title', 'Your Farm Basket')} ({itemCount})
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {items.length > 0 && (
              <button
                type="button"
                onClick={() => clearCart()}
                className="text-xs text-gray-500 hover:text-red-600 px-2 py-1 rounded"
              >
                Clear
              </button>
            )}
            <button
              type="button"
              onClick={closeCart}
              aria-label="Close cart"
              className="w-10 h-10 rounded-lg flex items-center justify-center text-gray-500 hover:bg-gray-100"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Selected delivery address bar */}
        <div className="px-4 py-2.5 bg-[#F8F9F7] border-b border-gray-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <MapPin className="w-4 h-4 text-[#15803D] shrink-0" />
            <div className="min-w-0">
              <p className="text-xs font-medium text-gray-900 truncate">
                Deliver to: {selectedAddress?.label || 'Home'} ({selectedAddress?.pincode || '560038'})
              </p>
              <p className="text-[11px] text-gray-500 truncate">
                {selectedAddress?.line1}, {selectedAddress?.city}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              closeCart();
              openAddressModal();
            }}
            className="text-xs font-medium text-[#15803D] hover:underline shrink-0"
          >
            Change
          </button>
        </div>

        {/* Cart Content grouped by Farmer Seller */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {cartError && (
            <div
              role="alert"
              className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2.5 text-xs text-amber-800 flex items-center justify-between gap-2"
            >
              <span className="inline-flex items-center gap-1.5">
                <AlertCircle className="w-4 h-4 shrink-0 text-amber-600" />
                {cartError}
              </span>
              <button
                type="button"
                onClick={clearCartError}
                className="text-amber-900 font-semibold hover:underline shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}
          {items.length === 0 ? (
            <div className="text-center py-14 px-4">
              <div className="w-12 h-12 rounded-2xl bg-green-50 text-[#15803D] flex items-center justify-center mx-auto mb-3">
                <Sprout className="w-6 h-6" />
              </div>
              <p className="text-sm font-medium text-gray-900 mb-1">Your basket is empty</p>
              <p className="text-xs text-gray-500 mb-5">
                {t('cart.empty', 'Add fresh produce directly from verified farmers.')}
              </p>
              <button
                type="button"
                onClick={() => {
                  closeCart();
                  navigate('/marketplace');
                }}
                className="btn-primary text-sm min-h-[44px]"
              >
                Browse Marketplace
              </button>
            </div>
          ) : (
            sellerGroups.map((group) => (
              <div
                key={group.farmerId}
                className="rounded-2xl border border-gray-200 bg-white overflow-hidden"
              >
                <div className="px-3.5 py-2.5 bg-[#F8F9F7] border-b border-gray-100 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Sprout className="w-4 h-4 text-[#15803D] shrink-0" />
                    <span className="text-xs font-semibold text-gray-900 truncate">
                      {stripDemoTag(group.farmerName)}
                    </span>
                  </div>
                  <span className="text-xs font-medium text-gray-700 tabular-nums">
                    {rupeesFromPaise(group.subtotalPaise)}
                  </span>
                </div>

                <div className="divide-y divide-gray-100">
                  {group.items.map((item) => (
                    <div key={item.productId} className="p-3.5 flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-gray-900 truncate">
                          {stripDemoTag(item.product.title)}
                        </p>
                        <p className="text-xs text-gray-500 tabular-nums">
                          {rupeesFromPaise(item.unitPricePaise)} / {item.product.unit}
                        </p>
                      </div>

                      {/* 44px touch-friendly quantity stepper */}
                      <div className="flex items-center gap-1.5 shrink-0">
                        <div className="inline-flex items-center rounded-xl border border-gray-200 bg-[#F8F9F7]">
                          <button
                            type="button"
                            onClick={() => updateQuantity(item.productId, item.saleUnits - 1)}
                            aria-label={`Decrease ${item.product.title}`}
                            className="w-9 h-9 flex items-center justify-center text-gray-700 hover:bg-gray-200 rounded-l-xl"
                          >
                            <Minus className="w-3.5 h-3.5" />
                          </button>
                          <span className="px-2.5 text-xs font-semibold tabular-nums text-gray-900">
                            {item.saleUnits}
                          </span>
                          <button
                            type="button"
                            onClick={() => updateQuantity(item.productId, item.saleUnits + 1)}
                            disabled={item.saleUnits >= item.availableSaleUnits}
                            aria-label={`Increase ${item.product.title}`}
                            className="w-9 h-9 flex items-center justify-center text-[#15803D] hover:bg-green-100 rounded-r-xl disabled:opacity-40"
                          >
                            <Plus className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() => removeFromCart(item.productId)}
                          aria-label={`Remove ${item.product.title}`}
                          className="w-9 h-9 rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50 flex items-center justify-center"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {!group.meetsMinOrder && (
                  <div className="px-3.5 py-2 bg-amber-50 border-t border-amber-100 text-[11px] text-amber-800">
                    Add {rupeesFromPaise(group.minOrderPaise - group.subtotalPaise)} more from{' '}
                    <strong>{stripDemoTag(group.farmerName)}</strong> to meet minimum farm order (
                    {rupeesFromPaise(group.minOrderPaise)}).
                  </div>
                )}
              </div>
            ))
          )}
        </div>

        {/* Footer */}
        {items.length > 0 && (
          <div className="p-4 border-t border-gray-200 bg-white pb-safe space-y-3">
            <div className="flex items-center justify-between text-sm">
              <span className="text-gray-600">Items Subtotal ({sellerGroups.length} farm seller{sellerGroups.length > 1 ? 's' : ''})</span>
              <span className="text-base font-semibold text-gray-900 tabular-nums">
                {rupeesFromPaise(subtotalPaise)}
              </span>
            </div>
            <button
              type="button"
              onClick={handleCheckout}
              disabled={!allSellersMeetMin}
              className="w-full min-h-[48px] btn-primary justify-center text-sm"
            >
              <span>{t('cart.proceedToCheckout', 'Proceed to Checkout')}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
