import { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import {
  Truck,
  Navigation,
  Clock,
  CheckCircle2,
  XCircle,
  Package,
  ArrowUpRight,
} from 'lucide-react';
import { ordersApi } from '../../api/orders';
import { apiError } from '../../api/client';
import { useAuth } from '../../hooks/useAuth';
import { rupeesFromPaise, shortDate, stripDemoTag } from '../../lib/format';
import { orderBadge } from '../../lib/orderUi';
import LoadingSkeleton from '../UI/LoadingSkeleton';
import ErrorState from '../UI/ErrorState';
import type { DeliveryTrackingStatus, Order } from '../../types';

export interface ShipmentStatusDescriptor {
  stageKey: DeliveryTrackingStatus | 'AWAITING_ACCEPTANCE' | 'CANCELLED';
  label: string;
  badgeClass: string;
  stepProgress: number; // 0 to 5
  isActiveDelivery: boolean;
}

function deriveShipmentStatus(order: Order): ShipmentStatusDescriptor {
  if (order.status === 'CANCELLED') {
    return {
      stageKey: 'CANCELLED',
      label: 'Shipment Cancelled',
      badgeClass: 'badge-gray text-gray-500',
      stepProgress: 0,
      isActiveDelivery: false,
    };
  }

  const trackingStatus = order.deliveryTracking?.status;

  if (order.status === 'COMPLETED' || trackingStatus === 'DELIVERED' || order.batch?.status === 'DELIVERED') {
    return {
      stageKey: 'DELIVERED',
      label: 'Delivered',
      badgeClass: 'badge-green',
      stepProgress: 5,
      isActiveDelivery: false,
    };
  }

  if (trackingStatus === 'NEAR_DROP') {
    return {
      stageKey: 'NEAR_DROP',
      label: 'Near Drop-Off',
      badgeClass: 'badge-green',
      stepProgress: 4,
      isActiveDelivery: true,
    };
  }

  if (trackingStatus === 'IN_TRANSIT' || order.status === 'READY' || order.batch?.status === 'DISPATCHED') {
    return {
      stageKey: 'IN_TRANSIT',
      label: 'In Transit',
      badgeClass: 'badge-green',
      stepProgress: 3,
      isActiveDelivery: true,
    };
  }

  if (trackingStatus === 'PICKED_UP' || order.status === 'PROCESSING') {
    return {
      stageKey: 'PICKED_UP',
      label: 'Picked Up from Farm',
      badgeClass: 'badge-amber',
      stepProgress: 2,
      isActiveDelivery: true,
    };
  }

  if (trackingStatus === 'ASSIGNED' || order.status === 'ACCEPTED') {
    return {
      stageKey: 'ASSIGNED',
      label: 'Rider Assigned',
      badgeClass: 'badge-amber',
      stepProgress: 1,
      isActiveDelivery: true,
    };
  }

  return {
    stageKey: 'AWAITING_ACCEPTANCE',
    label: 'Awaiting Farmer Acceptance',
    badgeClass: 'badge-gray',
    stepProgress: 0,
    isActiveDelivery: false,
  };
}

export interface OrderHistoryListProps {
  /** Pre-loaded orders from dashboard endpoint; if omitted, component fetches via ordersApi.list */
  orders?: Order[];
  /** Explicit role perspective ('BUYER' | 'FARMER' | 'ADMIN'); defaults to authenticated user's role */
  role?: 'BUYER' | 'FARMER' | 'ADMIN';
  title?: string;
  subtitle?: string;
  maxItems?: number;
  emptyMessage?: string;
}

type FilterMode = 'ALL' | 'ACTIVE' | 'COMPLETED';

export default function OrderHistoryList({
  orders: propOrders,
  role: propRole,
  title = 'Order History & Shipment Status',
  subtitle = 'Track live shipment progress and rider telemetry on active deliveries.',
  maxItems = 8,
  emptyMessage = 'No recent orders found.',
}: OrderHistoryListProps) {
  const { user } = useAuth();
  const effectiveRole = propRole ?? user?.role ?? 'BUYER';

  const [fetchedOrders, setFetchedOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState<boolean>(propOrders === undefined);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterMode>('ALL');

  const fetchOrders = useCallback(() => {
    setLoading(true);
    setError(null);
    ordersApi
      .list({ limit: maxItems })
      .then(({ data }) => setFetchedOrders(data.data))
      .catch((e) => setError(apiError(e, 'Could not load order history.').message))
      .finally(() => setLoading(false));
  }, [maxItems]);

  useEffect(() => {
    if (propOrders === undefined) {
      fetchOrders();
    } else {
      setLoading(false);
    }
  }, [propOrders, fetchOrders]);

  const allOrders = (propOrders ?? fetchedOrders).slice(0, maxItems);

  const enrichedOrders = allOrders.map((order) => ({
    order,
    shipment: deriveShipmentStatus(order),
  }));

  const activeCount = enrichedOrders.filter((x) => x.shipment.isActiveDelivery).length;
  const completedCount = enrichedOrders.filter((x) => x.shipment.stageKey === 'DELIVERED').length;

  const filteredOrders = enrichedOrders.filter(({ shipment }) => {
    if (filter === 'ACTIVE') return shipment.isActiveDelivery;
    if (filter === 'COMPLETED') return shipment.stageKey === 'DELIVERED';
    return true;
  });

  return (
    <div className="card p-5" aria-label={title}>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div>
          <div className="flex items-center gap-2">
            <Truck className="w-4 h-4 text-[#15803D]" strokeWidth={1.75} />
            <h2 className="font-semibold text-gray-900">{title}</h2>
            {activeCount > 0 && (
              <span className="badge badge-green text-xs tabular-nums">
                {activeCount} active {activeCount === 1 ? 'delivery' : 'deliveries'}
              </span>
            )}
          </div>
          {subtitle && <p className="text-xs text-gray-500 mt-0.5">{subtitle}</p>}
        </div>

        {/* Filter tabs */}
        {allOrders.length > 0 && (
          <div className="inline-flex rounded-lg border border-gray-200 bg-[#F8F9F7] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setFilter('ALL')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                filter === 'ALL'
                  ? 'bg-white text-gray-900 shadow-xs'
                  : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              All ({allOrders.length})
            </button>
            <button
              type="button"
              onClick={() => setFilter('ACTIVE')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                filter === 'ACTIVE'
                  ? 'bg-white text-[#15803D] shadow-xs'
                  : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              Active ({activeCount})
            </button>
            <button
              type="button"
              onClick={() => setFilter('COMPLETED')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                filter === 'COMPLETED'
                  ? 'bg-white text-gray-900 shadow-xs'
                  : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              Delivered ({completedCount})
            </button>
          </div>
        )}
      </div>

      {loading ? (
        <LoadingSkeleton type="list" rows={3} />
      ) : error ? (
        <ErrorState message={error} onRetry={fetchOrders} />
      ) : filteredOrders.length === 0 ? (
        <div className="rounded-lg border border-gray-100 bg-[#F8F9F7] p-4 text-center space-y-2.5">
          <p className="text-sm text-gray-500">
            {filter === 'ACTIVE'
              ? 'No active deliveries in progress right now.'
              : filter === 'COMPLETED'
              ? 'No delivered orders yet.'
              : emptyMessage}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Link
              to="/mandi-map?tab=tracking"
              className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-[#15803D] text-white hover:bg-[#166534] transition-colors"
            >
              <Navigation className="w-3.5 h-3.5" />
              Open Live Delivery & Rider Map
            </Link>
            <Link
              to="/marketplace"
              className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-white border border-gray-200 text-gray-700 hover:border-gray-300 transition-colors"
            >
              Browse Marketplace
            </Link>
          </div>
        </div>
      ) : (
        <div className="divide-y divide-gray-100">
          {filteredOrders.map(({ order, shipment }) => {
            const item = order.items?.[0];
            const productTitle =
              stripDemoTag(item?.product?.title) || `Order #${order.id.slice(-8)}`;
            const counterpartyName = stripDemoTag(
              effectiveRole === 'FARMER' ? order.buyer?.name : order.farmer?.name
            );
            const counterpartyRoleLabel = effectiveRole === 'FARMER' ? 'Buyer' : 'Farmer';
            const totalFormatted =
              order.totalPaise != null
                ? rupeesFromPaise(order.totalPaise)
                : `₹${order.totalAmount.toLocaleString('en-IN')}`;
            const qtyDisplay =
              order.quantityKg != null
                ? `${order.quantityKg} kg`
                : item
                ? `${item.quantity} ${item.unit}`
                : 'Lot';

            const tracking = order.deliveryTracking;
            const pickupClean = stripDemoTag(tracking?.pickupLabel);
            const dropoffClean = stripDemoTag(tracking?.dropoffLabel);
            const routeText =
              pickupClean && dropoffClean
                ? `${pickupClean} → ${dropoffClean}`
                : order.batch?.clusterLabel
                ? `Cluster: ${stripDemoTag(order.batch.clusterLabel)}`
                : null;

            return (
              <div
                key={order.id}
                className="py-3.5 first:pt-1 last:pb-1 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-gray-900 truncate">
                      {productTitle}
                    </span>
                    <span className="text-xs text-gray-400 font-mono tabular-nums">
                      #{order.id.slice(-8)}
                    </span>
                    <span className={`badge text-[11px] ${orderBadge(order.status)}`}>
                      {order.status}
                    </span>
                    <span
                      className={`badge text-[11px] inline-flex items-center gap-1 ${shipment.badgeClass}`}
                    >
                      {shipment.stageKey === 'DELIVERED' ? (
                        <CheckCircle2 className="w-3 h-3" />
                      ) : shipment.stageKey === 'CANCELLED' ? (
                        <XCircle className="w-3 h-3" />
                      ) : shipment.isActiveDelivery ? (
                        <Truck className="w-3 h-3" />
                      ) : (
                        <Package className="w-3 h-3" />
                      )}
                      {shipment.label}
                    </span>
                  </div>

                  <p className="text-xs text-gray-600 tabular-nums">
                    {counterpartyName ? (
                      <>
                        {counterpartyRoleLabel}: <strong className="font-medium text-gray-800">{counterpartyName}</strong> ·{' '}
                      </>
                    ) : null}
                    {qtyDisplay} · <strong className="font-medium text-gray-900">{totalFormatted}</strong>
                    {order.fulfilment === 'BATCH' ? ' · Pooled batch' : ''}
                    {order.createdAt ? ` · ${shortDate(order.createdAt)}` : ''}
                  </p>

                  {/* Live shipment telemetry bar when active or tracked */}
                  {(shipment.isActiveDelivery || tracking) && (
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-gray-600 pt-0.5">
                      {/* 5-segment shipment progress indicator */}
                      <div
                        className="inline-flex items-center gap-1"
                        aria-label={`Shipment stage ${shipment.stepProgress} of 5`}
                      >
                        {[1, 2, 3, 4, 5].map((step) => (
                          <span
                            key={step}
                            className={`h-1.5 w-4 rounded-full ${
                              step <= shipment.stepProgress ? 'bg-[#15803D]' : 'bg-gray-200'
                            }`}
                          />
                        ))}
                      </div>

                      {routeText && (
                        <span className="truncate max-w-xs text-gray-600">{routeText}</span>
                      )}

                      {tracking?.distanceRemainingKm != null && shipment.isActiveDelivery && (
                        <span className="inline-flex items-center gap-1 text-gray-700 font-medium tabular-nums">
                          <Navigation className="w-3 h-3 text-[#15803D]" />
                          {tracking.distanceRemainingKm.toFixed(1)} km left
                        </span>
                      )}

                      {tracking?.etaMinutes != null && shipment.isActiveDelivery && (
                        <span className="inline-flex items-center gap-1 text-gray-700 font-medium tabular-nums">
                          <Clock className="w-3 h-3 text-[#15803D]" />
                          ETA {tracking.etaMinutes} mins
                        </span>
                      )}

                      {tracking?.vehicleNumber && (
                        <span className="text-gray-500 font-mono tabular-nums">
                          {tracking.vehicleNumber}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* Direct link to the tracking page */}
                <div className="flex items-center gap-2 flex-shrink-0">
                  {shipment.isActiveDelivery ? (
                    <Link
                      to={`/orders/${order.id}/track`}
                      className="btn-primary text-xs py-1.5 px-3 inline-flex items-center gap-1.5"
                    >
                      <Navigation className="w-3.5 h-3.5" />
                      Track delivery
                    </Link>
                  ) : order.status !== 'CANCELLED' ? (
                    <Link
                      to={`/orders/${order.id}/track`}
                      className="btn-secondary text-xs py-1.5 px-3 inline-flex items-center gap-1"
                    >
                      View shipment
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </Link>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
