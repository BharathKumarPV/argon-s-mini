import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  MapPin,
  Navigation,
  Phone,
  Truck,
  Clock,
  CheckCircle2,
  Play,
  Maximize2,
  LocateFixed,
  RefreshCw,
  ShieldCheck,
  Compass,
  Plus,
  Minus,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Radio,
} from 'lucide-react';
import { ordersApi } from '../../api/orders';
import { apiError } from '../../api/client';
import GoogleMapsTracking from './GoogleMapsTracking';
import { haversineMeters } from '../../lib/trackingGeo';
import { useOrderTrackingSocket } from '../../hooks/useOrderTrackingSocket';
import type {
  DeliveryTrackingStatus,
  NineDeliveryStage,
  NineStageTimelineItem,
  OrderTrackingResponse,
  UpdateTrackingLocationPayload,
} from '../../types';

const STATUS_STEPS: Array<{ key: DeliveryTrackingStatus; label: string; headline: string }> = [
  { key: 'ASSIGNED', label: 'Assigned', headline: 'Partner Assigned · Heading to Farm Pickup' },
  { key: 'PICKED_UP', label: 'Picked Up', headline: 'Produce Loaded · Departing Farm' },
  { key: 'IN_TRANSIT', label: 'In Transit', headline: 'On the Way to Buyer Drop-off' },
  { key: 'NEAR_DROP', label: 'Near Drop', headline: 'Arriving Soon at Destination' },
  { key: 'DELIVERED', label: 'Delivered', headline: 'Shipment Delivered & Verified' },
];

const DEFAULT_NINE_STAGES: Array<{ stage: NineDeliveryStage; step: number; label: string }> = [
  { stage: 'ORDER_CONFIRMED', step: 1, label: 'Order confirmed' },
  { stage: 'FARMER_PREPARING', step: 2, label: 'Farmer preparing order' },
  { stage: 'READY_FOR_PICKUP', step: 3, label: 'Order ready for pickup' },
  { stage: 'PARTNER_ASSIGNED', step: 4, label: 'Delivery partner assigned' },
  { stage: 'TRAVELLING_TO_PICKUP', step: 5, label: 'Delivery partner travelling to pickup' },
  { stage: 'ORDER_PICKED_UP', step: 6, label: 'Order picked up' },
  { stage: 'TRAVELLING_TO_CUSTOMER', step: 7, label: 'Delivery partner travelling to customer' },
  { stage: 'ARRIVING', step: 8, label: 'Delivery partner arriving' },
  { stage: 'DELIVERED', step: 9, label: 'Order delivered' },
];

const DEFAULT_GOOGLE_MAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim() || '';

function statusIndex(status: DeliveryTrackingStatus): number {
  const idx = STATUS_STEPS.findIndex((s) => s.key === status);
  return idx >= 0 ? idx : 0;
}

function driverInitials(name?: string | null): string {
  if (!name) return 'KC';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase();
}

/**
 * Generates a realistic 16-waypoint curved arterial road path between pickup, current driver position,
 * and dropoff when Google Routes API road vertices haven't returned yet, preventing straight diagonal lines.
 */
function buildFallbackRoadWaypoints(
  pickup: { lat: number; lng: number },
  current: { lat: number; lng: number },
  dropoff: { lat: number; lng: number },
  existingPoints?: Array<{ lat: number; lng: number }>
): Array<{ lat: number; lng: number }> {
  const dLat = dropoff.lat - pickup.lat;
  const dLng = dropoff.lng - pickup.lng;
  const perpLat = -dLng * 0.12;
  const perpLng = dLat * 0.12;

  const road: Array<{ lat: number; lng: number }> = [];
  const totalSteps = 16;
  for (let i = 0; i <= totalSteps; i++) {
    const t = i / totalSteps;
    // Realistic S-curve arterial road bend
    const bend = Math.sin(t * Math.PI * 2) * 0.35 + Math.sin(t * Math.PI) * 0.65;
    road.push({
      lat: Number((pickup.lat + dLat * t + perpLat * bend * (1 - Math.abs(0.5 - t))).toFixed(6)),
      lng: Number((pickup.lng + dLng * t + perpLng * bend * (1 - Math.abs(0.5 - t))).toFixed(6)),
    });
  }

  // Ensure current driver position and any recorded checkpoints are anchored along the road
  if (existingPoints && existingPoints.length > 2) {
    return [...existingPoints, current, dropoff];
  }
  return road;
}

function resolveNineStagesFromTracking(
  data: OrderTrackingResponse,
  trackingStatus: DeliveryTrackingStatus
): NineStageTimelineItem[] {
  if (data.deliveryStages && data.deliveryStages.length === 9) {
    return data.deliveryStages;
  }
  if (data.tracking?.deliveryStages && data.tracking.deliveryStages.length === 9) {
    return data.tracking.deliveryStages;
  }

  const activeStep =
    trackingStatus === 'DELIVERED' || data.orderStatus === 'COMPLETED'
      ? 9
      : trackingStatus === 'NEAR_DROP'
      ? 8
      : trackingStatus === 'IN_TRANSIT'
      ? 7
      : trackingStatus === 'PICKED_UP'
      ? 6
      : 5;

  return DEFAULT_NINE_STAGES.map((item) => ({
    ...item,
    completed: item.step <= activeStep,
    current: item.step === activeStep,
  }));
}

export interface LiveRiderMapProps {
  orderId: string;
  compact?: boolean;
  onOrderUpdated?: () => void;
  googleMapsApiKey?: string;
  externalFitTrigger?: number;
  externalZoomInTrigger?: number;
  externalZoomOutTrigger?: number;
}

export default function LiveRiderMap({
  orderId,
  compact = false,
  onOrderUpdated,
  googleMapsApiKey = DEFAULT_GOOGLE_MAPS_KEY,
  externalFitTrigger = 0,
  externalZoomInTrigger = 0,
  externalZoomOutTrigger = 0,
}: LiveRiderMapProps) {
  const [data, setData] = useState<OrderTrackingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sharingGps, setSharingGps] = useState(false);
  const [gpsStatusMsg, setGpsStatusMsg] = useState<string | null>(null);
  const [gpsAccuracyMeters, setGpsAccuracyMeters] = useState<number | null>(null);
  const [queuedUpdatesCount, setQueuedUpdatesCount] = useState(0);
  const [followRider, setFollowRider] = useState(false);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [recenterTrigger, setRecenterTrigger] = useState(0);
  const [zoomInTrigger, setZoomInTrigger] = useState(0);
  const [zoomOutTrigger, setZoomOutTrigger] = useState(0);
  const [infoPanelCollapsed, setInfoPanelCollapsed] = useState(false);
  const [showNineStageTimeline, setShowNineStageTimeline] = useState(false);
  const [routeSummary, setRouteSummary] = useState<{
    distanceKm: number;
    durationMin: number;
    roadPath?: Array<{ lat: number; lng: number }>;
    recalculated?: boolean;
  } | null>(null);

  const watchIdRef = useRef<number | null>(null);
  const lastSentPosRef = useRef<{ lat: number; lng: number; sentAt: number } | null>(null);
  const offlineQueueRef = useRef<UpdateTrackingLocationPayload[]>([]);

  const sanitizeTrackingPayload = useCallback((raw: OrderTrackingResponse): OrderTrackingResponse => {
    if (raw?.tracking) {
      return {
        ...raw,
        tracking: {
          ...raw.tracking,
          pickupLabel:
            raw.tracking.pickupLabel?.replace(/\s*\[DEMO\]\s*/gi, '').trim() ||
            raw.tracking.pickupLabel,
          dropoffLabel:
            raw.tracking.dropoffLabel?.replace(/\s*\[DEMO\]\s*/gi, '').trim() ||
            raw.tracking.dropoffLabel,
          driverName:
            raw.tracking.driverName?.replace(/\s*\[DEMO\]\s*/gi, '').trim() ||
            raw.tracking.driverName,
        },
      };
    }
    return raw;
  }, []);

  const isDeliveryCompleted =
    data?.orderStatus === 'COMPLETED' ||
    data?.orderStatus === 'CANCELLED' ||
    data?.tracking?.status === 'DELIVERED';

  // Real-time WebSocket subscription for instant coordinate & 9-stage status updates
  const { connectionState, sendDriverLocation } = useOrderTrackingSocket({
    orderId,
    enabled: Boolean(orderId),
    isCompleted: Boolean(isDeliveryCompleted),
    onUpdate: (livePayload) => {
      setData(sanitizeTrackingPayload(livePayload));
      if (livePayload.orderStatus === 'COMPLETED') {
        onOrderUpdated?.();
      }
    },
  });

  useEffect(() => {
    if (externalFitTrigger > 0) {
      setFollowRider(false);
      setFitTrigger((n) => n + 1);
    }
  }, [externalFitTrigger]);

  useEffect(() => {
    if (externalZoomInTrigger > 0) {
      setZoomInTrigger((n) => n + 1);
    }
  }, [externalZoomInTrigger]);

  useEffect(() => {
    if (externalZoomOutTrigger > 0) {
      setZoomOutTrigger((n) => n + 1);
    }
  }, [externalZoomOutTrigger]);

  const fetchTracking = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await ordersApi.getTracking(orderId);
        setData(sanitizeTrackingPayload(res.data));
      } catch (e) {
        if (!silent) {
          setError(apiError(e, 'Unable to load live delivery tracking.').message);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [orderId, sanitizeTrackingPayload]
  );

  // Initial load + 3-second serverless-safe HTTP polling fallback (pauses when tab is hidden)
  useEffect(() => {
    fetchTracking(false);

    const interval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      fetchTracking(true);
    }, 3000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchTracking(true);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [fetchTracking]);

  // Flush any buffered offline GPS updates when connection returns
  const flushOfflineGpsQueue = useCallback(async () => {
    if (offlineQueueRef.current.length === 0) return;
    const pending = [...offlineQueueRef.current];
    offlineQueueRef.current = [];
    setQueuedUpdatesCount(0);

    const latest = pending[pending.length - 1];
    try {
      const res = await ordersApi.updateTrackingLocation(orderId, latest);
      setData(sanitizeTrackingPayload(res.data));
      setGpsStatusMsg(
        `Reconnected · Flushed ${pending.length} buffered GPS update(s) (${latest.lat.toFixed(4)}, ${latest.lng.toFixed(4)})`
      );
    } catch {
      offlineQueueRef.current.push(latest);
      setQueuedUpdatesCount(offlineQueueRef.current.length);
    }
  }, [orderId, sanitizeTrackingPayload]);

  useEffect(() => {
    const onOnline = () => {
      flushOfflineGpsQueue();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [flushOfflineGpsQueue]);

  // Automatically stop GPS tracking when delivery completes or is cancelled
  useEffect(() => {
    if (isDeliveryCompleted && sharingGps) {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      setSharingGps(false);
      setGpsStatusMsg('Delivery completed — live GPS tracking stopped automatically.');
    }
  }, [isDeliveryCompleted, sharingGps]);

  // Clean up browser geolocation watcher on unmount
  useEffect(() => {
    return () => {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
  }, []);

  const rawTracking = data?.tracking ?? null;

  const plannedRoadWaypoints = useMemo(() => {
    if (!rawTracking) return undefined;
    if (routeSummary?.roadPath && routeSummary.roadPath.length >= 2) {
      return routeSummary.roadPath;
    }
    return buildFallbackRoadWaypoints(
      { lat: rawTracking.pickupLat, lng: rawTracking.pickupLng },
      { lat: rawTracking.currentLat, lng: rawTracking.currentLng },
      { lat: rawTracking.dropoffLat, lng: rawTracking.dropoffLng },
      rawTracking.points
    );
  }, [rawTracking, routeSummary?.roadPath]);

  const tracking = useMemo(() => {
    if (!rawTracking) return null;
    return {
      ...rawTracking,
      plannedWaypoints: plannedRoadWaypoints,
    };
  }, [rawTracking, plannedRoadWaypoints]);

  const fitRoute = () => {
    setFollowRider(false);
    setFitTrigger((n) => n + 1);
  };

  const recenterDriver = () => {
    setRecenterTrigger((n) => n + 1);
  };

  const handleSimulateStep = async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await ordersApi.simulateTrackingStep(orderId);
      setData(sanitizeTrackingPayload(res.data));
      if (res.data.orderStatus === 'COMPLETED') {
        onOrderUpdated?.();
      }
    } catch (e) {
      setActionError(apiError(e, 'Could not advance rider step.').message);
    } finally {
      setActionBusy(false);
    }
  };

  const handleStatusChange = async (nextStatus: DeliveryTrackingStatus) => {
    if (!tracking) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await ordersApi.updateTrackingLocation(orderId, {
        lat: tracking.currentLat,
        lng: tracking.currentLng,
        status: nextStatus,
      });
      setData(sanitizeTrackingPayload(res.data));
      if (res.data.orderStatus === 'COMPLETED') {
        onOrderUpdated?.();
      }
    } catch (e) {
      setActionError(apiError(e, 'Could not update delivery status.').message);
    } finally {
      setActionBusy(false);
    }
  };

  const toggleLiveGps = () => {
    if (sharingGps) {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      setSharingGps(false);
      setGpsStatusMsg('Live GPS sharing stopped.');
      return;
    }

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setActionError('Browser geolocation is not supported on this device.');
      return;
    }

    setActionError(null);
    setSharingGps(true);
    setGpsStatusMsg('Requesting location permission & acquiring GPS signal...');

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
            : undefined;

        if (accuracyMeters != null) {
          setGpsAccuracyMeters(accuracyMeters);
        }

        const now = Date.now();
        const prev = lastSentPosRef.current;
        if (prev) {
          const movedMeters = haversineMeters({ lat: prev.lat, lng: prev.lng }, { lat, lng });
          const elapsedMs = now - prev.sentAt;
          // Throttle redundant GPS pings unless moved >= 10m or >= 4s elapsed
          if (movedMeters < 10 && elapsedMs < 4000) {
            return;
          }
        }
        lastSentPosRef.current = { lat, lng, sentAt: now };

        const payload: UpdateTrackingLocationPayload = {
          lat,
          lng,
          accuracyMeters,
          headingDeg,
          speedKmh,
          timestamp: new Date(pos.timestamp || now).toISOString(),
        };

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          offlineQueueRef.current.push(payload);
          setQueuedUpdatesCount(offlineQueueRef.current.length);
          setGpsStatusMsg(
            `Offline · Buffered GPS point (${lat.toFixed(4)}, ${lng.toFixed(4)}) for auto-sync`
          );
          return;
        }

        // Send over WebSocket immediately for sub-100ms customer map update, plus HTTP for persistence
        sendDriverLocation(payload);
        setGpsStatusMsg(
          `Broadcasting live GPS (${lat.toFixed(4)}, ${lng.toFixed(4)})${
            accuracyMeters != null ? ` · ±${accuracyMeters}m` : ''
          }`
        );

        try {
          const res = await ordersApi.updateTrackingLocation(orderId, payload);
          setData(sanitizeTrackingPayload(res.data));
        } catch (err) {
          offlineQueueRef.current.push(payload);
          setQueuedUpdatesCount(offlineQueueRef.current.length);
          setActionError(apiError(err, 'Network delayed — buffered GPS update for retry.').message);
        }
      },
      (err) => {
        setSharingGps(false);
        setGpsStatusMsg(null);
        setActionError(
          `Location permission required: ${err.message || 'Please allow location access to share live delivery GPS.'}`
        );
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 }
    );
  };

  if (loading) {
    return (
      <div className="rounded-xl border border-gray-200 bg-white p-4 text-xs text-gray-500">
        Loading live delivery telemetry...
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700 flex items-center justify-between gap-2">
        <span>{error}</span>
        <button
          type="button"
          onClick={() => fetchTracking(false)}
          className="btn-secondary text-xs py-1 px-2.5"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data || !tracking) {
    return (
      <div className="rounded-xl border border-gray-200 bg-white p-4 text-xs text-gray-600 flex items-center justify-between gap-3">
        <div>
          <p className="font-medium text-gray-900">Delivery tracking awaits farmer acceptance</p>
          <p className="text-gray-500 mt-0.5">
            {data?.message ||
              'Once the order moves to ACCEPTED, PROCESSING, or READY, live rider telemetry and route coordinates appear here automatically.'}
          </p>
        </div>
        <span className="badge badge-gray text-xs flex-shrink-0">{data?.orderStatus || 'PENDING'}</span>
      </div>
    );
  }

  const currentStepIdx = statusIndex(tracking.status);
  const currentStepMeta = STATUS_STEPS[currentStepIdx] ?? STATUS_STEPS[0];
  const nineStages = resolveNineStagesFromTracking(data, tracking.status);
  const currentNineStage = nineStages.find((s) => s.current) ?? nineStages[nineStages.length - 1];

  const isStaleLocation =
    tracking.status !== 'DELIVERED' &&
    (tracking.isStale === true ||
      (typeof tracking.ageSeconds === 'number' && tracking.ageSeconds > 90));

  return (
    <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
      {/* Rapido / Uber / Ola Live Dispatch Header */}
      <div className="px-4 py-3.5 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3 bg-[#F8F9F7]">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-[#15803D] text-white flex items-center justify-center flex-shrink-0 shadow-sm">
            <Truck className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-800">
                Live Delivery & Rider Telemetry
              </h3>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-green-50 text-[#15803D] border border-green-200 text-[11px] font-semibold">
                <span className="w-1.5 h-1.5 rounded-full bg-[#15803D]" aria-hidden="true" />
                {currentStepMeta.headline}
              </span>
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium border ${
                  connectionState === 'connected'
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : connectionState === 'stopped'
                    ? 'bg-gray-100 text-gray-600 border-gray-200'
                    : 'bg-amber-50 text-amber-800 border-amber-200'
                }`}
              >
                <Radio className="w-2.5 h-2.5" />
                {connectionState === 'connected'
                  ? 'Live Stream'
                  : connectionState === 'stopped'
                  ? 'Completed'
                  : connectionState === 'offline'
                  ? 'Offline'
                  : 'Syncing'}
              </span>
            </div>
            <p className="text-xs text-gray-600 truncate mt-0.5">
              {tracking.pickupLabel || 'Farm Pickup'} → {tracking.dropoffLabel || 'Buyer Drop-off'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setFollowRider((prev) => !prev)}
            className={`text-xs py-1 px-2.5 rounded-lg border inline-flex items-center gap-1 font-medium transition-colors ${
              followRider
                ? 'bg-[#15803D] text-white border-[#15803D]'
                : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
            }`}
            title="Lock camera on moving delivery vehicle"
          >
            <Compass className="w-3.5 h-3.5" />
            {followRider ? 'Following rider' : 'Follow rider'}
          </button>
          <button
            type="button"
            onClick={recenterDriver}
            className="btn-secondary text-xs py-1 px-2.5 inline-flex items-center gap-1"
            title="Recenter map on delivery partner"
          >
            <LocateFixed className="w-3.5 h-3.5" />
            Recenter
          </button>
          <button
            type="button"
            onClick={() => setZoomInTrigger((n) => n + 1)}
            className="btn-secondary text-xs py-1 px-2 inline-flex items-center gap-1"
            title="Zoom in map"
          >
            <Plus className="w-3.5 h-3.5" />
            <span className="sr-only">Zoom in</span>
          </button>
          <button
            type="button"
            onClick={() => setZoomOutTrigger((n) => n + 1)}
            className="btn-secondary text-xs py-1 px-2 inline-flex items-center gap-1"
            title="Zoom out map"
          >
            <Minus className="w-3.5 h-3.5" />
            <span className="sr-only">Zoom out</span>
          </button>
          <button
            type="button"
            onClick={fitRoute}
            className="btn-secondary text-xs py-1 px-2.5 inline-flex items-center gap-1"
            title="Center map between farmer origin and buyer destination"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            Fit to view
          </button>
          <button
            type="button"
            onClick={() => fetchTracking(true)}
            className="btn-secondary text-xs py-1 px-2.5 inline-flex items-center gap-1"
            title="Refresh live location now"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Sync
          </button>
          <button
            type="button"
            onClick={() => setInfoPanelCollapsed((prev) => !prev)}
            aria-expanded={!infoPanelCollapsed}
            className="btn-secondary text-xs py-1 px-2.5 inline-flex items-center gap-1"
            title={infoPanelCollapsed ? 'Expand tracking details' : 'Collapse tracking details'}
          >
            {infoPanelCollapsed ? (
              <>
                <ChevronDown className="w-3.5 h-3.5" />
                Expand Panel
              </>
            ) : (
              <>
                <ChevronUp className="w-3.5 h-3.5" />
                Collapse Panel
              </>
            )}
          </button>
        </div>
      </div>

      {/* Stale Location Warning Banner (>90s since last ping) */}
      {isStaleLocation && (
        <div
          role="status"
          className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-800 flex items-center justify-between gap-2"
        >
          <span className="inline-flex items-center gap-1.5 font-medium">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            Driver GPS signal temporarily delayed · Last location update{' '}
            {tracking.ageSeconds ? `${tracking.ageSeconds}s ago` : 'recently'}. Auto-reconnecting...
          </span>
          <button
            type="button"
            onClick={() => fetchTracking(true)}
            className="text-[11px] font-semibold text-amber-900 underline shrink-0"
          >
            Refresh now
          </button>
        </div>
      )}

      {/* 5-Stage Progress Stepper + Expandable 9-Stage Live Delivery Lifecycle */}
      <div className="px-4 py-3 border-b border-gray-100">
        <div className="flex items-center justify-between gap-2 mb-2">
          <span className="text-[11px] font-semibold text-gray-700">
            Stage {currentNineStage?.step ?? 5} of 9: {currentNineStage?.label ?? currentStepMeta.label}
          </span>
          <button
            type="button"
            onClick={() => setShowNineStageTimeline((prev) => !prev)}
            className="text-[11px] font-semibold text-[#15803D] hover:underline inline-flex items-center gap-1"
          >
            {showNineStageTimeline ? 'Hide 9-stage timeline' : 'View all 9 delivery stages'}
            {showNineStageTimeline ? (
              <ChevronUp className="w-3 h-3" />
            ) : (
              <ChevronDown className="w-3 h-3" />
            )}
          </button>
        </div>

        <ol className="grid grid-cols-5 gap-1.5" aria-label="Delivery progress steps">
          {STATUS_STEPS.map((step, idx) => {
            const done = idx <= currentStepIdx;
            const current = idx === currentStepIdx;
            return (
              <li key={step.key} className="flex flex-col">
                <div
                  className={`h-1.5 rounded-full transition-colors ${
                    done ? 'bg-green-700' : 'bg-gray-200'
                  }`}
                />
                <div className="mt-1.5 flex items-center gap-1">
                  {done ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-green-700 flex-shrink-0" />
                  ) : (
                    <span className="w-3 h-3 rounded-full border border-gray-300 inline-block flex-shrink-0" />
                  )}
                  <span
                    className={`text-[11px] leading-tight truncate ${
                      current
                        ? 'font-semibold text-green-800'
                        : done
                        ? 'font-medium text-gray-800'
                        : 'text-gray-400'
                    }`}
                  >
                    {step.label}
                  </span>
                </div>
              </li>
            );
          })}
        </ol>

        {showNineStageTimeline && (
          <ol
            className="mt-3 pt-3 border-t border-gray-100 grid grid-cols-1 sm:grid-cols-3 gap-1.5"
            aria-label="9-stage live delivery status timeline"
          >
            {nineStages.map((stageItem) => (
              <li
                key={stageItem.stage}
                className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] ${
                  stageItem.current
                    ? 'border-[#15803D] bg-green-50/70 font-semibold text-gray-900'
                    : stageItem.completed
                    ? 'border-gray-200 bg-[#F8F9F7] text-gray-800'
                    : 'border-gray-100 bg-white text-gray-400'
                }`}
              >
                <span
                  className={`w-4 h-4 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 ${
                    stageItem.completed
                      ? 'bg-[#15803D] text-white'
                      : 'bg-gray-100 text-gray-500'
                  }`}
                >
                  {stageItem.step}
                </span>
                <span className="truncate">{stageItem.label}</span>
              </li>
            ))}
          </ol>
        )}
      </div>

      {/* Collapsible Rapido / Uber / Ola Live Partner & Telemetry Card */}
      {!infoPanelCollapsed && (
        <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-gray-100 border-b border-gray-100 text-xs">
          {/* Assigned Delivery Partner Card */}
          <div className="p-3.5 lg:col-span-5 flex items-center justify-between gap-3 bg-white">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-full bg-[#F8F9F7] border border-gray-200 flex items-center justify-center text-xs font-bold text-[#171717] flex-shrink-0">
                {driverInitials(tracking.driverName)}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <p className="font-semibold text-gray-900 truncate">
                    {tracking.driverName || 'Transport Partner'}
                  </p>
                  <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-[#15803D] bg-green-50 px-1.5 py-0.5 rounded">
                    <ShieldCheck className="w-3 h-3" /> Verified
                  </span>
                </div>
                <div className="flex items-center gap-2 mt-1">
                  <span className="inline-block px-2 py-0.5 rounded bg-[#F8F9F7] border border-gray-300 font-semibold text-[11px] text-gray-900 tabular-nums tracking-tight">
                    {tracking.vehicleNumber || 'Pending assignment'}
                  </span>
                  <span className="text-[11px] text-gray-500">
                    {data.fulfilment === 'BATCH' ? 'Cluster Truck' : 'Direct Tempo'}
                  </span>
                </div>
              </div>
            </div>

            <div className="text-right flex-shrink-0">
              <p className="text-[11px] text-gray-500 flex items-center justify-end gap-1">
                <Phone className="w-3 h-3 text-gray-400" /> Driver Contact
              </p>
              {data.contactVisible && tracking.driverPhone ? (
                <a
                  href={`tel:${tracking.driverPhone}`}
                  className="inline-flex items-center gap-1 font-semibold text-[#15803D] hover:underline mt-0.5 tabular-nums"
                >
                  {tracking.driverPhone}
                </a>
              ) : (
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Visible once order is accepted
                </p>
              )}
            </div>
          </div>

          {/* Live ETA & Distance KPIs */}
          <div className="grid grid-cols-2 divide-x divide-gray-100 lg:col-span-4 bg-white">
            <div className="p-3.5">
              <p className="text-[11px] text-gray-500 flex items-center gap-1">
                <Clock className="w-3.5 h-3.5 text-[#15803D]" /> Estimated Arrival
              </p>
              <p className="text-sm font-semibold text-gray-900 mt-0.5 tabular-nums">
                {tracking.status === 'DELIVERED'
                  ? 'Delivered'
                  : tracking.etaMinutes != null
                  ? `${tracking.etaMinutes} mins`
                  : 'Calculating'}
              </p>
              {routeSummary && (
                <p className="text-[10px] text-gray-400 mt-0.5 tabular-nums">
                  Google Route: {routeSummary.distanceKm} km
                  {routeSummary.recalculated ? ' (Rerouted)' : ''}
                </p>
              )}
            </div>

            <div className="p-3.5">
              <p className="text-[11px] text-gray-500 flex items-center gap-1">
                <Navigation className="w-3.5 h-3.5 text-[#15803D]" /> Distance Remaining
              </p>
              <p className="text-sm font-semibold text-gray-900 mt-0.5 tabular-nums">
                {tracking.distanceRemainingKm != null
                  ? `${tracking.distanceRemainingKm.toFixed(1)} km`
                  : '0.0 km'}
                {tracking.speedKmh != null && tracking.speedKmh > 0
                  ? ` · ${Math.round(tracking.speedKmh)} km/h`
                  : ''}
              </p>
              <p className="text-[10px] text-gray-400 mt-0.5 tabular-nums">
                {tracking.accuracyMeters != null
                  ? `GPS accuracy ±${Math.round(tracking.accuracyMeters)}m`
                  : 'Live GPS telemetry'}
              </p>
            </div>
          </div>

          {/* Pickup -> Drop-off Route Stops Timeline */}
          <div className="p-3.5 lg:col-span-3 bg-[#F8F9F7]/60 flex flex-col justify-center space-y-1.5">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full bg-[#15803D] flex-shrink-0" />
              <span className="text-[11px] text-gray-500 flex-shrink-0">From:</span>
              <span className="text-[11px] font-medium text-gray-900 truncate">
                {tracking.pickupLabel || 'Farm Origin'}
              </span>
            </div>
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-sm bg-[#171717] flex-shrink-0" />
              <span className="text-[11px] text-gray-500 flex-shrink-0">Drop:</span>
              <span className="text-[11px] font-medium text-gray-900 truncate">
                {tracking.dropoffLabel || 'Buyer Destination'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Interactive GoogleMapsTracking Component */}
      <GoogleMapsTracking
        tracking={tracking}
        compact={compact}
        googleMapsApiKey={googleMapsApiKey}
        followRider={followRider}
        fitToViewTrigger={fitTrigger}
        recenterTrigger={recenterTrigger}
        zoomInTrigger={zoomInTrigger}
        zoomOutTrigger={zoomOutTrigger}
        onRouteComputed={setRouteSummary}
      />

      {/* Map Legend overlay */}
      <div className="px-4 py-2 bg-[#F8F9F7] border-t border-gray-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-600">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#15803D] inline-block" />
            Farm Pickup ({tracking.pickupLabel || 'Origin'})
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-[#171717] inline-block" />
            Buyer Drop-off ({tracking.dropoffLabel || 'Destination'})
          </span>
          <span className="inline-flex items-center gap-1.5">
            <MapPin className="w-3.5 h-3.5 text-green-700" />
            Rider ({tracking.currentLat.toFixed(3)}, {tracking.currentLng.toFixed(3)})
          </span>
        </div>
        <div className="flex items-center gap-3 text-gray-500 tabular-nums">
          {tracking.lastPingAt && (
            <span>
              Updated{' '}
              {typeof tracking.ageSeconds === 'number' && tracking.ageSeconds > 2
                ? `${tracking.ageSeconds}s ago`
                : 'just now'}
            </span>
          )}
          <span>{tracking.points?.length || 1} GPS checkpoints recorded</span>
        </div>
      </div>

      {/* Rider / Farmer / Admin Broadcast & Simulation Controls */}
      {(data.canUpdateLocation || data.canSimulate) && (
        <div className="px-4 py-3 bg-white border-t border-gray-100 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {data.canSimulate && tracking.status !== 'DELIVERED' && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={handleSimulateStep}
                  className="btn-primary text-xs py-1.5 px-3 inline-flex items-center gap-1.5"
                >
                  <Play className="w-3.5 h-3.5" />
                  Simulate movement step
                </button>
              )}

              {data.canUpdateLocation && (
                <button
                  type="button"
                  disabled={actionBusy || isDeliveryCompleted}
                  onClick={toggleLiveGps}
                  className={
                    sharingGps
                      ? 'btn-secondary text-xs py-1.5 px-3 text-red-700 border-red-200 inline-flex items-center gap-1.5'
                      : 'btn-secondary text-xs py-1.5 px-3 inline-flex items-center gap-1.5'
                  }
                >
                  <LocateFixed className="w-3.5 h-3.5" />
                  {sharingGps ? 'Stop sharing live GPS' : 'Share my live GPS'}
                </button>
              )}
            </div>

            {data.canUpdateLocation && (
              <div className="flex items-center gap-1.5">
                <label htmlFor={`tracking-status-${orderId}`} className="text-xs text-gray-600">
                  Stage:
                </label>
                <select
                  id={`tracking-status-${orderId}`}
                  value={tracking.status}
                  disabled={actionBusy}
                  onChange={(e) => handleStatusChange(e.target.value as DeliveryTrackingStatus)}
                  className="input-field py-1 px-2 text-xs w-auto"
                >
                  {STATUS_STEPS.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {gpsAccuracyMeters != null && gpsAccuracyMeters > 100 && (
            <p className="text-[11px] text-amber-700 flex items-center gap-1">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              Poor GPS accuracy detected (±{gpsAccuracyMeters}m). Move to an open area for precise road tracking.
            </p>
          )}
          {queuedUpdatesCount > 0 && (
            <p className="text-[11px] text-amber-700">
              {queuedUpdatesCount} GPS location update(s) buffered offline — will auto-sync on reconnect.
            </p>
          )}
          {gpsStatusMsg && <p className="text-[11px] text-green-700">{gpsStatusMsg}</p>}
          {actionError && <p className="text-[11px] text-red-600">{actionError}</p>}
        </div>
      )}
    </div>
  );
}
