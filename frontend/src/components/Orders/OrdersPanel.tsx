import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronUp, CreditCard, Navigation, Phone, RotateCcw, Truck } from 'lucide-react';
import { ordersApi } from '../../api/orders';
import apiClient, { apiError } from '../../api/client';
import { useAuth } from '../../hooks/useAuth';
import { rupeesFromPaise, shortDate, stripDemoTag } from '../../lib/format';
import ErrorState from '../UI/ErrorState';
import LoadingSkeleton from '../UI/LoadingSkeleton';
import LandedBreakdownView from './LandedBreakdownView';
import LiveRiderMap from './LiveRiderMap';
import ReviewForm from './ReviewForm';
import PaymentCheckoutModal from '../Payments/PaymentCheckoutModal';
import { orderBadge, actionsFor } from '../../lib/orderUi';
import type { Order, OrderPaymentStatus, OrderStatus } from '../../types';

function paymentBadge(status?: OrderPaymentStatus): { label: string; className: string } {
  switch (status) {
    case 'PAID':
      return { label: 'Paid', className: 'badge-green' };
    case 'PENDING':
      return { label: 'Payment pending', className: 'badge-amber' };
    case 'FAILED':
      return { label: 'Payment failed', className: 'bg-red-50 text-red-700 border border-red-200' };
    case 'REFUNDED':
      return { label: 'Refunded', className: 'badge-gray' };
    default:
      return { label: 'Unpaid', className: 'badge-gray' };
  }
}

export default function OrdersPanel({ title = 'Orders', onChanged }: { title?: string; onChanged?: () => void }) {
  const { user } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ id: string; text: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<Order | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [returningOrderId, setReturningOrderId] = useState<string | null>(null);
  const [returnReason, setReturnReason] = useState('Quality issue upon inspection');
  const [payingOrder, setPayingOrder] = useState<Order | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    ordersApi.list({ limit: 20 })
      .then(({ data }) => setOrders(data.data))
      .catch((e) => setLoadError(apiError(e, 'Failed to load orders.').message))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);

  const toggle = async (o: Order) => {
    if (open === o.id) { setOpen(null); setDetail(null); return; }
    setOpen(o.id); setDetail(null);
    try { setDetail((await ordersApi.get(o.id)).data.order); } catch { setDetail(o); }
  };

  const act = async (o: Order, to: OrderStatus) => {
    setBusyId(o.id); setMsg(null);
    try {
      await ordersApi.updateStatus(o.id, to);
      load(); onChanged?.();
      if (open === o.id) setDetail((await ordersApi.get(o.id)).data.order);
    } catch (e) {
      setMsg({ id: o.id, text: apiError(e, 'Could not update the order.').message });
    } finally { setBusyId(null); }
  };

  const handleSubmitReturn = async (o: Order) => {
    const firstItem = o.items?.[0];
    if (!firstItem) return;
    setBusyId(o.id);
    setMsg(null);
    try {
      await apiClient.post(`/orders/${o.id}/return`, {
        orderItemId: firstItem.id,
        quantityReturned: firstItem.quantity,
        reason: returnReason.trim() || 'Produce quality mismatch',
      });
      setReturningOrderId(null);
      setMsg({ id: o.id, text: 'Return request submitted for farmer QC review.' });
      load();
      onChanged?.();
    } catch (e) {
      setMsg({ id: o.id, text: apiError(e, 'Could not submit return request.').message });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="card p-5">
      <h2 className="font-semibold mb-4">{title}</h2>
      {loading ? <LoadingSkeleton type="list" rows={3} /> : loadError ? (
        <ErrorState message={loadError} onRetry={load} />
      ) : orders.length === 0 ? (
        <p className="text-sm text-gray-500">No orders yet.</p>
      ) : (
        <div className="space-y-3">
          {orders.map((o) => {
            const item = o.items?.[0];
            const actions = actionsFor(user?.role, o);
            const iReviewed = o.reviews?.some((r) => r.reviewerId === user?.id);
            const other = stripDemoTag(user?.role === 'FARMER' ? o.buyer?.name : o.farmer?.name);
            const total = o.totalPaise != null ? rupeesFromPaise(o.totalPaise) : `₹${o.totalAmount.toLocaleString('en-IN')}`;
            const pBadge = paymentBadge(o.paymentStatus);
            const canPay =
              user?.role === 'BUYER' &&
              o.status !== 'CANCELLED' &&
              o.status !== 'COMPLETED' &&
              o.paymentStatus !== 'PAID' &&
              o.paymentStatus !== 'REFUNDED';
            const canTrack = o.status !== 'CANCELLED';
            const canReturn =
              user?.role === 'BUYER' &&
              (o.status === 'COMPLETED' || o.status === 'DELIVERED') &&
              Boolean(item?.id);
            const canDispatchAsFarmer =
              user?.role === 'FARMER' &&
              (o.status === 'READY' || o.status === 'ACCEPTED' || o.status === 'PROCESSING' || o.status === 'OUT_FOR_DELIVERY');

            return (
              <div key={o.id} className="py-2 border-b border-gray-100 last:border-0">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <button className="text-left min-w-0 flex-1" onClick={() => toggle(o)}>
                    <p className="text-sm font-medium text-gray-900 truncate">
                      {stripDemoTag(item?.product?.title) || `Order #${o.id.slice(-8)}`}
                    </p>
                    <p className="text-xs text-gray-500">
                      {user?.role === 'FARMER' ? 'from' : 'by'} {other} · {o.quantityKg ?? item?.quantity} {o.quantityKg != null ? 'kg' : item?.unit} · {total}
                      {o.fulfilment === 'BATCH' && ' · pooled'}
                    </p>
                  </button>
                  <div className="flex flex-wrap items-center gap-1.5 flex-shrink-0">
                    <span className={`badge text-xs ${pBadge.className}`}>{pBadge.label}</span>
                    <span className={`badge text-xs ${orderBadge(o.status)}`}>{o.status}</span>
                    {open === o.id ? <ChevronUp className="w-4 h-4 text-gray-400" /> : <ChevronDown className="w-4 h-4 text-gray-400" />}
                  </div>
                </div>

                {o.batch && (
                  <p className="text-[11px] text-gray-500 mt-1">
                    Batch {o.batch.status}: {o.batch.totalKg}/{o.batch.minKg} kg
                    {o.batch.status === 'OPEN' && ` · locks by ${shortDate(o.batch.cutoffAt)} or when full`}
                  </p>
                )}

                {(actions.length > 0 || canPay || canTrack || canReturn || canDispatchAsFarmer || (o.status === 'COMPLETED' && !iReviewed)) && (
                  <div className="flex flex-wrap gap-2 mt-2">
                    {canPay && (
                      <button
                        type="button"
                        disabled={busyId === o.id}
                        onClick={() => setPayingOrder(o)}
                        className="btn-primary text-xs"
                      >
                        <CreditCard className="w-3.5 h-3.5" /> Pay now
                      </button>
                    )}
                    {actions.map((a) => (
                      <button
                        key={a.to} disabled={busyId === o.id}
                        onClick={() => act(o, a.to)}
                        className={a.danger ? 'btn-secondary text-xs text-red-700' : 'btn-primary text-xs'}
                      >
                        {a.label}
                      </button>
                    ))}
                    {canDispatchAsFarmer && (
                      <Link
                        to="/rider"
                        className="btn-secondary text-xs inline-flex items-center gap-1"
                      >
                        <Truck className="w-3.5 h-3.5 text-green-700" />
                        Self-Delivery & OTP
                      </Link>
                    )}
                    {canTrack && (
                      <Link
                        to={`/orders/${o.id}/track`}
                        className="btn-secondary text-xs inline-flex items-center gap-1"
                      >
                        <Navigation className="w-3.5 h-3.5 text-green-700" />
                        Live map
                      </Link>
                    )}
                    {o.status === 'COMPLETED' && !iReviewed && user?.role !== 'ADMIN' && (
                      <button className="btn-secondary text-xs" onClick={() => setReviewing(reviewing === o.id ? null : o.id)}>Rate {other?.split(' ')[0]}</button>
                    )}
                    {canReturn && (
                      <button
                        type="button"
                        onClick={() => setReturningOrderId(returningOrderId === o.id ? null : o.id)}
                        className="btn-secondary text-xs inline-flex items-center gap-1"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Request Return
                      </button>
                    )}
                  </div>
                )}
                {msg?.id === o.id && <p className="text-xs text-green-700 font-medium mt-1">{msg.text}</p>}
                {reviewing === o.id && (
                  <ReviewForm orderId={o.id} counterparty={other || 'them'} onDone={() => { setReviewing(null); load(); }} />
                )}
                {returningOrderId === o.id && (
                  <div className="mt-2 rounded-xl border border-gray-200 bg-[#F8F9F7] p-3 space-y-2">
                    <label className="block text-xs font-medium text-gray-800">
                      Reason for return / refund request
                    </label>
                    <input
                      type="text"
                      value={returnReason}
                      onChange={(e) => setReturnReason(e.target.value)}
                      className="w-full h-9 px-3 rounded-lg bg-white border border-gray-300 text-xs text-gray-900"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setReturningOrderId(null)}
                        className="btn-secondary text-xs py-1.5 px-3"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={busyId === o.id}
                        onClick={() => handleSubmitReturn(o)}
                        className="btn-primary text-xs py-1.5 px-3"
                      >
                        Submit Return Request
                      </button>
                    </div>
                  </div>
                )}

                {open === o.id && (
                  <div className="mt-3 rounded-lg bg-gray-50 border border-gray-200 p-3 space-y-3">
                    {!detail ? <LoadingSkeleton type="text" rows={3} /> : (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          {detail.contactVisible ? (
                            <p className="text-xs text-gray-700 flex items-center gap-1.5">
                              <Phone className="w-3.5 h-3.5" />
                              {user?.role === 'FARMER' ? 'Buyer' : 'Farmer'} mobile:{' '}
                              <strong>{(user?.role === 'FARMER' ? detail.buyer?.mobile : detail.farmer?.mobile) ?? 'not provided'}</strong>
                            </p>
                          ) : (
                            <p className="text-xs text-gray-500">Contact details are shared only after the farmer accepts the order.</p>
                          )}
                          {canTrack && (
                            <Link
                              to={`/orders/${o.id}/track`}
                              className="text-xs font-medium text-green-700 hover:underline inline-flex items-center gap-1"
                            >
                              Open full tracking page →
                            </Link>
                          )}
                        </div>
                        {canTrack && (
                          <LiveRiderMap
                            orderId={o.id}
                            compact={true}
                            onOrderUpdated={() => {
                              load();
                              onChanged?.();
                            }}
                          />
                        )}
                        {detail.latestPayment && (
                          <div className="rounded border border-gray-200 bg-white px-3 py-2 text-xs text-gray-700 space-y-0.5">
                            <p className="font-medium">
                              Payment: {detail.latestPayment.status}
                              {detail.latestPayment.method ? ` via ${detail.latestPayment.method}` : ''}
                              {detail.latestPayment.provider && detail.latestPayment.provider !== 'TEST_GATEWAY'
                                ? ` (${detail.latestPayment.provider})`
                                : ''}
                            </p>
                            {detail.latestPayment.gatewayPaymentId && (
                              <p className="text-[11px] text-gray-500 font-mono">Transaction: {detail.latestPayment.gatewayPaymentId}</p>
                            )}
                            {detail.latestPayment.refundId && (
                              <p className="text-[11px] text-gray-600 font-mono">Refund: {detail.latestPayment.refundId}</p>
                            )}
                            {detail.latestPayment.failureReason && detail.latestPayment.status === 'FAILED' && (
                              <p className="text-[11px] text-red-600">{detail.latestPayment.failureReason}</p>
                            )}
                          </div>
                        )}
                        {detail.landed ? <LandedBreakdownView landed={detail.landed} showAssumptions={false} /> : (
                          <p className="text-xs text-gray-500">Standard per-unit order total.</p>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {payingOrder && (
        <PaymentCheckoutModal
          order={payingOrder}
          onClose={() => setPayingOrder(null)}
          onSuccess={() => {
            load();
            onChanged?.();
          }}
          onFailed={() => {
            load();
          }}
        />
      )}
    </div>
  );
}
