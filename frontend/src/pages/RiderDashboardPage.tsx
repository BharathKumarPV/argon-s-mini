import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import {
  Navigation,
  MapPin,
  Phone,
  CheckCircle2,
  Clock,
  KeyRound,
  AlertCircle,
  Truck,
  Radio,
  LocateFixed,
} from 'lucide-react';
import apiClient, { apiError } from '../api/client';
import { rupeesFromPaise, stripDemoTag } from '../lib/format';
import LoadingSkeleton from '../components/UI/LoadingSkeleton';
import { haversineMeters } from '../lib/trackingGeo';
import type { NineDeliveryStage } from '../types';

interface RiderDeliveryOrder {
  id: string;
  status: string;
  totalPaise?: number;
  totalAmount: number;
  serviceDate?: string | null;
  deliverySlot?: string | null;
  buyer?: { id: string; name: string; mobile?: string | null };
  farmer?: { id: string; name: string; mobile?: string | null };
  address?: {
    recipientName: string;
    phone: string;
    line1: string;
    city: string;
    pincode: string;
    latitude: number;
    longitude: number;
  } | null;
  items: Array<{
    id: string;
    quantity: number;
    unit: string;
    product?: { title: string };
  }>;
  deliveryTracking?: {
    id: string;
    status: string;
    currentLat: number;
    currentLng: number;
    distanceRemainingKm?: number | null;
    etaMinutes?: number | null;
    isLivePingActive?: boolean;
  } | null;
}

const RIDER_STAGE_OPTIONS: Array<{ stage: NineDeliveryStage; label: string }> = [
  { stage: 'PARTNER_ASSIGNED', label: '4. Delivery partner assigned' },
  { stage: 'TRAVELLING_TO_PICKUP', label: '5. Travelling to farm pickup' },
  { stage: 'ORDER_PICKED_UP', label: '6. Order picked up' },
  { stage: 'TRAVELLING_TO_CUSTOMER', label: '7. Travelling to customer' },
  { stage: 'ARRIVING', label: '8. Arriving at customer doorstep' },
];

export default function RiderDashboardPage() {
  const [deliveries, setDeliveries] = useState<RiderDeliveryOrder[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [otpInputs, setOtpInputs] = useState<Record<string, string>>({});
  const [activeGpsOrderId, setActiveGpsOrderId] = useState<string | null>(null);
  const [gpsAccuracyByOrder, setGpsAccuracyByOrder] = useState<Record<string, number>>({});
  const [selectedStages, setSelectedStages] = useState<Record<string, NineDeliveryStage>>({});
  const [feedback, setFeedback] = useState<{ orderId: string; type: 'ok' | 'err'; text: string } | null>(null);

  const watchIdRef = useRef<number | null>(null);
  const lastBroadcastRef = useRef<{ lat: number; lng: number; time: number } | null>(null);
  const offlineBufferRef = useRef<
    Array<{
      orderId: string;
      lat: number;
      lng: number;
      accuracyMeters?: number;
      headingDeg?: number;
      speedKmh?: number;
      deliveryStage?: NineDeliveryStage;
      timestamp: string;
    }>
  >([]);

  const loadDeliveries = useCallback(() => {
    setIsLoading(true);
    setError(null);
    apiClient
      .get<{ deliveries: RiderDeliveryOrder[] }>('/rider/deliveries')
      .then(({ data }) => setDeliveries(data.deliveries ?? []))
      .catch((err) => setError(apiError(err, 'Failed to load assigned deliveries.').message))
      .finally(() => setIsLoading(false));
  }, []);

  useEffect(() => {
    loadDeliveries();
  }, [loadDeliveries]);

  // Flush offline buffered pings when network comes back online
  useEffect(() => {
    const flushBuffer = async () => {
      if (offlineBufferRef.current.length === 0) return;
      const queued = [...offlineBufferRef.current];
      offlineBufferRef.current = [];
      for (const item of queued) {
        try {
          await apiClient.post(`/rider/deliveries/${item.orderId}/ping`, {
            lat: item.lat,
            lng: item.lng,
            accuracyMeters: item.accuracyMeters,
            headingDeg: item.headingDeg,
            speedKmh: item.speedKmh,
            deliveryStage: item.deliveryStage,
            timestamp: item.timestamp,
          });
        } catch {
          offlineBufferRef.current.push(item);
        }
      }
      loadDeliveries();
    };

    window.addEventListener('online', flushBuffer);
    return () => window.removeEventListener('online', flushBuffer);
  }, [loadDeliveries]);

  const stopContinuousGps = useCallback(() => {
    if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    setActiveGpsOrderId(null);
  }, []);

  useEffect(() => {
    return () => {
      stopContinuousGps();
    };
  }, [stopContinuousGps]);

  const toggleContinuousGps = (order: RiderDeliveryOrder) => {
    if (activeGpsOrderId === order.id) {
      stopContinuousGps();
      setFeedback({
        orderId: order.id,
        type: 'ok',
        text: 'Continuous live GPS tracking paused.',
      });
      return;
    }

    stopContinuousGps();

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setFeedback({
        orderId: order.id,
        type: 'err',
        text: 'Browser geolocation is not available on this device.',
      });
      return;
    }

    setActiveGpsOrderId(order.id);
    setFeedback({
      orderId: order.id,
      type: 'ok',
      text: 'Requesting GPS permission & starting continuous real-time tracking...',
    });

    watchIdRef.current = navigator.geolocation.watchPosition(
      async (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lng = Number(pos.coords.longitude.toFixed(6));
        const accuracyMeters =
          pos.coords.accuracy != null && Number.isFinite(pos.coords.accuracy)
            ? Math.round(pos.coords.accuracy)
            : undefined;
        const headingDeg =
          pos.coords.heading != null && Number.isFinite(pos.coords.heading)
            ? Math.round(pos.coords.heading)
            : undefined;
        const speedKmh =
          pos.coords.speed != null && Number.isFinite(pos.coords.speed)
            ? Number((pos.coords.speed * 3.6).toFixed(1))
            : 32;

        if (accuracyMeters != null) {
          setGpsAccuracyByOrder((prev) => ({ ...prev, [order.id]: accuracyMeters }));
        }

        const now = Date.now();
        const prev = lastBroadcastRef.current;
        if (prev && haversineMeters(prev, { lat, lng }) < 10 && now - prev.time < 4000) {
          return;
        }
        lastBroadcastRef.current = { lat, lng, time: now };

        const deliveryStage = selectedStages[order.id] ?? 'TRAVELLING_TO_CUSTOMER';
        const timestamp = new Date(pos.timestamp || now).toISOString();

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          offlineBufferRef.current.push({
            orderId: order.id,
            lat,
            lng,
            accuracyMeters,
            headingDeg,
            speedKmh,
            deliveryStage,
            timestamp,
          });
          setFeedback({
            orderId: order.id,
            type: 'ok',
            text: `Offline: Buffered GPS coordinate (${lat.toFixed(4)}, ${lng.toFixed(4)}) for auto-reconnect.`,
          });
          return;
        }

        try {
          await apiClient.post(`/rider/deliveries/${order.id}/ping`, {
            lat,
            lng,
            accuracyMeters,
            headingDeg,
            speedKmh,
            deliveryStage,
            timestamp,
          });
          setFeedback({
            orderId: order.id,
            type: 'ok',
            text: `Live GPS streaming (${lat.toFixed(4)}, ${lng.toFixed(4)})${
              accuracyMeters != null ? ` · ±${accuracyMeters}m accuracy` : ''
            }`,
          });
        } catch (err) {
          offlineBufferRef.current.push({
            orderId: order.id,
            lat,
            lng,
            accuracyMeters,
            headingDeg,
            speedKmh,
            deliveryStage,
            timestamp,
          });
          setFeedback({
            orderId: order.id,
            type: 'err',
            text: apiError(err, 'Network delayed — buffered GPS update for retry.').message,
          });
        }
      },
      (err) => {
        stopContinuousGps();
        setFeedback({
          orderId: order.id,
          type: 'err',
          text: `Location permission required: ${err.message || 'Please enable GPS permission.'}`,
        });
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 }
    );
  };

  const handleStartDispatch = async (orderId: string) => {
    setBusyOrderId(orderId);
    setFeedback(null);
    try {
      const { data } = await apiClient.post<{
        deliveryOtp?: { devPreviewCode?: string };
      }>(`/rider/deliveries/${orderId}/accept`, {});
      const previewNote = data.deliveryOtp?.devPreviewCode
        ? ` (Dev OTP: ${data.deliveryOtp.devPreviewCode})`
        : '';
      setFeedback({
        orderId,
        type: 'ok',
        text: `Dispatch started! 240-minute Delivery Handoff OTP sent to customer${previewNote}.`,
      });
      loadDeliveries();
    } catch (err) {
      setFeedback({
        orderId,
        type: 'err',
        text: apiError(err, 'Could not start dispatch.').message,
      });
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleSendGpsPing = async (order: RiderDeliveryOrder, customStage?: NineDeliveryStage) => {
    setBusyOrderId(order.id);
    setFeedback(null);
    try {
      const baseLat = order.deliveryTracking?.currentLat ?? order.address?.latitude ?? 12.9716;
      const baseLng = order.deliveryTracking?.currentLng ?? order.address?.longitude ?? 77.5946;
      const dropLat = order.address?.latitude ?? 12.9725;
      const dropLng = order.address?.longitude ?? 77.5955;

      const nextLat = Number((baseLat + (dropLat - baseLat) * 0.45).toFixed(6));
      const nextLng = Number((baseLng + (dropLng - baseLng) * 0.45).toFixed(6));
      const deliveryStage = customStage ?? selectedStages[order.id] ?? 'TRAVELLING_TO_CUSTOMER';

      await apiClient.post(`/rider/deliveries/${order.id}/ping`, {
        lat: nextLat,
        lng: nextLng,
        speedKmh: 34,
        accuracyMeters: 12,
        deliveryStage,
        timestamp: new Date().toISOString(),
      });
      setFeedback({
        orderId: order.id,
        type: 'ok',
        text: `Live GPS coordinates (${nextLat.toFixed(4)}, ${nextLng.toFixed(4)}) and stage broadcast to customer map.`,
      });
      loadDeliveries();
    } catch (err) {
      setFeedback({
        orderId: order.id,
        type: 'err',
        text: apiError(err, 'Could not broadcast GPS ping.').message,
      });
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleExtendDelayOtp = async (orderId: string) => {
    setBusyOrderId(orderId);
    setFeedback(null);
    try {
      await apiClient.post(`/orders/${orderId}/delivery/otp/extend-delay`, {});
      setFeedback({
        orderId,
        type: 'ok',
        text: 'Delivery OTP expiry extended by +120 minutes for route delay.',
      });
    } catch (err) {
      setFeedback({
        orderId,
        type: 'err',
        text: apiError(err, 'Could not extend OTP expiry.').message,
      });
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleVerifyDeliveryOtp = async (orderId: string) => {
    const code = (otpInputs[orderId] ?? '').trim();
    if (code.length !== 6) {
      setFeedback({
        orderId,
        type: 'err',
        text: 'Enter the 6-digit Delivery Handoff OTP from the customer.',
      });
      return;
    }
    setBusyOrderId(orderId);
    setFeedback(null);
    try {
      await apiClient.post(`/orders/${orderId}/delivery/otp/verify`, { code });
      if (activeGpsOrderId === orderId) {
        stopContinuousGps();
      }
      setFeedback({
        orderId,
        type: 'ok',
        text: 'Delivery OTP verified! Order marked COMPLETED and live GPS pinging stopped.',
      });
      loadDeliveries();
    } catch (err) {
      setFeedback({
        orderId,
        type: 'err',
        text: apiError(err, 'Invalid or expired Delivery OTP.').message,
      });
    } finally {
      setBusyOrderId(null);
    }
  };

  return (
    <div className="page-container max-w-5xl">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#15803D] mb-1">
            <Truck className="w-4 h-4" /> Farmer Self-Delivery & Rider Operations
          </div>
          <h1 className="section-heading mb-0">Active Deliveries & Live GPS Dispatch</h1>
          <p className="text-sm text-gray-500">
            Broadcast continuous foreground GPS telemetry during active transit and verify the customer&apos;s 6-digit Delivery OTP at doorstep handoff.
          </p>
        </div>
        <button type="button" onClick={loadDeliveries} className="btn-secondary text-xs min-h-[40px]">
          Refresh Runs
        </button>
      </div>

      {isLoading ? (
        <LoadingSkeleton type="card" rows={3} />
      ) : error ? (
        <div className="card p-6 text-center text-sm text-red-600">{error}</div>
      ) : deliveries.length === 0 ? (
        <div className="card p-8 text-center">
          <Truck className="w-10 h-10 text-gray-400 mx-auto mb-3" />
          <h2 className="text-base font-semibold text-gray-900 mb-1">No active delivery runs</h2>
          <p className="text-xs text-gray-500">
            Orders that are ACCEPTED, READY, or OUT_FOR_DELIVERY will appear here for dispatch and OTP handoff.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {deliveries.map((order) => {
            const isOutForDelivery = order.status === 'OUT_FOR_DELIVERY';
            const isCompleted = order.status === 'COMPLETED' || order.status === 'DELIVERED';
            const isStreamingThisOrder = activeGpsOrderId === order.id;
            const accuracy = gpsAccuracyByOrder[order.id];
            const total =
              order.totalPaise != null
                ? rupeesFromPaise(order.totalPaise)
                : `₹${order.totalAmount.toLocaleString('en-IN')}`;

            return (
              <div key={order.id} className="card p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-gray-100 pb-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-base font-semibold text-gray-900">
                        {stripDemoTag(order.items[0]?.product?.title) || `Order #${order.id.slice(-8)}`}
                      </h2>
                      <span
                        className={`badge text-xs ${
                          isCompleted
                            ? 'badge-green'
                            : isOutForDelivery
                              ? 'badge-amber'
                              : 'badge-blue'
                        }`}
                      >
                        {order.status}
                      </span>
                      {(order.deliveryTracking?.isLivePingActive || isStreamingThisOrder) && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-green-100 text-green-800 text-[11px] font-medium">
                          <Radio className="w-3 h-3 animate-pulse" /> Live GPS Active
                          {accuracy != null ? ` (±${accuracy}m)` : ''}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-gray-500 mt-1 tabular-nums">
                      Order #{order.id.slice(-8)} · {total} · Slot: {order.deliverySlot || '07:00-10:00'}
                    </p>
                  </div>

                  <Link
                    to={`/orders/${order.id}/track`}
                    className="btn-secondary text-xs min-h-[38px] inline-flex items-center gap-1"
                  >
                    <Navigation className="w-3.5 h-3.5 text-[#15803D]" /> Open Route Map
                  </Link>
                </div>

                {/* Pickup & Dropoff Summary */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="rounded-xl bg-[#F8F9F7] p-3">
                    <p className="text-[11px] font-semibold text-gray-500 uppercase">Customer Drop-off</p>
                    <p className="font-medium text-gray-900 mt-0.5">
                      {order.address?.recipientName || stripDemoTag(order.buyer?.name) || 'Verified Buyer'}
                    </p>
                    <p className="text-gray-600 mt-0.5">
                      {order.address
                        ? `${order.address.line1}, ${order.address.city} - ${order.address.pincode}`
                        : 'Doorstep Delivery'}
                    </p>
                    {(order.address?.phone || order.buyer?.mobile) && (
                      <p className="text-gray-700 mt-1 inline-flex items-center gap-1 tabular-nums">
                        <Phone className="w-3 h-3 text-[#15803D]" />
                        {order.address?.phone || order.buyer?.mobile}
                      </p>
                    )}
                  </div>

                  <div className="rounded-xl bg-[#F8F9F7] p-3">
                    <p className="text-[11px] font-semibold text-gray-500 uppercase">Telemetry & ETA</p>
                    <p className="font-medium text-gray-900 mt-0.5 flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5 text-[#15803D]" />
                      {order.deliveryTracking?.distanceRemainingKm != null
                        ? `${order.deliveryTracking.distanceRemainingKm} km remaining (~${order.deliveryTracking.etaMinutes ?? 15} mins)`
                        : isCompleted
                          ? 'Delivered at doorstep'
                          : 'Ready for dispatch'}
                    </p>
                    <p className="text-[11px] text-gray-500 mt-1">
                      Foreground GPS pings automatically stop as soon as the Delivery OTP is verified.
                    </p>
                  </div>
                </div>

                {feedback?.orderId === order.id && (
                  <div
                    role="status"
                    className={`rounded-xl px-3.5 py-2.5 text-xs flex items-center gap-2 ${
                      feedback.type === 'ok'
                        ? 'bg-green-50 border border-green-200 text-green-800'
                        : 'bg-red-50 border border-red-200 text-red-700'
                    }`}
                  >
                    {feedback.type === 'ok' ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                    ) : (
                      <AlertCircle className="w-4 h-4 shrink-0" />
                    )}
                    <span>{feedback.text}</span>
                  </div>
                )}

                {/* Action Bar */}
                {!isCompleted && (
                  <div className="pt-2 border-t border-gray-100 space-y-3">
                    {!isOutForDelivery ? (
                      <button
                        type="button"
                        disabled={busyOrderId === order.id}
                        onClick={() => handleStartDispatch(order.id)}
                        className="btn-primary text-xs min-h-[44px]"
                      >
                        <Truck className="w-4 h-4" />
                        <span>Start Out-for-Delivery & Send 4-Hour OTP</span>
                      </button>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => toggleContinuousGps(order)}
                              className={
                                isStreamingThisOrder
                                  ? 'btn-secondary text-xs min-h-[42px] text-red-700 border-red-200 inline-flex items-center gap-1.5'
                                  : 'btn-primary text-xs min-h-[42px] inline-flex items-center gap-1.5'
                              }
                            >
                              <LocateFixed className="w-3.5 h-3.5" />
                              {isStreamingThisOrder ? 'Stop Continuous Live GPS' : 'Start Continuous Live GPS'}
                            </button>

                            <button
                              type="button"
                              disabled={busyOrderId === order.id}
                              onClick={() => handleSendGpsPing(order)}
                              className="btn-secondary text-xs min-h-[42px]"
                            >
                              <Navigation className="w-3.5 h-3.5" /> Broadcast Live GPS Ping
                            </button>

                            <button
                              type="button"
                              disabled={busyOrderId === order.id}
                              onClick={() => handleExtendDelayOtp(order.id)}
                              className="btn-ghost text-xs min-h-[42px] border border-gray-200"
                            >
                              <Clock className="w-3.5 h-3.5" /> Report Delay (+2h OTP)
                            </button>
                          </div>

                          {/* 9-Stage Delivery Partner Status Selector */}
                          <div className="flex items-center gap-2">
                            <label
                              htmlFor={`rider-stage-${order.id}`}
                              className="text-xs font-medium text-gray-600 whitespace-nowrap"
                            >
                              Live Stage:
                            </label>
                            <select
                              id={`rider-stage-${order.id}`}
                              value={selectedStages[order.id] ?? 'TRAVELLING_TO_CUSTOMER'}
                              onChange={(e) => {
                                const nextStage = e.target.value as NineDeliveryStage;
                                setSelectedStages((prev) => ({ ...prev, [order.id]: nextStage }));
                                handleSendGpsPing(order, nextStage);
                              }}
                              className="input-field py-1.5 px-2.5 text-xs w-auto"
                            >
                              {RIDER_STAGE_OPTIONS.map((opt) => (
                                <option key={opt.stage} value={opt.stage}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        {/* 6-Digit Delivery Handoff OTP Verification */}
                        <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-100">
                          <div className="relative flex-1 sm:w-44 sm:flex-initial">
                            <KeyRound className="w-3.5 h-3.5 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                            <input
                              type="text"
                              inputMode="numeric"
                              maxLength={6}
                              value={otpInputs[order.id] ?? ''}
                              onChange={(e) =>
                                setOtpInputs((prev) => ({
                                  ...prev,
                                  [order.id]: e.target.value.replace(/\D/g, '').slice(0, 6),
                                }))
                              }
                              placeholder="6-digit OTP"
                              aria-label="Customer 6-digit delivery OTP"
                              className="input pl-8 min-h-[42px] text-xs font-mono tracking-widest"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={busyOrderId === order.id}
                            onClick={() => handleVerifyDeliveryOtp(order.id)}
                            className="btn-primary text-xs min-h-[42px] whitespace-nowrap"
                          >
                            <CheckCircle2 className="w-4 h-4" /> Complete Delivery
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
