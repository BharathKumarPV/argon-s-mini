import { useState, useEffect, useRef, useCallback } from 'react';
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
} from 'lucide-react';
import { ordersApi } from '../../api/orders';
import { apiError } from '../../api/client';
import GoogleMapsTracking from './GoogleMapsTracking';
import type {
  DeliveryTrackingStatus,
  OrderTrackingResponse,
} from '../../types';

const STATUS_STEPS: Array<{ key: DeliveryTrackingStatus; label: string; headline: string }> = [
  { key: 'ASSIGNED', label: 'Assigned', headline: 'Partner Assigned · Heading to Farm Pickup' },
  { key: 'PICKED_UP', label: 'Picked Up', headline: 'Produce Loaded · Departing Farm' },
  { key: 'IN_TRANSIT', label: 'In Transit', headline: 'On the Way to Buyer Drop-off' },
  { key: 'NEAR_DROP', label: 'Near Drop', headline: 'Arriving Soon at Destination' },
  { key: 'DELIVERED', label: 'Delivered', headline: 'Shipment Delivered & Verified' },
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
  const [followRider, setFollowRider] = useState(false);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [zoomInTrigger, setZoomInTrigger] = useState(0);
  const [zoomOutTrigger, setZoomOutTrigger] = useState(0);
  const [routeSummary, setRouteSummary] = useState<{ distanceKm: number; durationMin: number } | null>(null);

  const watchIdRef = useRef<number | null>(null);

  const useGoogleMaps = Boolean(googleMapsApiKey);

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
        const raw = res.data;
        if (raw?.tracking) {
          raw.tracking = {
            ...raw.tracking,
            pickupLabel: raw.tracking.pickupLabel?.replace(/\s*\[DEMO\]\s*/gi, '').trim() || raw.tracking.pickupLabel,
            dropoffLabel: raw.tracking.dropoffLabel?.replace(/\s*\[DEMO\]\s*/gi, '').trim() || raw.tracking.dropoffLabel,
            driverName: raw.tracking.driverName?.replace(/\s*\[DEMO\]\s*/gi, '').trim() || raw.tracking.driverName,
          };
        }
        setData(raw);
      } catch (e) {
        if (!silent) {
          setError(apiError(e, 'Unable to load live delivery tracking.').message);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [orderId]
  );

  // Initial load + 3-second serverless-safe HTTP polling (pauses when tab is hidden)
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

  // Clean up browser geolocation watcher on unmount
  useEffect(() => {
    return () => {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
  }, []);

  const tracking = data?.tracking ?? null;

  const fitRoute = () => {
    setFollowRider(false);
    setFitTrigger((n) => n + 1);
  };

  const handleSimulateStep = async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await ordersApi.simulateTrackingStep(orderId);
      setData(res.data);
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
      setData(res.data);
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
    setGpsStatusMsg('Acquiring browser GPS position...');

    watchIdRef.current = navigator.geolocation.watchPosition(
      async (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lng = Number(pos.coords.longitude.toFixed(6));
        const headingDeg =
          pos.coords.heading != null && Number.isFinite(pos.coords.heading)
            ? Math.round(pos.coords.heading)
            : undefined;
        const speedKmh =
          pos.coords.speed != null && Number.isFinite(pos.coords.speed)
            ? Number((pos.coords.speed * 3.6).toFixed(1))
            : undefined;

        setGpsStatusMsg(`Broadcasting live GPS (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
        try {
          const res = await ordersApi.updateTrackingLocation(orderId, {
            lat,
            lng,
            headingDeg,
            speedKmh,
          });
          setData(res.data);
        } catch (err) {
          setActionError(apiError(err, 'Failed to push live GPS coordinates.').message);
        }
      },
      (err) => {
        setSharingGps(false);
        setGpsStatusMsg(null);
        setActionError(`Geolocation error: ${err.message || 'Permission denied.'}`);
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
            </div>
            <p className="text-xs text-gray-600 truncate mt-0.5">
              {tracking.pickupLabel || 'Farm Pickup'} → {tracking.dropoffLabel || 'Buyer Drop-off'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {useGoogleMaps && (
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
          )}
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
        </div>
      </div>

      {/* 5-Stage Progress Stepper */}
      <div className="px-4 py-3 border-b border-gray-100">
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
      </div>

      {/* Rapido / Uber / Ola Live Partner & Telemetry Card */}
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
              Live GPS telemetry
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

      {/* Interactive GoogleMapsTracking Component */}
      <GoogleMapsTracking
        tracking={tracking}
        compact={compact}
        googleMapsApiKey={googleMapsApiKey}
        followRider={followRider}
        fitToViewTrigger={fitTrigger}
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
        <span className="text-gray-500 tabular-nums">
          {tracking.points?.length || 1} GPS checkpoints recorded
        </span>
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
                  disabled={actionBusy}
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

          {gpsStatusMsg && <p className="text-[11px] text-green-700">{gpsStatusMsg}</p>}
          {actionError && <p className="text-[11px] text-red-600">{actionError}</p>}
        </div>
      )}
    </div>
  );
}
