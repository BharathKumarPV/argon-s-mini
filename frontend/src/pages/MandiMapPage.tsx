import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import 'leaflet/dist/leaflet.css';
import {
  MapPin,
  Navigation,
  Truck,
  Phone,
  Clock,
  Play,
  RotateCcw,
  Maximize2,
  ZoomIn,
  ZoomOut,
  CheckCircle2,
  Package,
} from 'lucide-react';
import { marketsApi } from '../api/markets';
import { apiError } from '../api/client';
import { useOptionalAuth } from '../hooks/useAuth';
import type { Market, DeliveryTrackingStatus } from '../types';
import LoadingSkeleton from '../components/UI/LoadingSkeleton';
import ErrorState from '../components/UI/ErrorState';
import GoogleMapsTracking from '../components/Orders/GoogleMapsTracking';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface CorridorPreset {
  id: string;
  label: string;
  commodity: string;
  fulfilment: 'BATCH' | 'SINGLE';
  driverName: string;
  driverPhone: string;
  vehicleNumber: string;
  pickup: { lat: number; lng: number; label: string };
  dropoff: { lat: number; lng: number; label: string };
  waypoints: Array<{ lat: number; lng: number; status: DeliveryTrackingStatus; speedKmh: number; distKm: number; etaMin: number }>;
}

const LIVE_CORRIDOR_PRESETS: CorridorPreset[] = [
  {
    id: 'corridor-nashik-pune',
    label: 'Nashik Farm Gate → Pune Buyer Hub',
    commodity: 'Lasalgaon Red Onion · 250 kg',
    fulfilment: 'BATCH',
    driverName: 'Vikram Chauhan',
    driverPhone: '9876543210',
    vehicleNumber: 'MH-15-KC-4021',
    pickup: { lat: 19.9975, lng: 73.7898, label: 'Rampur Farm, Nashik, Maharashtra' },
    dropoff: { lat: 18.5204, lng: 73.8567, label: 'Priya Agro Hub, Pune, Maharashtra' },
    waypoints: [
      { lat: 19.9975, lng: 73.7898, status: 'ASSIGNED', speedKmh: 28, distKm: 164.3, etaMin: 235 },
      { lat: 19.721, lng: 73.845, status: 'PICKED_UP', speedKmh: 44, distKm: 133.5, etaMin: 182 },
      { lat: 19.415, lng: 73.892, status: 'IN_TRANSIT', speedKmh: 48, distKm: 99.6, etaMin: 124 },
      { lat: 19.105, lng: 73.914, status: 'IN_TRANSIT', speedKmh: 46, distKm: 65.1, etaMin: 85 },
      { lat: 18.812, lng: 73.888, status: 'NEAR_DROP', speedKmh: 34, distKm: 32.4, etaMin: 57 },
      { lat: 18.5204, lng: 73.8567, status: 'DELIVERED', speedKmh: 0, distKm: 0, etaMin: 0 },
    ],
  },
  {
    id: 'corridor-sinnar-mumbai',
    label: 'Sinnar Direct Tempo → Vashi Navi Mumbai',
    commodity: 'Fresh Hybrid Tomatoes · 120 kg',
    fulfilment: 'SINGLE',
    driverName: 'Suresh Jadhav',
    driverPhone: '9823415678',
    vehicleNumber: 'MH-12-KC-7814',
    pickup: { lat: 19.85, lng: 73.99, label: 'Sinnar Farm Gate, Maharashtra' },
    dropoff: { lat: 19.0658, lng: 73.0005, label: 'Vashi APMC Delivery Bay, Navi Mumbai' },
    waypoints: [
      { lat: 19.85, lng: 73.99, status: 'ASSIGNED', speedKmh: 30, distKm: 136.2, etaMin: 190 },
      { lat: 19.66, lng: 73.68, status: 'PICKED_UP', speedKmh: 45, distKm: 98.4, etaMin: 131 },
      { lat: 19.42, lng: 73.38, status: 'IN_TRANSIT', speedKmh: 50, distKm: 56.1, etaMin: 67 },
      { lat: 19.21, lng: 73.14, status: 'NEAR_DROP', speedKmh: 32, distKm: 21.8, etaMin: 41 },
      { lat: 19.0658, lng: 73.0005, status: 'DELIVERED', speedKmh: 0, distKm: 0, etaMin: 0 },
    ],
  },
  {
    id: 'corridor-karnal-delhi',
    label: 'Karnal Grain Hub → Azadpur Mandi Delhi',
    commodity: 'Sharbati Wheat · 500 kg',
    fulfilment: 'BATCH',
    driverName: 'Harpreet Singh Gill',
    driverPhone: '9814056789',
    vehicleNumber: 'PB-10-KC-9032',
    pickup: { lat: 29.6857, lng: 76.9905, label: 'Karnal Farm Cluster, Haryana' },
    dropoff: { lat: 28.7225, lng: 77.1617, label: 'Azadpur Mandi Gate 2, Delhi' },
    waypoints: [
      { lat: 29.6857, lng: 76.9905, status: 'ASSIGNED', speedKmh: 32, distKm: 108.4, etaMin: 145 },
      { lat: 29.39, lng: 77.04, status: 'PICKED_UP', speedKmh: 48, distKm: 75.2, etaMin: 94 },
      { lat: 29.08, lng: 77.1, status: 'IN_TRANSIT', speedKmh: 52, distKm: 40.3, etaMin: 46 },
      { lat: 28.86, lng: 77.14, status: 'NEAR_DROP', speedKmh: 30, distKm: 15.6, etaMin: 31 },
      { lat: 28.7225, lng: 77.1617, status: 'DELIVERED', speedKmh: 0, distKm: 0, etaMin: 0 },
    ],
  },
];

const TRACKING_STEPS: Array<{ key: DeliveryTrackingStatus; label: string }> = [
  { key: 'ASSIGNED', label: 'Rider Assigned' },
  { key: 'PICKED_UP', label: 'Picked Up' },
  { key: 'IN_TRANSIT', label: 'In Transit' },
  { key: 'NEAR_DROP', label: 'Near Drop-off' },
  { key: 'DELIVERED', label: 'Delivered' },
];

export default function MandiMapPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') === 'tracking' ? 'tracking' : 'markets';

  const [markets, setMarkets] = useState<Market[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mapRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<unknown>(null);
  const auth = useOptionalAuth();
  const authLoading = auth?.isLoading ?? false;

  // Live Google Maps Rider Tracking state
  const [selectedCorridorId, setSelectedCorridorId] = useState<string>(LIVE_CORRIDOR_PRESETS[0].id);
  const [stepIdx, setStepIdx] = useState<number>(2);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [zoomInTrigger, setZoomInTrigger] = useState(0);
  const [zoomOutTrigger, setZoomOutTrigger] = useState(0);

  const activeCorridor = useMemo(
    () => LIVE_CORRIDOR_PRESETS.find((c) => c.id === selectedCorridorId) ?? LIVE_CORRIDOR_PRESETS[0],
    [selectedCorridorId]
  );
  const clampedStepIdx = Math.min(stepIdx, activeCorridor.waypoints.length - 1);
  const currentWaypoint = activeCorridor.waypoints[clampedStepIdx];
  const currentStageOrder = TRACKING_STEPS.findIndex((s) => s.key === currentWaypoint.status);

  const loadMarkets = useCallback(() => {
    setIsLoading(true);
    setError(null);
    marketsApi
      .list({ limit: 200 })
      .then(({ data }) => setMarkets(data.data))
      .catch((err) => setError(apiError(err, 'Failed to load markets.').message))
      .finally(() => setIsLoading(false));
  }, []);

  useEffect(() => {
    if (authLoading) return;
    loadMarkets();
  }, [authLoading, loadMarkets]);

  useEffect(() => {
    if (activeTab !== 'markets' || !mapRef.current || markets.length === 0 || mapInstanceRef.current) return;

    let cancelled = false;

    import('leaflet').then((L) => {
      if (cancelled || !mapRef.current || mapInstanceRef.current) return;

      const map = L.default.map(mapRef.current).setView([22.5, 80], 5);
      mapInstanceRef.current = map;

      L.default.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 18,
        referrerPolicy: 'strict-origin-when-cross-origin',
      } as Record<string, unknown>).addTo(map);

      const icon = L.default.divIcon({
        className: '',
        html: `<div style="width:24px;height:24px;display:flex;align-items:center;justify-content:center;"><span style="width:10px;height:10px;background:#15803d;border:2px solid white;border-radius:50%;box-shadow:0 1px 3px rgba(0,0,0,0.3);display:block;"></span></div>`,
        iconSize: [24, 24],
        iconAnchor: [12, 12],
      });

      markets
        .filter((m) => m.latitude && m.longitude)
        .forEach((m) => {
          L.default
            .marker([m.latitude!, m.longitude!], {
              icon,
              title: `${m.name} (${m.district}, ${m.state})`,
              alt: m.name,
            })
            .addTo(map)
            .bindPopup(
              `<strong>${escapeHtml(m.name)}</strong><br/>${escapeHtml(m.district)}, ${escapeHtml(m.state)}${
                m.eNamStatus ? '<br/><span style="color:#15803d;font-size:11px">e-NAM Enabled</span>' : ''
              }<br/><a href="/mandi-prices/${encodeURIComponent(m.id)}" style="color:#15803d;font-size:12px;text-decoration:underline">View mandi prices</a>`
            );
        });
    });

    return () => {
      cancelled = true;
      if (mapInstanceRef.current) {
        (mapInstanceRef.current as { remove: () => void }).remove();
        mapInstanceRef.current = null;
      }
    };
  }, [markets, activeTab]);

  const marketsWithCoords = markets.filter((m) => m.latitude && m.longitude);

  const switchTab = (next: 'markets' | 'tracking') => {
    if (next === 'tracking') {
      setSearchParams({ tab: 'tracking' });
    } else {
      setSearchParams({});
    }
  };

  return (
    <div className="page-container">
      <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="section-heading">
            {activeTab === 'tracking' ? 'Live Delivery & Rider Tracking' : 'Market Map'}
          </h1>
          <p className="text-sm text-gray-500">
            {activeTab === 'tracking'
              ? 'Real-time Google Maps order & fleet telemetry from farm gate pickup to buyer delivery hub.'
              : 'APMC markets across India and live farm-to-buyer delivery tracking corridors.'}
          </p>
        </div>

        {/* Mode switcher between APMC Market Map and Live Google Maps Rider Tracking */}
        <div
          role="tablist"
          aria-label="Map view mode"
          className="inline-flex rounded-xl border border-gray-200 bg-[#F8F9F7] p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'markets'}
            onClick={() => switchTab('markets')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium transition-colors ${
              activeTab === 'markets'
                ? 'bg-[#15803D] text-white shadow-xs'
                : 'text-gray-700 hover:text-gray-900'
            }`}
          >
            <MapPin className="w-3.5 h-3.5" />
            APMC Market Map
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tracking'}
            onClick={() => switchTab('tracking')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium transition-colors ${
              activeTab === 'tracking'
                ? 'bg-[#15803D] text-white shadow-xs'
                : 'text-gray-700 hover:text-gray-900'
            }`}
          >
            <Navigation className="w-3.5 h-3.5" />
            Live Order Tracking (Google Maps)
          </button>
        </div>
      </div>

      {activeTab === 'tracking' ? (
        <div className="space-y-4">
          {/* Corridor & Controls Bar */}
          <div className="card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <span className="text-xs font-medium text-[#15803D] uppercase tracking-wider">
                  Active Fleet Dispatch Corridor
                </span>
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  {LIVE_CORRIDOR_PRESETS.map((corridor) => (
                    <button
                      key={corridor.id}
                      type="button"
                      onClick={() => {
                        setSelectedCorridorId(corridor.id);
                        setStepIdx(2);
                        setFitTrigger((n) => n + 1);
                      }}
                      className={`text-xs font-medium px-3 py-1.5 rounded-lg border transition-colors ${
                        activeCorridor.id === corridor.id
                          ? 'bg-[#15803D] text-white border-[#15803D]'
                          : 'bg-white text-gray-700 border-gray-200 hover:border-gray-300'
                      }`}
                    >
                      {corridor.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setZoomInTrigger((n) => n + 1)}
                  className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50"
                >
                  <ZoomIn className="w-3.5 h-3.5 text-[#15803D]" />
                  Zoom in
                </button>
                <button
                  type="button"
                  onClick={() => setZoomOutTrigger((n) => n + 1)}
                  className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50"
                >
                  <ZoomOut className="w-3.5 h-3.5 text-[#15803D]" />
                  Zoom out
                </button>
                <button
                  type="button"
                  onClick={() => setFitTrigger((n) => n + 1)}
                  className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50"
                >
                  <Maximize2 className="w-3.5 h-3.5 text-[#15803D]" />
                  Fit to view
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setStepIdx((prev) =>
                      prev >= activeCorridor.waypoints.length - 1 ? 0 : prev + 1
                    )
                  }
                  className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-[#15803D] text-white hover:bg-[#166534] transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  Simulate movement step
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setStepIdx(0);
                    setFitTrigger((n) => n + 1);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Reset
                </button>
              </div>
            </div>

            {/* 5-Stage Delivery Progress Stepper */}
            <div className="grid grid-cols-5 gap-1.5 pt-1">
              {TRACKING_STEPS.map((step, idx) => {
                const reached = idx <= currentStageOrder;
                const current = idx === currentStageOrder;
                return (
                  <div
                    key={step.key}
                    className={`rounded-lg border px-2.5 py-2 transition-colors ${
                      current
                        ? 'border-[#15803D] bg-[#15803D]/[0.06]'
                        : reached
                          ? 'border-gray-200 bg-[#F8F9F7]'
                          : 'border-gray-100 bg-white opacity-60'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <CheckCircle2
                        className={`w-3.5 h-3.5 shrink-0 ${
                          reached ? 'text-[#15803D]' : 'text-gray-300'
                        }`}
                      />
                      <span className="text-[11px] font-medium text-gray-800 truncate">
                        {step.label}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Live Google Maps Canvas */}
            <GoogleMapsTracking
              tracking={{
                id: activeCorridor.id,
                orderId: activeCorridor.id,
                batchId: activeCorridor.fulfilment === 'BATCH' ? `batch-${activeCorridor.id}` : null,
                status: currentWaypoint.status,
                driverName: activeCorridor.driverName,
                driverPhone: activeCorridor.driverPhone,
                vehicleNumber: activeCorridor.vehicleNumber,
                pickupLat: activeCorridor.pickup.lat,
                pickupLng: activeCorridor.pickup.lng,
                pickupLabel: activeCorridor.pickup.label,
                dropoffLat: activeCorridor.dropoff.lat,
                dropoffLng: activeCorridor.dropoff.lng,
                dropoffLabel: activeCorridor.dropoff.label,
                currentLat: currentWaypoint.lat,
                currentLng: currentWaypoint.lng,
                headingDeg: 165,
                speedKmh: currentWaypoint.speedKmh,
                distanceRemainingKm: currentWaypoint.distKm,
                etaMinutes: currentWaypoint.etaMin,
                lastPingAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                points: activeCorridor.waypoints.slice(0, clampedStepIdx + 1).map((pt, idx) => ({
                  id: `corridor-pt-${idx}`,
                  trackingId: activeCorridor.id,
                  lat: pt.lat,
                  lng: pt.lng,
                  recordedAt: new Date().toISOString(),
                })),
              }}
              fitToViewTrigger={fitTrigger}
              zoomInTrigger={zoomInTrigger}
              zoomOutTrigger={zoomOutTrigger}
            />

            {/* Telemetry Cards */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
              <div className="rounded-lg border border-gray-100 bg-[#F8F9F7] p-3">
                <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-1">
                  <Clock className="w-3.5 h-3.5 text-[#15803D]" />
                  <span>Estimated Arrival</span>
                </div>
                <p className="text-base font-semibold text-gray-900 tabular-nums">
                  {currentWaypoint.status === 'DELIVERED'
                    ? 'Arrived'
                    : `${currentWaypoint.etaMin} mins`}
                </p>
                <p className="text-[11px] text-gray-500 tabular-nums mt-0.5">
                  {currentWaypoint.distKm.toFixed(1)} km remaining · {currentWaypoint.speedKmh} km/h
                </p>
              </div>

              <div className="rounded-lg border border-gray-100 bg-[#F8F9F7] p-3">
                <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-1">
                  <Truck className="w-3.5 h-3.5 text-[#15803D]" />
                  <span>Assigned Fleet Driver</span>
                </div>
                <p className="text-sm font-semibold text-gray-900 truncate">
                  {activeCorridor.driverName}
                </p>
                <p className="text-[11px] text-gray-500 tabular-nums mt-0.5">
                  {activeCorridor.vehicleNumber} ({activeCorridor.fulfilment})
                </p>
              </div>

              <div className="rounded-lg border border-gray-100 bg-[#F8F9F7] p-3">
                <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-1">
                  <Phone className="w-3.5 h-3.5 text-[#15803D]" />
                  <span>Driver Contact</span>
                </div>
                <p className="text-sm font-semibold text-gray-900 tabular-nums">
                  {activeCorridor.driverPhone}
                </p>
                <p className="text-[11px] text-gray-500 mt-0.5">Verified KisanConnect Logistics</p>
              </div>

              <div className="rounded-lg border border-gray-100 bg-[#F8F9F7] p-3">
                <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-1">
                  <Package className="w-3.5 h-3.5 text-[#15803D]" />
                  <span>Consignment</span>
                </div>
                <p className="text-sm font-semibold text-gray-900 truncate">
                  {activeCorridor.commodity}
                </p>
                <p className="text-[11px] text-gray-500 truncate mt-0.5">
                  {activeCorridor.pickup.label.split(',')[0]} → {activeCorridor.dropoff.label.split(',')[0]}
                </p>
              </div>
            </div>
          </div>
        </div>
      ) : error ? (
        <ErrorState message={error} onRetry={loadMarkets} />
      ) : isLoading ? (
        <LoadingSkeleton type="map" rows={4} />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4 text-sm text-gray-600">
            <span className="flex items-center gap-1.5 whitespace-nowrap">
              <span className="w-3 h-3 bg-green-700 rounded-full border-2 border-white shadow inline-block flex-shrink-0" />
              Market location
            </span>
            <span className="font-medium whitespace-nowrap">
              {marketsWithCoords.length} of {markets.length} markets mapped
            </span>
          </div>

          <div
            ref={mapRef}
            aria-label="Interactive market map"
            className="w-full h-[320px] sm:h-[420px] md:h-[560px] rounded-xl border border-gray-200"
          />

          <div className="mt-4 card overflow-hidden">
            <div className="table-container">
              <table className="table-base" aria-label="APMC markets directory">
                <thead className="table-head">
                  <tr>
                    <th scope="col" className="table-th">Market</th>
                    <th scope="col" className="table-th">District</th>
                    <th scope="col" className="table-th">State</th>
                    <th scope="col" className="table-th">e-NAM</th>
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-gray-100">
                  {markets.slice(0, 20).map((m) => (
                    <tr key={m.id} className="table-tr">
                      <td className="table-td font-medium">
                        <Link to={`/mandi-prices/${m.id}`} className="text-green-700 hover:underline">
                          {m.name}
                        </Link>
                      </td>
                      <td className="table-td text-gray-600">{m.district}</td>
                      <td className="table-td text-gray-600">{m.state}</td>
                      <td className="table-td">
                        {m.eNamStatus ? <span className="badge badge-green">Yes</span> : <span className="badge badge-gray">No</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
