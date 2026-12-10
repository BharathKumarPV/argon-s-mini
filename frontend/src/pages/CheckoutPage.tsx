import { useState, useEffect, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  MapPin,
  Sprout,
  AlertCircle,
  Calendar,
  Clock,
  Tag,
  CheckCircle2,
  ArrowLeft,
  Loader2,
  CreditCard,
} from 'lucide-react';
import apiClient, { apiError } from '../api/client';
import { useCart } from '../context/CartContext';
import { useDeliveryLocation } from '../context/LocationContext';
import { useAuth } from '../hooks/useAuth';
import { rupeesFromPaise, stripDemoTag } from '../lib/format';
import PaymentCheckoutModal from '../components/Payments/PaymentCheckoutModal';
import type { Order } from '../types';

interface SellerServiceabilityEvaluation {
  farmerId: string;
  farmerName: string;
  serviceable: boolean;
  blockingGate?: string;
  blockingReason?: string;
  roadDistanceKm: number;
  durationMins: number;
  distanceMode: string;
  deliveryFeePaise: number;
  minOrderPaise: number;
  availableSlots: string[];
}

interface QuoteResponse {
  serviceDate: string;
  slotLabel: string;
  couponCode: string | null;
  serviceability: {
    allServiceable: boolean;
    serviceDate: string;
    sellers: SellerServiceabilityEvaluation[];
  };
  financial: {
    itemsSubtotalPaise: number;
    deliveryFeePaise: number;
    handlingFeePaise: number;
    platformFeePaise: number;
    discountPaise: number;
    taxPaise: number;
    totalPaise: number;
    sellerOrders: Array<{
      farmerId: string;
      itemsSubtotalPaise: number;
      deliveryFeePaise: number;
      handlingFeePaise: number;
      platformFeePaise: number;
      discountPaise: number;
      taxPaise: number;
      totalPaise: number;
      items: Array<{
        productId: string;
        title: string;
        unit: string;
        saleUnits: number;
        unitPricePaise: number;
        lineSubtotalPaise: number;
        allocatedDiscountPaise: number;
        allocatedTaxPaise: number;
        lineTotalPaise: number;
      }>;
    }>;
  };
}

export default function CheckoutPage() {
  const { items, sellerGroups, subtotalPaise, refreshCart, clearCart } = useCart();
  const { addresses, selectedAddress, isLoadingAddresses, openAddressModal, saveNewAddress } =
    useDeliveryLocation();
  const { isAuthenticated, user } = useAuth();
  const navigate = useNavigate();

  const [serviceDate, setServiceDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [slotLabel, setSlotLabel] = useState('07:00-10:00');
  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState<string | undefined>(undefined);

  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [isQuoting, setIsQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);

  const [isPlacingOrder, setIsPlacingOrder] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [createdOrderForPayment, setCreatedOrderForPayment] = useState<Order | null>(null);

  const ensurePersistedAddressId = useCallback(
    async (forceRecreate = false): Promise<string | null> => {
      if (!selectedAddress || typeof selectedAddress.id !== 'string') return null;

      const isLocalId =
        selectedAddress.id.startsWith('local-') || selectedAddress.id.startsWith('guest_');
      const existsInServerList = addresses.some((a) => a.id === selectedAddress.id);

      if (!forceRecreate && !isLocalId && existsInServerList) {
        return selectedAddress.id;
      }

      if (!isAuthenticated) return null;

      const saved = await saveNewAddress({
        label: selectedAddress.label || 'Home',
        recipientName: selectedAddress.recipientName || user?.name || 'Customer',
        phone: selectedAddress.phone || '+919876543210',
        line1: selectedAddress.line1,
        city: selectedAddress.city,
        district: selectedAddress.district || selectedAddress.city,
        state: selectedAddress.state,
        pincode: selectedAddress.pincode,
        latitude: selectedAddress.latitude,
        longitude: selectedAddress.longitude,
        isDefault: true,
      });
      if (!saved?.id || saved.id.startsWith('local-') || saved.id.startsWith('guest_')) {
        return null;
      }
      return saved.id;
    },
    [selectedAddress, addresses, isAuthenticated, saveNewAddress, user?.name]
  );

  const loadQuote = useCallback(async () => {
    if (!isAuthenticated || isLoadingAddresses || items.length === 0 || !selectedAddress) {
      setQuote(null);
      return;
    }
    setIsQuoting(true);
    setQuoteError(null);
    const requestQuote = async (addrId: string) =>
      apiClient.post<QuoteResponse>('/checkout/quote', {
        addressId: addrId,
        serviceDate,
        slotLabel,
        couponCode: appliedCoupon,
        items: items.map((i) => ({
          productId: i.productId,
          saleUnits: i.saleUnits,
        })),
      });

    try {
      const addrId = await ensurePersistedAddressId(false);
      if (!addrId) {
        setQuote(null);
        return;
      }

      let data: QuoteResponse;
      try {
        const res = await requestQuote(addrId);
        data = res.data;
      } catch (firstErr) {
        const parsedErr = apiError(firstErr, '');
        if (parsedErr.code === 'ADDRESS_NOT_FOUND' || parsedErr.status === 404) {
          const recreatedId = await ensurePersistedAddressId(true);
          if (!recreatedId) throw firstErr;
          const retryRes = await requestQuote(recreatedId);
          data = retryRes.data;
        } else {
          throw firstErr;
        }
      }

      if (
        !data ||
        typeof data !== 'object' ||
        !Array.isArray(data.serviceability?.sellers) ||
        !Array.isArray(data.financial?.sellerOrders)
      ) {
        setQuote(null);
        setQuoteError('Could not calculate delivery quote for this address.');
        return;
      }

      setQuote(data);
    } catch (err) {
      setQuote(null);
      setQuoteError(apiError(err, 'Could not calculate delivery quote for this address.').message);
    } finally {
      setIsQuoting(false);
    }
  }, [
    isAuthenticated,
    isLoadingAddresses,
    items,
    selectedAddress,
    ensurePersistedAddressId,
    serviceDate,
    slotLabel,
    appliedCoupon,
  ]);

  useEffect(() => {
    loadQuote();
  }, [loadQuote]);

  const handlePlaceOrderGroup = async () => {
    if (!isAuthenticated) {
      navigate('/login', { state: { from: { pathname: '/checkout' } } });
      return;
    }
    setOrderError(null);
    setIsPlacingOrder(true);
    try {
      const addrId = await ensurePersistedAddressId(false);
      if (!addrId) {
        openAddressModal();
        return;
      }

      const submitOrder = async (targetAddressId: string) => {
        const idemKey = `chk_${user?.id ?? 'guest'}_${Date.now()}`;
        return apiClient.post<{
          order: Order;
          orders: Order[];
        }>(
          '/checkout/order-group',
          {
            addressId: targetAddressId,
            serviceDate,
            slotLabel,
            couponCode: appliedCoupon,
            paymentMethod: 'UPI',
            items: items.map((i) => ({
              productId: i.productId,
              saleUnits: i.saleUnits,
            })),
          },
          {
            headers: { 'Idempotency-Key': idemKey },
          }
        );
      };

      let data: { order: Order; orders: Order[] };
      try {
        const res = await submitOrder(addrId);
        data = res.data;
      } catch (firstErr) {
        const parsedErr = apiError(firstErr, '');
        if (parsedErr.code === 'ADDRESS_NOT_FOUND' || parsedErr.status === 404) {
          const recreatedId = await ensurePersistedAddressId(true);
          if (!recreatedId) throw firstErr;
          const retryRes = await submitOrder(recreatedId);
          data = retryRes.data;
        } else {
          throw firstErr;
        }
      }

      await clearCart();
      await refreshCart();
      if (data?.order) {
        setCreatedOrderForPayment(data.order);
      } else {
        navigate('/buyer-dashboard');
      }
    } catch (err) {
      setOrderError(apiError(err, 'Could not place order. Please review stock and serviceability.').message);
    } finally {
      setIsPlacingOrder(false);
    }
  };

  if (items.length === 0 && !createdOrderForPayment) {
    return (
      <div className="page-container max-w-3xl">
        <div className="card p-8 text-center">
          <Sprout className="w-10 h-10 text-[#15803D] mx-auto mb-3" />
          <h1 className="text-lg font-semibold text-gray-900 mb-1">Your basket is empty</h1>
          <p className="text-sm text-gray-500 mb-5">
            Add fresh farm produce from the Marketplace before checking out.
          </p>
          <Link to="/marketplace" className="btn-primary text-sm">
            Explore Marketplace
          </Link>
        </div>
      </div>
    );
  }

  const quotedSellers = Array.isArray(quote?.serviceability?.sellers)
    ? quote.serviceability.sellers
    : [];
  const quotedSellerOrders = Array.isArray(quote?.financial?.sellerOrders)
    ? quote.financial.sellerOrders
    : [];

  return (
    <div className="page-container max-w-6xl">
      <div className="mb-6">
        <Link to="/marketplace" className="text-xs font-medium text-[#15803D] hover:underline inline-flex items-center gap-1 mb-2">
          <ArrowLeft className="w-3.5 h-3.5" /> Continue shopping
        </Link>
        <h1 className="section-heading">Multi-Farmer Checkout</h1>
        <p className="text-sm text-gray-500">
          Review per-farm road-distance delivery fees, select your delivery slot, and pay securely in one grouped transaction.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left column: Address, Slot, Per-Seller Shipments */}
        <div className="lg:col-span-7 space-y-4">
          {/* Delivery Address Card */}
          <div className="card p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-green-50 text-[#15803D] flex items-center justify-center shrink-0">
                  <MapPin className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-gray-900">
                      Deliver to: {selectedAddress?.label || 'Home'}
                    </h2>
                    <span className="badge badge-green tabular-nums">{selectedAddress?.pincode}</span>
                  </div>
                  <p className="text-xs text-gray-700 mt-1">
                    {selectedAddress?.recipientName} ({selectedAddress?.phone})
                  </p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {selectedAddress?.line1}, {selectedAddress?.city}, {selectedAddress?.state}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={openAddressModal}
                className="btn-secondary text-xs min-h-[38px]"
              >
                Change Address
              </button>
            </div>
          </div>

          {/* Delivery Date & Time Slot */}
          <div className="card p-5">
            <h2 className="text-sm font-semibold text-gray-900 mb-3 flex items-center gap-2">
              <Calendar className="w-4 h-4 text-[#15803D]" /> Delivery Date & Window
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Delivery Date</label>
                <input
                  type="date"
                  value={serviceDate}
                  min={new Date().toISOString().slice(0, 10)}
                  onChange={(e) => setServiceDate(e.target.value)}
                  className="input min-h-[42px]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Preferred Slot</label>
                <div className="grid grid-cols-2 gap-2">
                  {['07:00-10:00', '16:00-19:00'].map((slot) => (
                    <button
                      key={slot}
                      type="button"
                      onClick={() => setSlotLabel(slot)}
                      className={`min-h-[42px] px-2.5 rounded-lg text-xs font-medium border flex items-center justify-center gap-1 ${
                        slotLabel === slot
                          ? 'bg-green-50 border-[#15803D] text-[#15803D]'
                          : 'bg-white border-gray-200 text-gray-700'
                      }`}
                    >
                      <Clock className="w-3.5 h-3.5" />
                      <span>{slot}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Per-Seller Shipment Breakdown */}
          {quotedSellers.length > 0
            ? quotedSellers.map((seller) => {
                const sellerFinancial = quotedSellerOrders.find(
                  (so) => so.farmerId === seller.farmerId
                );
                return (
                  <div key={seller.farmerId} className="card p-5 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
                      <div className="flex items-center gap-2">
                        <Sprout className="w-4 h-4 text-[#15803D]" />
                        <span className="text-sm font-semibold text-gray-900">
                          {stripDemoTag(seller.farmerName)}
                        </span>
                        <span className="text-xs text-gray-500 tabular-nums">
                          ({seller.roadDistanceKm} km · ~{seller.durationMins} mins)
                        </span>
                      </div>
                      {seller.serviceable ? (
                        <span className="badge badge-green inline-flex items-center gap-1">
                          <CheckCircle2 className="w-3 h-3" /> Serviceable
                        </span>
                      ) : (
                        <span className="badge badge-red">{seller.blockingGate}</span>
                      )}
                    </div>

                    {!seller.serviceable && seller.blockingReason && (
                      <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                        {seller.blockingReason}
                      </div>
                    )}

                    <div className="divide-y divide-gray-100">
                      {(sellerFinancial?.items ?? []).map((it) => (
                        <div key={it.productId} className="py-2 flex items-center justify-between text-xs">
                          <div>
                            <p className="font-medium text-gray-900">{stripDemoTag(it.title)}</p>
                            <p className="text-gray-500 tabular-nums">
                              {it.saleUnits} × {rupeesFromPaise(it.unitPricePaise)} / {it.unit}
                            </p>
                          </div>
                          <span className="font-semibold text-gray-900 tabular-nums">
                            {rupeesFromPaise(it.lineSubtotalPaise)}
                          </span>
                        </div>
                      ))}
                    </div>

                    {sellerFinancial && (
                      <div className="pt-2 border-t border-gray-100 flex items-center justify-between text-xs text-gray-600">
                        <span>
                          Delivery fee: <strong>{rupeesFromPaise(sellerFinancial.deliveryFeePaise)}</strong>
                        </span>
                        <span>
                          Farm shipment total:{' '}
                          <strong className="text-gray-900">{rupeesFromPaise(sellerFinancial.totalPaise)}</strong>
                        </span>
                      </div>
                    )}
                  </div>
                );
              })
            : sellerGroups.map((group) => (
                <div key={group.farmerId} className="card p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
                    <div className="flex items-center gap-2">
                      <Sprout className="w-4 h-4 text-[#15803D]" />
                      <span className="text-sm font-semibold text-gray-900">
                        {stripDemoTag(group.farmerName)}
                      </span>
                    </div>
                    <span className="text-xs font-medium text-gray-600 tabular-nums">
                      Subtotal: {rupeesFromPaise(group.subtotalPaise)}
                    </span>
                  </div>
                  <div className="divide-y divide-gray-100">
                    {group.items.map((it) => {
                      const effectiveUnitPaise =
                        typeof it.unitPricePaise === 'number' && Number.isFinite(it.unitPricePaise)
                          ? it.unitPricePaise
                          : Math.round(it.lineSubtotalPaise / Math.max(1, it.saleUnits));
                      return (
                        <div key={it.productId} className="py-2 flex items-center justify-between text-xs">
                          <div>
                            <p className="font-medium text-gray-900">{stripDemoTag(it.product.title)}</p>
                            <p className="text-gray-500 tabular-nums">
                              {it.saleUnits} × {rupeesFromPaise(effectiveUnitPaise)} / {it.product.unit}
                            </p>
                          </div>
                          <span className="font-semibold text-gray-900 tabular-nums">
                            {rupeesFromPaise(it.lineSubtotalPaise)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
        </div>

        {/* Right column: Coupon & All-In Payment Summary */}
        <div className="lg:col-span-5 space-y-4">
          <div className="card p-5 space-y-4">
            <h2 className="text-base font-semibold text-gray-900">Order & Fee Summary</h2>

            {/* Coupon Box */}
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Tag className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={couponInput}
                  onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                  placeholder="Promo code (e.g. KISAN50, FRESH10)"
                  className="input pl-9 min-h-[42px] text-xs uppercase"
                />
              </div>
              <button
                type="button"
                onClick={() => setAppliedCoupon(couponInput.trim() || undefined)}
                className="btn-secondary text-xs min-h-[42px]"
              >
                Apply
              </button>
            </div>

            {isQuoting ? (
              <div className="py-6 flex items-center justify-center gap-2 text-xs text-gray-500">
                <Loader2 className="w-4 h-4 animate-spin text-[#15803D]" />
                <span>Calculating road-distance delivery fees & taxes...</span>
              </div>
            ) : quoteError ? (
              <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-xs text-red-700 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{quoteError}</span>
              </div>
            ) : quote?.financial ? (
              <dl className="space-y-2 text-xs border-t border-gray-100 pt-3">
                <div className="flex justify-between text-gray-600">
                  <dt>Produce Subtotal</dt>
                  <dd className="font-medium text-gray-900 tabular-nums">
                    {rupeesFromPaise(quote.financial.itemsSubtotalPaise)}
                  </dd>
                </div>
                <div className="flex justify-between text-gray-600">
                  <dt>Delivery Fees ({quotedSellerOrders.length} farm{quotedSellerOrders.length > 1 ? 's' : ''})</dt>
                  <dd className="font-medium text-gray-900 tabular-nums">
                    {rupeesFromPaise(quote.financial.deliveryFeePaise)}
                  </dd>
                </div>
                <div className="flex justify-between text-gray-600">
                  <dt>Handling & Packaging</dt>
                  <dd className="font-medium text-gray-900 tabular-nums">
                    {rupeesFromPaise(quote.financial.handlingFeePaise)}
                  </dd>
                </div>
                <div className="flex justify-between text-gray-600">
                  <dt>Platform Fee</dt>
                  <dd className="font-medium text-gray-900 tabular-nums">
                    {rupeesFromPaise(quote.financial.platformFeePaise)}
                  </dd>
                </div>
                {quote.financial.discountPaise > 0 && (
                  <div className="flex justify-between text-[#15803D]">
                    <dt>Coupon Discount ({appliedCoupon})</dt>
                    <dd className="font-semibold tabular-nums">
                      -{rupeesFromPaise(quote.financial.discountPaise)}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between text-gray-600">
                  <dt>Applicable GST</dt>
                  <dd className="font-medium text-gray-900 tabular-nums">
                    {rupeesFromPaise(quote.financial.taxPaise)}
                  </dd>
                </div>
                <div className="flex justify-between text-sm font-semibold text-gray-900 border-t border-gray-200 pt-2.5">
                  <dt>Total Payable</dt>
                  <dd className="text-base text-[#15803D] tabular-nums">
                    {rupeesFromPaise(quote.financial.totalPaise)}
                  </dd>
                </div>
              </dl>
            ) : (
              <dl className="space-y-2 text-xs border-t border-gray-100 pt-3">
                <div className="flex justify-between text-gray-600">
                  <dt>Produce Subtotal ({sellerGroups.length} farm{sellerGroups.length > 1 ? 's' : ''})</dt>
                  <dd className="font-medium text-gray-900 tabular-nums">
                    {rupeesFromPaise(subtotalPaise)}
                  </dd>
                </div>
              </dl>
            )}

            {orderError && (
              <div
                role="alert"
                className="rounded-xl bg-red-50 border border-red-200 p-3 text-xs text-red-700 flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{orderError}</span>
              </div>
            )}

            <button
              type="button"
              onClick={handlePlaceOrderGroup}
              disabled={
                isPlacingOrder ||
                isQuoting ||
                (quote?.serviceability != null && !quote.serviceability.allServiceable)
              }
              className="w-full min-h-[48px] btn-primary justify-center text-sm"
            >
              <CreditCard className="w-4 h-4" />
              <span>
                {isPlacingOrder
                  ? 'Reserving Stock & Initializing Payment...'
                  : !isAuthenticated
                    ? 'Sign in to Place Order'
                    : quote?.financial
                      ? `Place Order & Pay ${rupeesFromPaise(quote.financial.totalPaise)}`
                      : 'Place Order & Pay'}
              </span>
            </button>
          </div>
        </div>
      </div>

      {createdOrderForPayment && (
        <PaymentCheckoutModal
          order={createdOrderForPayment}
          onClose={() => {
            setCreatedOrderForPayment(null);
            navigate('/buyer-dashboard');
          }}
          onSuccess={() => {
            const targetId = createdOrderForPayment.id;
            setCreatedOrderForPayment(null);
            navigate(`/orders/${targetId}/track`);
          }}
          onFailed={() => {
            // Allow customer to retry inside modal or from Buyer Dashboard
          }}
        />
      )}
    </div>
  );
}
