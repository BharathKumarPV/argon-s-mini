import { useEffect, useState, useCallback } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Package, Phone, ShieldCheck, Plus, Minus, Maximize2, KeyRound, RefreshCw } from 'lucide-react';
import { ordersApi } from '../api/orders';
import apiClient, { apiError } from '../api/client';
import { useAuth } from '../hooks/useAuth';
import { rupeesFromPaise, shortDate, stripDemoTag } from '../lib/format';
import { orderBadge } from '../lib/orderUi';
import LiveRiderMap from '../components/Orders/LiveRiderMap';
import LandedBreakdownView from '../components/Orders/LandedBreakdownView';
import LoadingSkeleton from '../components/UI/LoadingSkeleton';
import ErrorState from '../components/UI/ErrorState';
import type { Order } from '../types';

interface DeliveryOtpInfo {
  code?: string | null;
  expiresAt: string;
  verifiedAt?: string | null;
}

export default function OrderTrackingPage() {
  const { id } = useParams<{ id: string }>();
  const { user } = useAuth();
  const [order, setOrder] = useState<Order | null>(null);
  const [deliveryOtp, setDeliveryOtp] = useState<DeliveryOtpInfo | null>(null);
  const [otpResending, setOtpResending] = useState(false);
  const [otpFeedback, setOtpFeedback] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [fitToViewTrigger, setFitToViewTrigger] = useState(0);
  const [zoomInTrigger, setZoomInTrigger] = useState(0);
  const [zoomOutTrigger, setZoomOutTrigger] = useState(0);

  const loadOrder = useCallback(() => {
    if (!id) return;
    setLoading(true);
    setError(null);
    ordersApi
      .get(id)
      .then(({ data }) => {
        setOrder(data.order);
        apiClient
          .get<{ deliveryOtp?: DeliveryOtpInfo | null }>(`/tracking/${id}`)
          .then((res) => {
            if (res.data?.deliveryOtp) setDeliveryOtp(res.data.deliveryOtp);
          })
          .catch(() => undefined);
      })
      .catch((e) => setError(apiError(e, 'Could not load order details.').message))
      .finally(() => setLoading(false));
  }, [id]);

  useEffect(() => {
    loadOrder();
  }, [loadOrder]);

  const handleResendOtp = async () => {
    if (!id) return;
    setOtpResending(true);
    setOtpFeedback(null);
    try {
      const { data } = await apiClient.post<{ otpCode?: string; expiresAt: string }>(`/orders/${id}/delivery/otp/resend`);
      setDeliveryOtp({
        code: data.otpCode ?? deliveryOtp?.code ?? null,
        expiresAt: data.expiresAt,
      });
      setOtpFeedback('A fresh 6-digit Delivery Handoff OTP has been generated.');
    } catch (err) {
      setOtpFeedback(apiError(err, 'Could not resend OTP right now.').message);
    } finally {
      setOtpResending(false);
    }
  };

  const dashboardPath =
    user?.role === 'FARMER'
      ? '/farmer-dashboard'
      : user?.role === 'ADMIN'
      ? '/admin-dashboard'
      : '/buyer-dashboard';

  if (loading) {
    return (
      <div className="page-container">
        <LoadingSkeleton type="map" rows={4} />
      </div>
    );
  }

  if (error || !order || !id) {
    return (
      <div className="page-container">
        <div className="mb-4">
          <Link to={dashboardPath} className="text-sm text-green-700 hover:underline inline-flex items-center gap-1">
            <ArrowLeft className="w-4 h-4" /> Back to dashboard
          </Link>
        </div>
        <ErrorState message={error || 'Order not found.'} onRetry={loadOrder} />
      </div>
    );
  }

  const item = order.items?.[0];
  const title = stripDemoTag(item?.product?.title) || `Order #${order.id.slice(-8)}`;
  const total =
    order.totalPaise != null
      ? rupeesFromPaise(order.totalPaise)
      : `₹${order.totalAmount.toLocaleString('en-IN')}`;
  const counterpartyLabel = user?.role === 'FARMER' ? 'Buyer' : 'Farmer';
  const counterpartyName = stripDemoTag(
    user?.role === 'FARMER' ? order.buyer?.name : order.farmer?.name
  );
  const counterpartyPhone =
    user?.role === 'FARMER' ? order.buyer?.mobile : order.farmer?.mobile;

  return (
    <div className="page-container space-y-6">
      {/* Breadcrumb & Order summary header with map zoom and Fit to view controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link
            to={dashboardPath}
            className="text-xs font-medium text-green-700 hover:underline inline-flex items-center gap-1 mb-1"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Back to {user?.role === 'FARMER' ? 'Farmer' : user?.role === 'ADMIN' ? 'Admin' : 'Buyer'} Dashboard
          </Link>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="section-heading mb-0">{title}</h1>
            <span className={`badge text-xs ${orderBadge(order.status)}`}>{order.status}</span>
            {order.fulfilment === 'BATCH' && (
              <span className="badge badge-green text-xs">Pooled Batch</span>
            )}
          </div>
          <p className="text-xs text-gray-500 mt-1 tabular-nums">
            Order #{order.id.slice(-8)} · Placed {shortDate(order.createdAt)} ·{' '}
            {order.quantityKg ?? item?.quantity} {order.quantityKg != null ? 'kg' : item?.unit} ·{' '}
            <strong className="text-gray-800">{total}</strong>
          </p>
        </div>

        {/* Page-level Map Zoom Controls & Fit to view button */}
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Order tracking map controls">
          <button
            type="button"
            onClick={() => setZoomInTrigger((n) => n + 1)}
            aria-label="Zoom in map"
            className="btn-secondary text-xs py-1.5 px-2.5 inline-flex items-center gap-1 whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Zoom in</span>
          </button>
          <button
            type="button"
            onClick={() => setZoomOutTrigger((n) => n + 1)}
            aria-label="Zoom out map"
            className="btn-secondary text-xs py-1.5 px-2.5 inline-flex items-center gap-1 whitespace-nowrap"
          >
            <Minus className="w-3.5 h-3.5" />
            <span>Zoom out</span>
          </button>
          <button
            type="button"
            onClick={() => setFitToViewTrigger((n) => n + 1)}
            className="btn-primary text-xs py-1.5 px-3 inline-flex items-center gap-1.5 whitespace-nowrap"
            title="Center the map view between the farmer's origin and the buyer's destination"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            <span>Fit to view</span>
          </button>
        </div>
      </div>

      {/* Buyer Delivery Handoff OTP Banner */}
      {user?.role === 'BUYER' && (order.status === 'OUT_FOR_DELIVERY' || order.status === 'READY' || deliveryOtp) && (
        <div
          data-testid="delivery-otp-card"
          className="rounded-2xl border border-green-700/25 bg-green-50/70 p-4 flex flex-wrap items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-green-700 text-white flex items-center justify-center shrink-0">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-green-800">
                Delivery Handoff OTP (Share only upon physical receipt)
              </p>
              {deliveryOtp?.code ? (
                <p className="text-2xl font-bold tracking-[0.25em] text-gray-900 font-mono mt-0.5">
                  {deliveryOtp.code}
                </p>
              ) : (
                <p className="text-xs text-gray-700 mt-0.5">
                  Your 6-digit handoff PIN is active for 4 hours once the rider starts delivery. Tap &ldquo;Resend / View PIN&rdquo; to refresh.
                </p>
              )}
              {deliveryOtp?.expiresAt && (
                <p className="text-[11px] text-gray-600 mt-0.5">
                  Valid until {new Date(deliveryOtp.expiresAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                </p>
              )}
              {otpFeedback && <p className="text-xs text-green-800 font-medium mt-1">{otpFeedback}</p>}
            </div>
          </div>

          <button
            type="button"
            disabled={otpResending}
            onClick={handleResendOtp}
            className="btn-secondary text-xs py-2 px-3 inline-flex items-center gap-1.5 bg-white"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-green-700 ${otpResending ? 'animate-spin' : ''}`} />
            <span>{otpResending ? 'Refreshing...' : 'Resend / View PIN'}</span>
          </button>
        </div>
      )}

      {/* Live Rider Tracking Map */}
      <LiveRiderMap
        orderId={id}
        compact={false}
        onOrderUpdated={loadOrder}
        externalFitTrigger={fitToViewTrigger}
        externalZoomInTrigger={zoomInTrigger}
        externalZoomOutTrigger={zoomOutTrigger}
      />

      {/* Order & Counterparty Details Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="card p-5 space-y-3 lg:col-span-1">
          <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
            <Package className="w-4 h-4 text-green-700" /> Shipment Details
          </h2>
          <dl className="space-y-2 text-xs">
            <div className="flex justify-between gap-2 py-1 border-b border-gray-100">
              <dt className="text-gray-500">{counterpartyLabel}</dt>
              <dd className="font-medium text-gray-900">{counterpartyName || 'Verified Participant'}</dd>
            </div>
            <div className="flex justify-between gap-2 py-1 border-b border-gray-100">
              <dt className="text-gray-500">Quantity</dt>
              <dd className="font-medium text-gray-900 tabular-nums">
                {order.quantityKg ?? item?.quantity} {order.quantityKg != null ? 'kg' : item?.unit}
              </dd>
            </div>
            <div className="flex justify-between gap-2 py-1 border-b border-gray-100">
              <dt className="text-gray-500">Fulfilment Mode</dt>
              <dd className="font-medium text-gray-900">
                {order.fulfilment === 'BATCH' ? 'Pooled Cluster Truck (BATCH)' : 'Direct Dispatch (SINGLE)'}
              </dd>
            </div>
            <div className="flex justify-between gap-2 py-1 border-b border-gray-100">
              <dt className="text-gray-500">Last-Mile</dt>
              <dd className="font-medium text-gray-900">
                {order.lastMile === 'COMMUNITY_DROP' ? 'Community Drop Point' : 'Doorstep Delivery'}
              </dd>
            </div>
            <div className="flex justify-between gap-2 py-1">
              <dt className="text-gray-500">Total Landed Value</dt>
              <dd className="font-semibold text-gray-900 tabular-nums">{total}</dd>
            </div>
          </dl>

          <div className="pt-2 border-t border-gray-100">
            {order.contactVisible ? (
              <p className="text-xs text-gray-700 flex items-center gap-1.5">
                <Phone className="w-3.5 h-3.5 text-green-700" />
                {counterpartyLabel} mobile:{' '}
                <strong className="tabular-nums">{counterpartyPhone ?? 'Not provided'}</strong>
              </p>
            ) : (
              <p className="text-xs text-gray-500 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                Counterparty & driver phone numbers unlock once the order is accepted.
              </p>
            )}
          </div>
        </div>

        <div className="card p-5 lg:col-span-2">
          <h2 className="text-sm font-semibold text-gray-900 mb-3">All-In Landed Cost Breakdown</h2>
          {order.landed ? (
            <LandedBreakdownView landed={order.landed} showAssumptions={true} />
          ) : (
            <p className="text-xs text-gray-500">Standard per-unit order settlement: {total}</p>
          )}
        </div>
      </div>
    </div>
  );
}
