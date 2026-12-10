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
  Pause,
  RotateCcw,
  Maximize2,
  ZoomIn,
  ZoomOut,
  CheckCircle2,
  Package,
  ShieldCheck,
  KeyRound,
  Compass,
  Star,
  LocateFixed,
  ChevronDown,
  ChevronUp,
  Radio,
} from 'lucide-react';
import { marketsApi } from '../api/markets';
import { apiError } from '../api/client';
import { useOptionalAuth } from '../hooks/useAuth';
import { useDeliveryLocation } from '../context/LocationContext';
import type { Market, DeliveryTrackingStatus, NineDeliveryStage } from '../types';
import LoadingSkeleton from '../components/UI/LoadingSkeleton';
import ErrorState from '../components/UI/ErrorState';
import GoogleMapsTracking from '../components/Orders/GoogleMapsTracking';
import { computeBearingDegrees, haversineMeters } from '../lib/trackingGeo';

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
  driverRating: string;
  handoffPin: string;
  totalDistanceKm: number;
  baseDurationMin: number;
  avgSpeedKmh: number;
  pickup: { lat: number; lng: number; label: string };
  dropoff: { lat: number; lng: number; label: string };
  /** Dense real-road coordinates following actual highways, flyovers, and arterial streets */
  roadCoordinates: Array<{ lat: number; lng: number }>;
}

const LIVE_CORRIDOR_PRESETS: CorridorPreset[] = [
  {
    id: 'corridor-bengaluru-express',
    label: 'Bengaluru Farm Hub → Consumer Doorstep',
    commodity: 'Fresh Nandi Hills Vegetables & Organic Greens · 18 kg',
    fulfilment: 'SINGLE',
    driverName: 'Manjunath Gowda',
    driverPhone: '9845012345',
    vehicleNumber: 'KA-04-KC-2910',
    driverRating: '4.9',
    handoffPin: '4829',
    totalDistanceKm: 14.6,
    baseDurationMin: 29,
    avgSpeedKmh: 38,
    pickup: { lat: 13.0358, lng: 77.597, label: 'Hebbal Farm Aggregation Hub, Bengaluru' },
    dropoff: { lat: 12.9719, lng: 77.5137, label: 'Nagarbhavi Consumer Doorstep, Bengaluru 560072' },
    // 22-point arterial road geometry along Bellary Rd -> Mekhri Circle -> CV Raman Rd -> Malleshwaram -> Dr Rajkumar Rd -> Chord Rd -> Vijayanagar -> Nagarbhavi Ring Rd
    roadCoordinates: [
      { lat: 13.0358, lng: 77.5970 }, // Hebbal Flyover
      { lat: 13.0294, lng: 77.5941 }, // Bellary Rd / CBI Junction
      { lat: 13.0218, lng: 77.5902 }, // Ganga Nagar / Bellary Rd
      { lat: 13.0135, lng: 77.5862 }, // Approaching Mekhri Circle
      { lat: 13.0066, lng: 77.5831 }, // Mekhri Circle Underpass Turn
      { lat: 13.0052, lng: 77.5764 }, // CV Raman Rd (Sadashivanagar)
      { lat: 13.0041, lng: 77.5692 }, // IISc Circle / CV Raman Rd
      { lat: 13.0032, lng: 77.5618 }, // Malleshwaram 18th Cross
      { lat: 13.0014, lng: 77.5556 }, // Orion Mall / Brigade Gateway Junction
      { lat: 12.9968, lng: 77.5543 }, // Dr. Rajkumar Rd (Subramanyanagar)
      { lat: 12.9912, lng: 77.5532 }, // Navarang Circle (Rajajinagar)
      { lat: 12.9856, lng: 77.5521 }, // Rajajinagar 1st Block / Chord Rd Entry
      { lat: 12.9808, lng: 77.5478 }, // Chord Rd (Basaveshwaranagar Junction)
      { lat: 12.9766, lng: 77.5434 }, // Chord Rd (Hosahalli Metro)
      { lat: 12.9728, lng: 77.5398 }, // Vijayanagar Water Tank Junction
      { lat: 12.9701, lng: 77.5364 }, // Vijayanagar Main Rd
      { lat: 12.9706, lng: 77.5312 }, // Maruti Mandir / Service Rd
      { lat: 12.9714, lng: 77.5261 }, // Chandra Layout Main Rd
      { lat: 12.9721, lng: 77.5218 }, // Nagarbhavi BDA Complex Junction
      { lat: 12.9724, lng: 77.5181 }, // Nagarbhavi 2nd Stage Outer Ring Rd
      { lat: 12.9722, lng: 77.5154 }, // Nagarbhavi Main Rd
      { lat: 12.9719, lng: 77.5137 }, // Consumer Doorstep, Bengaluru 560072
    ],
  },
  {
    id: 'corridor-nashik-pune',
    label: 'Nashik Farm Gate → Pune Buyer Hub',
    commodity: 'Lasalgaon Red Onion · 250 kg',
    fulfilment: 'BATCH',
    driverName: 'Vikram Chauhan',
    driverPhone: '9876543210',
    vehicleNumber: 'MH-15-KC-4021',
    driverRating: '4.9',
    handoffPin: '7314',
    totalDistanceKm: 212.4,
    baseDurationMin: 245,
    avgSpeedKmh: 52,
    pickup: { lat: 19.9975, lng: 73.7898, label: 'Rampur Farm, Nashik, Maharashtra' },
    dropoff: { lat: 18.5204, lng: 73.8567, label: 'Priya Agro Hub, Pune, Maharashtra' },
    // 16-point NH-60 Nashik-Pune Highway road geometry
    roadCoordinates: [
      { lat: 19.9975, lng: 73.7898 }, // Nashik Dwarka Circle
      { lat: 19.9460, lng: 73.8350 }, // Nashik Road / Datta Mandir
      { lat: 19.8510, lng: 73.9910 }, // Sinnar Bypass NH-60
      { lat: 19.7180, lng: 74.1120 }, // Nandur Shingote
      { lat: 19.5760, lng: 74.2050 }, // Sangamner Bypass NH-60
      { lat: 19.4420, lng: 74.1780 }, // Ghargaon Ghat NH-60
      { lat: 19.3150, lng: 74.1210 }, // Alephata Junction
      { lat: 19.1240, lng: 73.9760 }, // Narayangaon NH-60
      { lat: 19.0050, lng: 73.9440 }, // Manchar Bypass
      { lat: 18.8540, lng: 73.8840 }, // Rajgurunagar (Khed)
      { lat: 18.7610, lng: 73.8610 }, // Chakan MIDC Chowk
      { lat: 18.6780, lng: 73.8490 }, // Moshi Toll Plaza
      { lat: 18.6290, lng: 73.8480 }, // Bhosari Nashik Phata
      { lat: 18.5790, lng: 73.8410 }, // Dapodi / Khadki
      { lat: 18.5410, lng: 73.8510 }, // Shivajinagar Wakdewadi
      { lat: 18.5204, lng: 73.8567 }, // Pune Buyer Hub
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
    driverRating: '4.8',
    handoffPin: '5902',
    totalDistanceKm: 174.0,
    baseDurationMin: 210,
    avgSpeedKmh: 49,
    pickup: { lat: 19.85, lng: 73.99, label: 'Sinnar Farm Gate, Maharashtra' },
    dropoff: { lat: 19.0658, lng: 73.0005, label: 'Vashi APMC Delivery Bay, Navi Mumbai' },
    // 14-point NH-160 Mumbai-Nashik Expressway road geometry
    roadCoordinates: [
      { lat: 19.8500, lng: 73.9900 }, // Sinnar
      { lat: 19.8720, lng: 73.8210 }, // Pandhurli / Ghoti Connector
      { lat: 19.7190, lng: 73.6280 }, // Ghoti / Igatpuri Toll
      { lat: 19.6580, lng: 73.4790 }, // Kasara Ghat NH-160
      { lat: 19.5640, lng: 73.3680 }, // Khardi
      { lat: 19.4510, lng: 73.3290 }, // Shahapur Bypass
      { lat: 19.3540, lng: 73.1890 }, // Padgha Toll
      { lat: 19.2810, lng: 73.0850 }, // Bhiwandi Bypass
      { lat: 19.2180, lng: 73.0120 }, // Mumbra / Kalwa Junction
      { lat: 19.1860, lng: 72.9780 }, // Thane Teen Hath Naka / Eastern Expy
      { lat: 19.1550, lng: 72.9960 }, // Airoli Bridge Connector
      { lat: 19.1190, lng: 73.0050 }, // Ghansoli / Kopar Khairane Thane-Belapur Rd
      { lat: 19.0840, lng: 73.0030 }, // Turbhe APMC Turn
      { lat: 19.0658, lng: 73.0005 }, // Vashi APMC Delivery Bay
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
    driverRating: '4.9',
    handoffPin: '8165',
    totalDistanceKm: 118.5,
    baseDurationMin: 145,
    avgSpeedKmh: 54,
    pickup: { lat: 29.6857, lng: 76.9905, label: 'Karnal Farm Cluster, Haryana' },
    dropoff: { lat: 28.7225, lng: 77.1617, label: 'Azadpur Mandi Gate 2, Delhi' },
    // 13-point NH-44 GT Karnal Road geometry
    roadCoordinates: [
      { lat: 29.6857, lng: 76.9905 }, // Karnal NH-44
      { lat: 29.5380, lng: 76.9740 }, // Gharaunda Toll NH-44
      { lat: 29.3909, lng: 76.9635 }, // Panipat Elevated Flyover
      { lat: 29.2360, lng: 77.0120 }, // Samalkha NH-44
      { lat: 29.1040, lng: 77.0580 }, // Murthal GT Road
      { lat: 28.9931, lng: 77.0910 }, // Sonipat Bahalgarh Chowk
      { lat: 28.8890, lng: 77.1240 }, // Kundli Border NH-44
      { lat: 28.8140, lng: 77.1390 }, // Alipur GT Karnal Rd
      { lat: 28.7650, lng: 77.1510 }, // Singhu / Libaspur Flyover
      { lat: 28.7380, lng: 77.1560 }, // Mukarba Chowk Outer Ring Rd
      { lat: 28.7225, lng: 77.1617 }, // Azadpur Mandi Gate 2
    ],
  },
];

const TRACKING_STEPS: Array<{ key: DeliveryTrackingStatus; label: string; subtitle: string }> = [
  { key: 'ASSIGNED', label: 'Rider Assigned', subtitle: 'Driver confirmed at farm hub' },
  { key: 'PICKED_UP', label: 'Picked Up', subtitle: 'Quality checked & loaded' },
  { key: 'IN_TRANSIT', label: 'In Transit', subtitle: 'Moving live toward your location' },
  { key: 'NEAR_DROP', label: 'Near Drop-off', subtitle: 'Approaching your neighborhood' },
  { key: 'DELIVERED', label: 'Delivered', subtitle: 'Verified doorstep handoff' },
];

const NINE_LIVE_STAGES: Array<{ stage: NineDeliveryStage; step: number; label: string }> = [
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
  const { activeAddress } = useDeliveryLocation();

  // Continuous real-time driver progression state (0.0 to 1.0 normalized progress along road vertices)
  const [selectedCorridorId, setSelectedCorridorId] = useState<string>(LIVE_CORRIDOR_PRESETS[0].id);
  const [routeFraction, setRouteFraction] = useState<number>(0.24);
  const [autoDrive, setAutoDrive] = useState<boolean>(true);
  const [followRider, setFollowRider] = useState<boolean>(false);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [recenterTrigger, setRecenterTrigger] = useState(0);
  const [zoomInTrigger, setZoomInTrigger] = useState(0);
  const [zoomOutTrigger, setZoomOutTrigger] = useState(0);
  const [showNineStageDrawer, setShowNineStageDrawer] = useState(false);
  const [detailsCollapsedMobile, setDetailsCollapsedMobile] = useState(false);
  const [googleRoadVertices, setGoogleRoadVertices] = useState<
    Record<string, Array<{ lat: number; lng: number }>>
  >({});

  const activeCorridor = useMemo(() => {
    const base = LIVE_CORRIDOR_PRESETS.find((c) => c.id === selectedCorridorId) ?? LIVE_CORRIDOR_PRESETS[0];
    if (base.id === 'corridor-bengaluru-express' && activeAddress) {
      const addrCity = activeAddress.city || activeAddress.district || 'Bengaluru';
      const addrPin = activeAddress.pincode || activeAddress.postalCode || '560072';
      return {
        ...base,
        dropoff: {
          ...base.dropoff,
          label: `${activeAddress.line1 ? `${activeAddress.line1}, ` : ''}${addrCity} ${addrPin}`,
        },
      };
    }
    return base;
  }, [selectedCorridorId, activeAddress]);

  // Use exact Google Routes API road vertices if computed, otherwise use our dense 22-point arterial road coordinates
  const activeRoadPath = useMemo(() => {
    const computed = googleRoadVertices[activeCorridor.id];
    if (computed && computed.length >= 4) {
      return computed;
    }
    return activeCorridor.roadCoordinates;
  }, [activeCorridor, googleRoadVertices]);

  // Continuous live driver movement timer (glides smoothly along road segments every 850ms)
  useEffect(() => {
    if (activeTab !== 'tracking' || !autoDrive) return;

    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setRouteFraction((prev) => {
        const next = prev + 0.014;
        if (next >= 1) {
          return 0.04;
        }
        return Number(next.toFixed(4));
      });
    }, 850);

    return () => window.clearInterval(timer);
  }, [activeTab, autoDrive]);

  // Interpolate exact position, bearing, speed, ETA, and 9-stage status along `activeRoadPath`
  const liveTelemetry = useMemo(() => {
    const pts = activeRoadPath;
    const clampedFrac = Math.max(0, Math.min(1, routeFraction));

    // Compute cumulative distances along the road polyline so speed along road is uniform
    const cumulativeMeters: number[] = [0];
    for (let i = 1; i < pts.length; i++) {
      cumulativeMeters.push(
        cumulativeMeters[i - 1] + haversineMeters(pts[i - 1], pts[i])
      );
    }
    const totalPathMeters = Math.max(1, cumulativeMeters[cumulativeMeters.length - 1]);
    const targetMeters = clampedFrac * totalPathMeters;

    let segIdx = 0;
    for (let i = 0; i < cumulativeMeters.length - 1; i++) {
      if (targetMeters >= cumulativeMeters[i] && targetMeters <= cumulativeMeters[i + 1]) {
        segIdx = i;
        break;
      }
    }

    const segStartMeters = cumulativeMeters[segIdx];
    const segEndMeters = cumulativeMeters[segIdx + 1] ?? totalPathMeters;
    const segLen = Math.max(0.1, segEndMeters - segStartMeters);
    const localT = Math.max(0, Math.min(1, (targetMeters - segStartMeters) / segLen));

    const startPt = pts[segIdx];
    const endPt = pts[Math.min(pts.length - 1, segIdx + 1)];

    const lat = startPt.lat + (endPt.lat - startPt.lat) * localT;
    const lng = startPt.lng + (endPt.lng - startPt.lng) * localT;
    const headingDeg = computeBearingDegrees(startPt, endPt);

    const remainingFraction = Math.max(0, 1 - clampedFrac);
    const distKm = Number((activeCorridor.totalDistanceKm * remainingFraction).toFixed(1));
    const etaMin = Math.max(0, Math.round(activeCorridor.baseDurationMin * remainingFraction));
    const isFinished = clampedFrac >= 0.985;
    const speedKmh = isFinished
      ? 0
      : Math.round(activeCorridor.avgSpeedKmh + Math.sin(clampedFrac * Math.PI * 4) * 5);

    const status: DeliveryTrackingStatus = isFinished
      ? 'DELIVERED'
      : clampedFrac >= 0.82
      ? 'NEAR_DROP'
      : clampedFrac >= 0.22
      ? 'IN_TRANSIT'
      : clampedFrac >= 0.08
      ? 'PICKED_UP'
      : 'ASSIGNED';

    const activeNineStep = isFinished
      ? 9
      : clampedFrac >= 0.82
      ? 8
      : clampedFrac >= 0.22
      ? 7
      : clampedFrac >= 0.08
      ? 6
      : 5;

    const completionPct = Math.min(100, Math.max(3, Math.round(clampedFrac * 100)));

    const trailPoints = pts.slice(0, segIdx + 1).map((pt, idx) => ({
      id: `corridor-pt-${idx}`,
      trackingId: activeCorridor.id,
      lat: pt.lat,
      lng: pt.lng,
      recordedAt: new Date().toISOString(),
    }));

    trailPoints.push({
      id: 'corridor-pt-live',
      trackingId: activeCorridor.id,
      lat,
      lng,
      recordedAt: new Date().toISOString(),
    });

    return {
      lat,
      lng,
      distKm,
      etaMin,
      speedKmh,
      status,
      activeNineStep,
      headingDeg,
      completionPct,
      trailPoints,
    };
  }, [activeCorridor, activeRoadPath, routeFraction]);

  const currentStageOrder = TRACKING_STEPS.findIndex((s) => s.key === liveTelemetry.status);
  const activeStepMeta = TRACKING_STEPS[Math.max(0, currentStageOrder)] ?? TRACKING_STEPS[0];
  const activeNineStageMeta =
    NINE_LIVE_STAGES.find((s) => s.step === liveTelemetry.activeNineStep) ?? NINE_LIVE_STAGES[6];

  const loadMarkets = useCallback(() => {
    setIsLoading(true);
    setError(null);
    marketsApi
      .list({ limit: 200 })
      .then(({ data }) => setMarkets(Array.isArray(data?.data) ? data.data : []))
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

      const safeMarketsList = Array.isArray(markets) ? markets : [];
      safeMarketsList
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

  const safeMarkets = Array.isArray(markets) ? markets : [];
  const marketsWithCoords = safeMarkets.filter((m) => m.latitude && m.longitude);

  const switchTab = (next: 'markets' | 'tracking') => {
    if (next === 'tracking') {
      setSearchParams({ tab: 'tracking' });
    } else {
      setSearchParams({});
    }
  };

  const handleManualStep = () => {
    setRouteFraction((prev) => {
      const next = prev + 0.18;
      return next > 1 ? 0 : Number(next.toFixed(2));
    });
  };

  return (
    <div className="page-container">
      {/* Page Header & Mode Switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="section-heading">
              {activeTab === 'tracking' ? 'Live Delivery & Rider Tracking' : 'Market Map'}
            </h1>
            {activeTab === 'tracking' && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-green-50 border border-green-200 text-[11px] font-semibold text-[#15803D]">
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#15803D] opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-[#15803D]" />
                </span>
                Live Road GPS Active
              </span>
            )}
          </div>
          <p className="text-xs sm:text-sm text-gray-500 mt-0.5">
            {activeTab === 'tracking'
              ? 'Real-time road-following driver location, live ETA countdown, and doorstep handoff tracking.'
              : 'APMC markets across India and live farm-to-consumer delivery routes.'}
          </p>
        </div>

        {/* Mode switcher between APMC Market Map and Live Google Maps Rider Tracking */}
        <div
          role="tablist"
          aria-label="Map view mode"
          className="inline-flex rounded-xl border border-gray-200 bg-[#F8F9F7] p-1 gap-1 self-start sm:self-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'markets'}
            onClick={() => switchTab('markets')}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'markets'
                ? 'bg-[#15803D] text-white shadow-xs'
                : 'text-gray-700 hover:text-gray-900'
            }`}
          >
            <MapPin className="w-3.5 h-3.5 shrink-0" />
            APMC Market Map
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tracking'}
            onClick={() => switchTab('tracking')}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'tracking'
                ? 'bg-[#15803D] text-white shadow-xs'
                : 'text-gray-700 hover:text-gray-900'
            }`}
          >
            <Navigation className="w-3.5 h-3.5 shrink-0" />
            Live Order Tracking
          </button>
        </div>
      </div>

      {activeTab === 'tracking' ? (
        <div className="space-y-4">
          {/* Top Ride-Booking Live Status Banner */}
          <div className="card p-4 sm:p-5 bg-white border border-gray-200">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-gray-100">
              <div className="flex items-start sm:items-center gap-3.5">
                <div className="w-12 h-12 rounded-2xl bg-[#15803D] text-white flex items-center justify-center shrink-0 shadow-sm">
                  <Truck className="w-6 h-6" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-semibold uppercase tracking-wider text-[#15803D]">
                      Stage {activeNineStageMeta.step}/9 · {activeNineStageMeta.label}
                    </span>
                    <span className="text-xs text-gray-400">•</span>
                    <span className="text-xs font-medium text-gray-600">
                      {activeStepMeta.subtitle}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-2.5 flex-wrap mt-0.5">
                    <h2 className="text-xl sm:text-2xl font-bold text-gray-900 tabular-nums">
                      {liveTelemetry.status === 'DELIVERED'
                        ? 'Arrived at Doorstep'
                        : `Arriving in ${liveTelemetry.etaMin} mins`}
                    </h2>
                    <span className="text-xs sm:text-sm font-medium text-gray-500 tabular-nums">
                      ({liveTelemetry.distKm.toFixed(1)} km away · {liveTelemetry.speedKmh} km/h)
                    </span>
                  </div>
                </div>
              </div>

              {/* Route Selector Pills */}
              <div className="flex flex-col sm:items-end gap-1.5">
                <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">
                  Select Active Delivery Route
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {LIVE_CORRIDOR_PRESETS.map((corridor) => (
                    <button
                      key={corridor.id}
                      type="button"
                      onClick={() => {
                        setSelectedCorridorId(corridor.id);
                        setRouteFraction(0.24);
                        setFitTrigger((n) => n + 1);
                      }}
                      className={`text-xs font-medium px-2.5 py-1.5 rounded-lg border transition-colors whitespace-nowrap ${
                        activeCorridor.id === corridor.id
                          ? 'bg-[#15803D] text-white border-[#15803D]'
                          : 'bg-[#F8F9F7] text-gray-700 border-gray-200 hover:border-gray-300'
                      }`}
                    >
                      {corridor.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Smooth Continuous Progress Bar + 5-Stage Milestones + Expandable 9-Stage Drawer */}
            <div className="pt-4">
              <div className="flex items-center justify-between text-xs text-gray-600 mb-1.5">
                <span className="font-medium truncate max-w-[40%]">
                  {activeCorridor.pickup.label.split(',')[0]}
                </span>
                <div className="flex items-center gap-3">
                  <span className="font-semibold text-[#15803D] tabular-nums">
                    {liveTelemetry.completionPct}% route completed
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowNineStageDrawer((prev) => !prev)}
                    className="text-[11px] font-semibold text-[#15803D] hover:underline inline-flex items-center gap-1"
                  >
                    {showNineStageDrawer ? 'Hide 9 stages' : 'All 9 stages'}
                    {showNineStageDrawer ? (
                      <ChevronUp className="w-3 h-3" />
                    ) : (
                      <ChevronDown className="w-3 h-3" />
                    )}
                  </button>
                </div>
                <span className="font-medium truncate max-w-[40%] text-right">
                  {activeCorridor.dropoff.label.split(',')[0]}
                </span>
              </div>
              <div className="w-full h-2 rounded-full bg-gray-100 overflow-hidden mb-3">
                <div
                  className="h-full bg-[#15803D] rounded-full transition-all duration-700 ease-out"
                  style={{ width: `${liveTelemetry.completionPct}%` }}
                />
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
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
                        <span className="text-[11px] font-semibold text-gray-800 truncate">
                          {step.label}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {showNineStageDrawer && (
                <ol
                  className="mt-3 pt-3 border-t border-gray-100 grid grid-cols-1 sm:grid-cols-3 gap-1.5"
                  aria-label="9-stage live delivery status timeline"
                >
                  {NINE_LIVE_STAGES.map((item) => {
                    const completed = item.step <= liveTelemetry.activeNineStep;
                    const current = item.step === liveTelemetry.activeNineStep;
                    return (
                      <li
                        key={item.stage}
                        className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] ${
                          current
                            ? 'border-[#15803D] bg-green-50/70 font-semibold text-gray-900'
                            : completed
                            ? 'border-gray-200 bg-[#F8F9F7] text-gray-800'
                            : 'border-gray-100 bg-white text-gray-400'
                        }`}
                      >
                        <span
                          className={`w-4 h-4 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 ${
                            completed ? 'bg-[#15803D] text-white' : 'bg-gray-100 text-gray-500'
                          }`}
                        >
                          {item.step}
                        </span>
                        <span className="truncate">{item.label}</span>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </div>

          {/* Ride-Booking Split View: Interactive Live Map (8 cols) + Consumer Delivery Sheet (4 cols) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Left 8 Columns: Interactive Map & Camera Toolbar */}
            <div className="lg:col-span-8 card overflow-hidden border border-gray-200 bg-white">
              <div className="px-3.5 py-2.5 border-b border-gray-100 bg-[#F8F9F7] flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => setAutoDrive((prev) => !prev)}
                    className={`inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors whitespace-nowrap ${
                      autoDrive
                        ? 'bg-green-50 text-[#15803D] border-green-300'
                        : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    {autoDrive ? (
                      <>
                        <Pause className="w-3.5 h-3.5" />
                        Live Auto-Move: ON
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        Live Auto-Move: PAUSED
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={handleManualStep}
                    className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-[#15803D] text-white hover:bg-[#166534] transition-colors whitespace-nowrap"
                  >
                    <Play className="w-3.5 h-3.5" />
                    Simulate movement step
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setRouteFraction(0);
                      setFitTrigger((n) => n + 1);
                    }}
                    className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Reset
                  </button>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => setFollowRider((prev) => !prev)}
                    className={`inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border transition-colors whitespace-nowrap ${
                      followRider
                        ? 'bg-[#15803D] text-white border-[#15803D]'
                        : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    <Compass className="w-3.5 h-3.5" />
                    {followRider ? 'Following driver' : 'Follow driver'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRecenterTrigger((n) => n + 1)}
                    className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap"
                  >
                    <LocateFixed className="w-3.5 h-3.5 text-[#15803D]" />
                    Recenter
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoomInTrigger((n) => n + 1)}
                    className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap"
                  >
                    <ZoomIn className="w-3.5 h-3.5 text-[#15803D]" />
                    Zoom in
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoomOutTrigger((n) => n + 1)}
                    className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap"
                  >
                    <ZoomOut className="w-3.5 h-3.5 text-[#15803D]" />
                    Zoom out
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFollowRider(false);
                      setFitTrigger((n) => n + 1);
                    }}
                    className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap"
                  >
                    <Maximize2 className="w-3.5 h-3.5 text-[#15803D]" />
                    Fit to view
                  </button>
                </div>
              </div>

              <GoogleMapsTracking
                tracking={{
                  id: activeCorridor.id,
                  orderId: activeCorridor.id,
                  batchId: activeCorridor.fulfilment === 'BATCH' ? `batch-${activeCorridor.id}` : null,
                  status: liveTelemetry.status,
                  driverName: activeCorridor.driverName,
                  driverPhone: activeCorridor.driverPhone,
                  vehicleNumber: activeCorridor.vehicleNumber,
                  pickupLat: activeCorridor.pickup.lat,
                  pickupLng: activeCorridor.pickup.lng,
                  pickupLabel: activeCorridor.pickup.label,
                  dropoffLat: activeCorridor.dropoff.lat,
                  dropoffLng: activeCorridor.dropoff.lng,
                  dropoffLabel: activeCorridor.dropoff.label,
                  currentLat: liveTelemetry.lat,
                  currentLng: liveTelemetry.lng,
                  headingDeg: liveTelemetry.headingDeg,
                  speedKmh: liveTelemetry.speedKmh,
                  distanceRemainingKm: liveTelemetry.distKm,
                  etaMinutes: liveTelemetry.etaMin,
                  lastPingAt: new Date().toISOString(),
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  points: liveTelemetry.trailPoints,
                  plannedWaypoints: activeRoadPath,
                }}
                followRider={followRider}
                fitToViewTrigger={fitTrigger}
                recenterTrigger={recenterTrigger}
                zoomInTrigger={zoomInTrigger}
                zoomOutTrigger={zoomOutTrigger}
                onRouteComputed={(summary) => {
                  if (summary.roadPath && summary.roadPath.length >= 4) {
                    setGoogleRoadVertices((prev) =>
                      prev[activeCorridor.id]
                        ? prev
                        : { ...prev, [activeCorridor.id]: summary.roadPath! }
                    );
                  }
                }}
              />

              {/* Bottom Map Status Bar */}
              <div className="px-4 py-2.5 bg-[#F8F9F7] border-t border-gray-100 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-600">
                <div className="flex flex-wrap items-center gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#15803D] inline-block" />
                    Pickup: <strong className="text-gray-800">{activeCorridor.pickup.label.split(',')[0]}</strong>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-sm bg-[#171717] inline-block" />
                    Drop-off: <strong className="text-gray-800">{activeCorridor.dropoff.label.split(',')[0]}</strong>
                  </span>
                </div>
                <span className="text-[11px] font-medium text-[#15803D] tabular-nums inline-flex items-center gap-1.5">
                  <Radio className="w-3 h-3 animate-pulse" />
                  Driver GPS: {liveTelemetry.lat.toFixed(4)}, {liveTelemetry.lng.toFixed(4)} · {liveTelemetry.speedKmh} km/h
                </span>
              </div>
            </div>

            {/* Right 4 Columns: Consumer Ride-Booking Card Sheet (Collapsible on Mobile) */}
            <div className="lg:col-span-4 space-y-3.5">
              <div className="flex items-center justify-between lg:hidden px-1">
                <span className="text-xs font-semibold text-gray-700">
                  Delivery Partner & Order Details
                </span>
                <button
                  type="button"
                  onClick={() => setDetailsCollapsedMobile((prev) => !prev)}
                  className="text-xs font-semibold text-[#15803D] inline-flex items-center gap-1"
                >
                  {detailsCollapsedMobile ? 'Show details' : 'Minimize details'}
                  {detailsCollapsedMobile ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronUp className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>

              {/* 1. Assigned Driver & Vehicle Card (Uber / Ola / Rapido style) */}
              <div className="card p-4 border border-gray-200 bg-white">
                <div className="flex items-center justify-between gap-2 mb-3">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                    Your Delivery Partner
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-green-50 text-[#15803D] text-[11px] font-semibold">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    Verified Partner
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-12 h-12 rounded-2xl bg-[#15803D]/10 border border-[#15803D]/20 flex items-center justify-center text-base font-bold text-[#15803D] shrink-0">
                      {activeCorridor.driverName
                        .split(' ')
                        .map((n) => n[0])
                        .join('')
                        .slice(0, 2)}
                    </div>
                    <div className="min-w-0">
                      <p className="text-base font-bold text-gray-900 truncate">
                        {activeCorridor.driverName}
                      </p>
                      <div className="flex items-center gap-2 mt-0.5">
                        <span className="inline-flex items-center gap-0.5 text-xs font-semibold text-amber-600 tabular-nums">
                          <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                          {activeCorridor.driverRating}
                        </span>
                        <span className="text-xs text-gray-400">•</span>
                        <span className="text-xs text-gray-600">
                          {activeCorridor.fulfilment === 'SINGLE' ? 'Direct Farm Tempo' : 'Cold-Chain Truck'}
                        </span>
                      </div>
                    </div>
                  </div>

                  <a
                    href={`tel:${activeCorridor.driverPhone}`}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#15803D] hover:bg-[#166534] text-white text-xs font-semibold transition-colors shrink-0 shadow-xs"
                  >
                    <Phone className="w-3.5 h-3.5" />
                    Call
                  </a>
                </div>

                <div className="mt-3.5 pt-3 border-t border-gray-100 flex items-center justify-between gap-2 text-xs">
                  <div>
                    <span className="text-gray-500 block text-[11px]">Vehicle Plate</span>
                    <span className="inline-block mt-0.5 px-2.5 py-0.5 rounded bg-[#F8F9F7] border border-gray-300 font-bold text-gray-900 tabular-nums tracking-tight">
                      {activeCorridor.vehicleNumber}
                    </span>
                  </div>
                  <div className="text-right">
                    <span className="text-gray-500 block text-[11px]">Direct Phone</span>
                    <span className="font-semibold text-gray-900 tabular-nums mt-0.5 block">
                      {activeCorridor.driverPhone}
                    </span>
                  </div>
                </div>
              </div>

              {!detailsCollapsedMobile && (
                <>
                  {/* 2. Consumer Doorstep Handoff OTP PIN Card */}
                  <div className="card p-4 border border-green-200 bg-green-50/50">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5">
                        <div className="w-9 h-9 rounded-xl bg-[#15803D] text-white flex items-center justify-center shrink-0">
                          <KeyRound className="w-4 h-4" />
                        </div>
                        <div>
                          <p className="text-xs font-bold text-gray-900">Doorstep Delivery OTP PIN</p>
                          <p className="text-[11px] text-gray-600">
                            Share with driver at doorstep handoff
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        {activeCorridor.handoffPin.split('').map((digit, i) => (
                          <span
                            key={i}
                            className="w-7 h-8 rounded-lg bg-white border border-green-300 flex items-center justify-center text-sm font-bold text-[#15803D] tabular-nums shadow-2xs"
                          >
                            {digit}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* 3. Live Trip Route & Consignment Timeline Card */}
                  <div className="card p-4 border border-gray-200 bg-white space-y-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                        Trip & Order Details
                      </span>
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#15803D] tabular-nums">
                        <Clock className="w-3.5 h-3.5" />
                        {liveTelemetry.status === 'DELIVERED' ? 'Arrived' : `${liveTelemetry.etaMin} mins ETA`}
                      </span>
                    </div>

                    {/* Vertical Route Stops Timeline */}
                    <div className="relative pl-5 space-y-3 before:content-[''] before:absolute before:left-[7px] before:top-2 before:bottom-2 before:w-0.5 before:bg-gray-200">
                      <div className="relative">
                        <span className="absolute -left-5 top-1 w-3.5 h-3.5 rounded-full bg-[#15803D] border-2 border-white shadow-xs" />
                        <p className="text-[11px] font-medium text-gray-500 uppercase">Farm Pickup</p>
                        <p className="text-xs font-semibold text-gray-900 mt-0.5">
                          {activeCorridor.pickup.label}
                        </p>
                      </div>

                      <div className="relative">
                        <span className="absolute -left-5 top-1 w-3.5 h-3.5 rounded-full bg-amber-500 border-2 border-white shadow-xs animate-pulse" />
                        <p className="text-[11px] font-semibold text-[#15803D] uppercase">
                          Live Driver Position ({liveTelemetry.completionPct}%)
                        </p>
                        <p className="text-xs text-gray-700 tabular-nums mt-0.5">
                          {liveTelemetry.distKm.toFixed(1)} km to drop-off · Moving at {liveTelemetry.speedKmh} km/h
                        </p>
                      </div>

                      <div className="relative">
                        <span className="absolute -left-5 top-1 w-3.5 h-3.5 rounded-sm bg-[#171717] border-2 border-white shadow-xs" />
                        <p className="text-[11px] font-medium text-gray-500 uppercase">Your Delivery Address</p>
                        <p className="text-xs font-semibold text-gray-900 mt-0.5">
                          {activeCorridor.dropoff.label}
                        </p>
                      </div>
                    </div>

                    {/* Consignment Summary */}
                    <div className="pt-3 border-t border-gray-100 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Package className="w-4 h-4 text-[#15803D] shrink-0" />
                        <div className="min-w-0">
                          <p className="text-[11px] text-gray-500">Fresh Farm Consignment</p>
                          <p className="text-xs font-semibold text-gray-900 truncate">
                            {activeCorridor.commodity}
                          </p>
                        </div>
                      </div>
                      <Link
                        to="/marketplace"
                        className="text-xs font-semibold text-[#15803D] hover:underline shrink-0"
                      >
                        Order More →
                      </Link>
                    </div>
                  </div>
                </>
              )}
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
              {marketsWithCoords.length} of {safeMarkets.length} markets mapped
            </span>
          </div>

          <div
            ref={mapRef}
            aria-label="Interactive market map"
            className="w-full h-[52dvh] min-h-[260px] max-h-[420px] md:h-[560px] md:max-h-none rounded-xl border border-gray-200"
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
                  {safeMarkets.slice(0, 20).map((m) => (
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
