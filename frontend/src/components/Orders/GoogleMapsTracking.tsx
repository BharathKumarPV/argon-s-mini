import { useState, useEffect, useRef } from 'react';
import {
  APIProvider,
  Map as GoogleMap,
  AdvancedMarker,
  InfoWindow,
  useAdvancedMarkerRef,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import { Navigation, Plus, Minus, Maximize2, LocateFixed } from 'lucide-react';
import 'leaflet/dist/leaflet.css';
import type { DeliveryTracking } from '../../types';
import {
  haversineMeters,
  computeBearingDegrees,
  splitRoadPathAtDriver,
} from '../../lib/trackingGeo';

const DEFAULT_GOOGLE_MAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim() || '';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 60fps requestAnimationFrame coordinate & bearing interpolation hook
 * so the delivery partner vehicle glides smoothly along the road instead of jumping.
 */
function useSmoothMarkerPosition(
  targetLat: number,
  targetLng: number,
  targetHeadingDeg?: number | null
) {
  const [smoothPos, setSmoothPos] = useState(() => ({
    lat: targetLat,
    lng: targetLng,
    headingDeg:
      typeof targetHeadingDeg === 'number' && Number.isFinite(targetHeadingDeg)
        ? targetHeadingDeg
        : 0,
  }));

  const currentRef = useRef(smoothPos);
  useEffect(() => {
    currentRef.current = smoothPos;
  });

  useEffect(() => {
    const resolvedTargetHeading =
      typeof targetHeadingDeg === 'number' && Number.isFinite(targetHeadingDeg)
        ? targetHeadingDeg
        : haversineMeters(currentRef.current, { lat: targetLat, lng: targetLng }) > 2
        ? computeBearingDegrees(currentRef.current, { lat: targetLat, lng: targetLng })
        : currentRef.current.headingDeg;

    if (
      import.meta.env.MODE === 'test' ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      setSmoothPos({
        lat: targetLat,
        lng: targetLng,
        headingDeg: resolvedTargetHeading,
      });
      return;
    }

    const startLat = currentRef.current.lat;
    const startLng = currentRef.current.lng;
    const startHeading = currentRef.current.headingDeg;

    const distMeters = haversineMeters(
      { lat: startLat, lng: startLng },
      { lat: targetLat, lng: targetLng }
    );

    // If movement is negligible (< 0.5m) or teleporting across cities (> 150km), snap directly
    if (distMeters < 0.5 || distMeters > 150000) {
      setSmoothPos({
        lat: targetLat,
        lng: targetLng,
        headingDeg: resolvedTargetHeading,
      });
      return;
    }

    const deltaHeading = ((resolvedTargetHeading - startHeading + 540) % 360) - 180;
    const durationMs = 700;
    const startTime = performance.now();
    let frameId = 0;

    const animate = (now: number) => {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / durationMs);
      // Ease-out cubic for natural vehicle deceleration/gliding
      const eased = 1 - Math.pow(1 - t, 3);

      setSmoothPos({
        lat: startLat + (targetLat - startLat) * eased,
        lng: startLng + (targetLng - startLng) * eased,
        headingDeg: (startHeading + deltaHeading * eased + 360) % 360,
      });

      if (t < 1) {
        frameId = window.requestAnimationFrame(animate);
      }
    };

    frameId = window.requestAnimationFrame(animate);
    return () => {
      if (frameId) window.cancelAnimationFrame(frameId);
    };
  }, [targetLat, targetLng, targetHeadingDeg]);

  return smoothPos;
}

interface GmpPolylineInstance {
  setMap: (map: unknown | null) => void;
  getMap: () => unknown | null;
  setOptions: (opts: { strokeColor?: string; strokeOpacity?: number; strokeWeight?: number }) => void;
  setPath: (path: Array<{ lat: number; lng: number }>) => void;
  getPath?: () => {
    getLength: () => number;
    getAt: (i: number) => { lat: () => number; lng: () => number } | { lat: number; lng: number };
  };
}

interface GmpRouteResult {
  distanceMeters?: number;
  durationMillis?: number;
  viewport?: unknown;
  path?: Array<{ lat: number; lng: number } | { lat: () => number; lng: () => number }>;
  createPolylines: () => GmpPolylineInstance[];
}

interface GmpRoutesLibrary {
  Route: {
    computeRoutes: (req: {
      origin: { lat: number; lng: number };
      destination: { lat: number; lng: number };
      travelMode: string;
      fields: string[];
    }) => Promise<{ routes?: GmpRouteResult[] }>;
  };
}

interface GmpMapsNamespace {
  Polyline?: new (opts: {
    path: Array<{ lat: number; lng: number }>;
    strokeColor: string;
    strokeOpacity: number;
    strokeWeight: number;
    map: unknown;
  }) => GmpPolylineInstance;
  LatLngBounds?: new () => {
    extend: (pt: { lat: number; lng: number }) => void;
  };
}

type ComputeRoutesPromise = Promise<{ routes?: GmpRouteResult[] }>;

function extractLatLngArrayFromRoute(
  route: GmpRouteResult,
  polylines: GmpPolylineInstance[]
): Array<{ lat: number; lng: number }> {
  const extracted: Array<{ lat: number; lng: number }> = [];
  if (Array.isArray(route.path) && route.path.length > 1) {
    for (const pt of route.path) {
      const lat = typeof pt.lat === 'function' ? pt.lat() : pt.lat;
      const lng = typeof pt.lng === 'function' ? pt.lng() : pt.lng;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        extracted.push({ lat, lng });
      }
    }
    if (extracted.length > 1) return extracted;
  }

  for (const poly of polylines) {
    const p = poly.getPath?.();
    if (p && typeof p.getLength === 'function') {
      const len = p.getLength();
      for (let i = 0; i < len; i++) {
        const pt = p.getAt(i);
        const lat = typeof pt.lat === 'function' ? pt.lat() : pt.lat;
        const lng = typeof pt.lng === 'function' ? pt.lng() : pt.lng;
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          extracted.push({ lat, lng });
        }
      }
    }
  }
  return extracted;
}

interface GoogleRouteAndCameraControllerProps {
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
  currentLat: number;
  currentLng: number;
  plannedWaypoints?: Array<{ lat: number; lng: number }>;
  pointsKey: string;
  pointsList: Array<{ lat: number; lng: number }>;
  fitTrigger: number;
  recenterDriverTrigger: number;
  zoomAction: { seq: number; delta: number };
  followRider: boolean;
  onRouteComputed?: (summary: {
    distanceKm: number;
    durationMin: number;
    roadPath?: Array<{ lat: number; lng: number }>;
    recalculated?: boolean;
  }) => void;
}

function GoogleRouteAndCameraController({
  pickupLat,
  pickupLng,
  dropoffLat,
  dropoffLng,
  currentLat,
  currentLng,
  plannedWaypoints,
  pointsKey,
  pointsList,
  fitTrigger,
  recenterDriverTrigger,
  zoomAction,
  followRider,
  onRouteComputed,
}: GoogleRouteAndCameraControllerProps) {
  const map = useMap();
  const routesLib = useMapsLibrary('routes') as unknown as GmpRoutesLibrary | null;

  const polylinesRef = useRef<GmpPolylineInstance[]>([]);
  const plannedPolylineRef = useRef<GmpPolylineInstance | null>(null);
  const traveledPolylineRef = useRef<GmpPolylineInstance | null>(null);
  const computedRoadPathRef = useRef<Array<{ lat: number; lng: number }>>([]);
  const lastFetchedKeyRef = useRef<string | null>(null);
  const lastRerouteAtRef = useRef<number>(0);
  const lastFittedEndpointsRef = useRef<string | null>(null);
  const inFlightRef = useRef<{ key: string; promise: ComputeRoutesPromise } | null>(null);
  const onRouteComputedRef = useRef(onRouteComputed);
  const pointsListRef = useRef(pointsList);
  const plannedWaypointsRef = useRef(plannedWaypoints);
  const currentPosRef = useRef({ lat: currentLat, lng: currentLng });

  useEffect(() => {
    onRouteComputedRef.current = onRouteComputed;
    pointsListRef.current = pointsList;
    plannedWaypointsRef.current = plannedWaypoints;
    currentPosRef.current = { lat: currentLat, lng: currentLng };
  });

  // Draw both the Remaining Road Route Ahead (#0F172A) and Traveled Road Trail (#15803D) split at the driver's smooth position
  useEffect(() => {
    const gMaps = (window as unknown as { google?: { maps?: GmpMapsNamespace } }).google?.maps;
    if (!map || !gMaps?.Polyline) return;

    const fullRoadPath: Array<{ lat: number; lng: number }> =
      computedRoadPathRef.current.length >= 2
        ? computedRoadPathRef.current
        : plannedWaypointsRef.current && plannedWaypointsRef.current.length >= 2
        ? plannedWaypointsRef.current
        : pointsListRef.current.length > 2
        ? [...pointsListRef.current, { lat: dropoffLat, lng: dropoffLng }]
        : [
            { lat: pickupLat, lng: pickupLng },
            { lat: currentLat, lng: currentLng },
            { lat: dropoffLat, lng: dropoffLng },
          ];

    const { traveled, remaining, minDistMeters } = splitRoadPathAtDriver(fullRoadPath, {
      lat: currentLat,
      lng: currentLng,
    });

    // Route deviation detection (> 200m off the active road polyline triggers route recalculation from driver -> dropoff)
    const now = Date.now();
    if (
      routesLib &&
      fullRoadPath.length >= 3 &&
      minDistMeters > 200 &&
      now - lastRerouteAtRef.current > 15000
    ) {
      lastRerouteAtRef.current = now;
      routesLib.Route.computeRoutes({
        origin: { lat: currentLat, lng: currentLng },
        destination: { lat: dropoffLat, lng: dropoffLng },
        travelMode: 'DRIVING',
        fields: ['path', 'distanceMeters', 'durationMillis', 'viewport'],
      })
        .then(({ routes }) => {
          if (!routes || routes.length === 0) return;
          const rerouted = routes[0];
          const tempPolys = rerouted.createPolylines();
          const newVerts = extractLatLngArrayFromRoute(rerouted, tempPolys);
          if (newVerts.length >= 2) {
            computedRoadPathRef.current = [...traveled, ...newVerts];
          }
          if (rerouted.distanceMeters != null && rerouted.durationMillis != null) {
            onRouteComputedRef.current?.({
              distanceKm: Number((rerouted.distanceMeters / 1000).toFixed(1)),
              durationMin: Math.max(1, Math.round(rerouted.durationMillis / 60000)),
              roadPath: computedRoadPathRef.current,
              recalculated: true,
            });
          }
        })
        .catch(() => {
          // Keep current road path if quota/network unavailable
        });
    }

    // Remaining road route ahead (from driver -> dropoff)
    if (!plannedPolylineRef.current) {
      plannedPolylineRef.current = new gMaps.Polyline({
        path: remaining,
        strokeColor: '#0F172A',
        strokeOpacity: polylinesRef.current.length > 0 && computedRoadPathRef.current.length === 0 ? 0 : 0.72,
        strokeWeight: 5,
        map,
      });
    } else {
      plannedPolylineRef.current.setPath(remaining);
      plannedPolylineRef.current.setOptions({
        strokeColor: '#0F172A',
        strokeOpacity: polylinesRef.current.length > 0 && computedRoadPathRef.current.length === 0 ? 0 : 0.72,
      });
      if (plannedPolylineRef.current.getMap() !== map) {
        plannedPolylineRef.current.setMap(map);
      }
    }

    // Traveled emerald road trail (from pickup -> driver)
    const traveledCoords =
      traveled.length >= 2
        ? traveled
        : [
            { lat: pickupLat, lng: pickupLng },
            { lat: currentLat, lng: currentLng },
          ];

    if (!traveledPolylineRef.current) {
      traveledPolylineRef.current = new gMaps.Polyline({
        path: traveledCoords,
        strokeColor: '#15803D',
        strokeOpacity: 0.95,
        strokeWeight: 5,
        map,
      });
    } else {
      traveledPolylineRef.current.setPath(traveledCoords);
      if (traveledPolylineRef.current.getMap() !== map) {
        traveledPolylineRef.current.setMap(map);
      }
    }
  }, [
    map,
    routesLib,
    pickupLat,
    pickupLng,
    currentLat,
    currentLng,
    dropoffLat,
    dropoffLng,
    pointsKey,
  ]);

  // Compute road route between farmer's origin and buyer's destination using modern Routes API (Route.computeRoutes)
  useEffect(() => {
    if (!routesLib || !map) {
      polylinesRef.current.forEach((p) => p.setMap(null));
      return;
    }

    const requestKey = `${pickupLat.toFixed(5)},${pickupLng.toFixed(5)}->${dropoffLat.toFixed(5)},${dropoffLng.toFixed(5)}:DRIVING`;
    if (lastFetchedKeyRef.current === requestKey) {
      polylinesRef.current.forEach((p) => {
        if (p.getMap() !== map) p.setMap(map);
      });
      return;
    }

    let cancelled = false;
    const reusesInFlight = inFlightRef.current?.key === requestKey;
    let activePromise: ComputeRoutesPromise;

    if (reusesInFlight && inFlightRef.current) {
      activePromise = inFlightRef.current.promise;
    } else {
      polylinesRef.current.forEach((p) => p.setMap(null));
      polylinesRef.current = [];
      computedRoadPathRef.current = [];
      lastFetchedKeyRef.current = null;

      const request = {
        origin: { lat: pickupLat, lng: pickupLng },
        destination: { lat: dropoffLat, lng: dropoffLng },
        travelMode: 'DRIVING',
        fields: ['path', 'distanceMeters', 'durationMillis', 'viewport'],
      };

      activePromise = routesLib.Route.computeRoutes(request);
      inFlightRef.current = { key: requestKey, promise: activePromise };
    }

    activePromise
      .then(({ routes }) => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;
        if (!routes || routes.length === 0) return;

        const primaryRoute = routes[0];
        const newPolylines = primaryRoute.createPolylines();
        const extractedPath = extractLatLngArrayFromRoute(primaryRoute, newPolylines);
        if (extractedPath.length >= 2) {
          computedRoadPathRef.current = extractedPath;
        }

        newPolylines.forEach((polyline: GmpPolylineInstance) => {
          polyline.setOptions({
            strokeColor: '#171717',
            strokeOpacity: extractedPath.length >= 2 ? 0.18 : 0.45,
            strokeWeight: 5,
          });
          polyline.setMap(map);
        });
        polylinesRef.current = newPolylines;

        if (primaryRoute.viewport) {
          (map as unknown as { fitBounds: (b: unknown) => void }).fitBounds(primaryRoute.viewport);
        }

        if (primaryRoute.distanceMeters != null && primaryRoute.durationMillis != null) {
          onRouteComputedRef.current?.({
            distanceKm: Number((primaryRoute.distanceMeters / 1000).toFixed(1)),
            durationMin: Math.max(1, Math.round(primaryRoute.durationMillis / 60000)),
            roadPath: extractedPath.length >= 2 ? extractedPath : undefined,
          });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;
        const msg = String(err instanceof Error ? err.message : err);
        if (
          msg.includes('429') ||
          msg.includes('RESOURCE_EXHAUSTED') ||
          msg.includes('OVER_QUERY_LIMIT') ||
          msg.includes('QuotaExceededError')
        ) {
          window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [routesLib, map, pickupLat, pickupLng, dropoffLat, dropoffLng]);

  // Follow rider camera panning
  useEffect(() => {
    if (!map || !followRider) return;
    map.panTo({ lat: currentLat, lng: currentLng });
  }, [map, followRider, currentLat, currentLng]);

  // Explicit recenter on driver trigger
  useEffect(() => {
    if (!map || recenterDriverTrigger === 0) return;
    map.panTo({ lat: currentPosRef.current.lat, lng: currentPosRef.current.lng });
  }, [map, recenterDriverTrigger]);

  // Handle explicit zoom in / zoom out button clicks
  useEffect(() => {
    if (!map || zoomAction.seq === 0) return;
    const mapWithZoom = map as unknown as {
      getZoom?: () => number | undefined;
      setZoom?: (z: number) => void;
    };
    const currentZoom = mapWithZoom.getZoom?.() ?? 8;
    const nextZoom = Math.min(18, Math.max(4, currentZoom + zoomAction.delta));
    mapWithZoom.setZoom?.(nextZoom);
  }, [map, zoomAction]);

  // Center and fit the map view on initial mount, when route endpoints change, or when Fit to View is clicked
  useEffect(() => {
    if (!map) return;
    const endpointsKey = `${pickupLat.toFixed(4)},${pickupLng.toFixed(4)}->${dropoffLat.toFixed(4)},${dropoffLng.toFixed(4)}`;
    const endpointsChanged = lastFittedEndpointsRef.current !== endpointsKey;
    if (!endpointsChanged && fitTrigger === 0) return;
    lastFittedEndpointsRef.current = endpointsKey;

    const gMaps = (window as unknown as { google?: { maps?: GmpMapsNamespace } }).google?.maps;
    if (gMaps?.LatLngBounds) {
      const bounds = new gMaps.LatLngBounds();
      bounds.extend({ lat: pickupLat, lng: pickupLng });
      bounds.extend(currentPosRef.current);
      bounds.extend({ lat: dropoffLat, lng: dropoffLng });
      (map as unknown as { fitBounds: (b: unknown, padding?: number) => void }).fitBounds(bounds, 52);
    } else {
      const midLat = (pickupLat + dropoffLat) / 2;
      const midLng = (pickupLng + dropoffLng) / 2;
      map.panTo({ lat: midLat, lng: midLng });
    }
  }, [map, fitTrigger, pickupLat, pickupLng, dropoffLat, dropoffLng]);

  // Cleanup polylines on unmount
  useEffect(() => {
    return () => {
      polylinesRef.current.forEach((p) => p.setMap(null));
      polylinesRef.current = [];
      if (plannedPolylineRef.current) {
        plannedPolylineRef.current.setMap(null);
        plannedPolylineRef.current = null;
      }
      if (traveledPolylineRef.current) {
        traveledPolylineRef.current.setMap(null);
        traveledPolylineRef.current = null;
      }
    };
  }, []);

  return null;
}

function GoogleOrderMarkers({
  tracking,
  smoothLat,
  smoothLng,
  smoothHeadingDeg,
}: {
  tracking: DeliveryTracking;
  smoothLat: number;
  smoothLng: number;
  smoothHeadingDeg: number;
}) {
  const [pickupRef, pickupMarker] = useAdvancedMarkerRef();
  const [dropoffRef, dropoffMarker] = useAdvancedMarkerRef();
  const [riderRef, riderMarker] = useAdvancedMarkerRef();
  const [activeInfo, setActiveInfo] = useState<'PICKUP' | 'DROPOFF' | 'RIDER' | null>(null);

  return (
    <>
      {/* Farmer's Origin AdvancedMarker */}
      <AdvancedMarker
        ref={pickupRef}
        position={{ lat: tracking.pickupLat, lng: tracking.pickupLng }}
        title={`Farmer Origin: ${tracking.pickupLabel || 'Origin'}`}
        onClick={() => setActiveInfo('PICKUP')}
      >
        <div className="flex flex-col items-center cursor-pointer">
          <span className="px-2 py-0.5 rounded bg-white text-[#15803D] border border-[#15803D]/30 shadow-sm text-[10px] font-semibold tracking-wide uppercase mb-1 whitespace-nowrap">
            Pickup
          </span>
          <span className="w-4 h-4 rounded-full bg-[#15803D] border-2 border-white shadow-md block" />
        </div>
      </AdvancedMarker>

      {activeInfo === 'PICKUP' && pickupMarker && (
        <InfoWindow anchor={pickupMarker} onCloseClick={() => setActiveInfo(null)} maxWidth={220}>
          <div className="text-xs text-[#171717] p-0.5">
            <p className="font-semibold text-[#15803D]">Farm Pickup</p>
            <p className="mt-0.5">{tracking.pickupLabel || 'Farm Origin'}</p>
          </div>
        </InfoWindow>
      )}

      {/* Buyer's Destination AdvancedMarker */}
      <AdvancedMarker
        ref={dropoffRef}
        position={{ lat: tracking.dropoffLat, lng: tracking.dropoffLng }}
        title={`Buyer Destination: ${tracking.dropoffLabel || 'Destination'}`}
        onClick={() => setActiveInfo('DROPOFF')}
      >
        <div className="flex flex-col items-center cursor-pointer">
          <span className="px-2 py-0.5 rounded bg-[#171717] text-white shadow-sm text-[10px] font-semibold tracking-wide uppercase mb-1 whitespace-nowrap">
            Drop-off
          </span>
          <span className="w-4 h-4 rounded-sm bg-[#171717] border-2 border-white shadow-md block" />
        </div>
      </AdvancedMarker>

      {activeInfo === 'DROPOFF' && dropoffMarker && (
        <InfoWindow anchor={dropoffMarker} onCloseClick={() => setActiveInfo(null)} maxWidth={220}>
          <div className="text-xs text-[#171717] p-0.5">
            <p className="font-semibold">Buyer Drop-off</p>
            <p className="mt-0.5">{tracking.dropoffLabel || 'Buyer Destination'}</p>
          </div>
        </InfoWindow>
      )}

      {/* Real-Time Smoothly Interpolated Rider / Vehicle AdvancedMarker */}
      <AdvancedMarker
        ref={riderRef}
        position={{ lat: smoothLat, lng: smoothLng }}
        zIndex={100}
        title={`Delivery Partner: ${tracking.driverName || 'Assigned Partner'}`}
        onClick={() => setActiveInfo('RIDER')}
      >
        <div className="flex flex-col items-center cursor-pointer" data-testid="gmp-live-rider-marker">
          <div className="px-2.5 py-0.5 rounded-md bg-[#171717] text-white shadow-md text-[11px] font-semibold tabular-nums mb-1 whitespace-nowrap flex items-center gap-1.5 border border-white/25">
            <span className="relative flex h-2 w-2">
              {tracking.status !== 'DELIVERED' && (
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#22C55E] opacity-75" />
              )}
              <span className="relative inline-flex rounded-full h-2 w-2 bg-[#22C55E]" />
            </span>
            <span>
              {tracking.status === 'DELIVERED'
                ? 'Delivered'
                : tracking.etaMinutes != null
                ? `${tracking.etaMinutes} min`
                : 'Live'}
            </span>
            {tracking.speedKmh != null && tracking.speedKmh > 0 && tracking.status !== 'DELIVERED' && (
              <span className="text-white/75 text-[10px]">· {Math.round(tracking.speedKmh)} km/h</span>
            )}
          </div>
          <div className="relative flex items-center justify-center">
            {tracking.status !== 'DELIVERED' && (
              <span className="animate-ping absolute inline-flex h-11 w-11 rounded-full bg-[#15803D]/35" />
            )}
            <div className="relative w-10 h-10 rounded-full bg-[#15803D] border-2 border-white shadow-lg flex items-center justify-center text-white">
              <Navigation
                className="w-4 h-4"
                style={{ transform: `rotate(${Math.round(smoothHeadingDeg)}deg)` }}
              />
            </div>
          </div>
        </div>
      </AdvancedMarker>

      {activeInfo === 'RIDER' && riderMarker && (
        <InfoWindow anchor={riderMarker} onCloseClick={() => setActiveInfo(null)} maxWidth={240}>
          <div className="text-xs text-[#171717] space-y-1 p-0.5">
            <p className="font-semibold">{tracking.driverName || 'Assigned Transport Partner'}</p>
            <p className="text-[#525252] tabular-nums">
              {tracking.vehicleNumber || 'Dispatch Vehicle'} ·{' '}
              {tracking.speedKmh != null ? `${Math.round(tracking.speedKmh)} km/h` : 'Stationary'}
            </p>
            {tracking.distanceRemainingKm != null && (
              <p className="text-[#15803D] font-semibold tabular-nums">
                {tracking.distanceRemainingKm.toFixed(1)} km to destination
              </p>
            )}
          </div>
        </InfoWindow>
      )}
    </>
  );
}

interface LeafletInstance {
  map: {
    remove: () => void;
    fitBounds: (
      bounds: [[number, number], [number, number]],
      opts?: { padding: [number, number]; maxZoom?: number }
    ) => void;
    panTo?: (latlng: [number, number]) => void;
    invalidateSize: () => void;
    zoomIn?: () => void;
    zoomOut?: () => void;
  };
  L: typeof import('leaflet');
  pickupMarker: import('leaflet').Marker;
  dropoffMarker: import('leaflet').Marker;
  riderMarker: import('leaflet').Marker;
  plannedPolyline: import('leaflet').Polyline;
  traveledPolyline: import('leaflet').Polyline;
}

export interface GoogleMapsTrackingProps {
  tracking: DeliveryTracking;
  compact?: boolean;
  googleMapsApiKey?: string;
  followRider?: boolean;
  fitToViewTrigger?: number;
  recenterTrigger?: number;
  zoomInTrigger?: number;
  zoomOutTrigger?: number;
  onRouteComputed?: (summary: {
    distanceKm: number;
    durationMin: number;
    roadPath?: Array<{ lat: number; lng: number }>;
    recalculated?: boolean;
  }) => void;
}

export default function GoogleMapsTracking({
  tracking,
  compact = false,
  googleMapsApiKey = DEFAULT_GOOGLE_MAPS_KEY,
  followRider = false,
  fitToViewTrigger = 0,
  recenterTrigger = 0,
  zoomInTrigger = 0,
  zoomOutTrigger = 0,
  onRouteComputed,
}: GoogleMapsTrackingProps) {
  const [localFitTrigger, setLocalFitTrigger] = useState(0);
  const [localRecenterTrigger, setLocalRecenterTrigger] = useState(0);
  const [zoomAction, setZoomAction] = useState<{ seq: number; delta: number }>({ seq: 0, delta: 0 });

  const smoothPos = useSmoothMarkerPosition(
    tracking.currentLat,
    tracking.currentLng,
    tracking.headingDeg
  );

  const mapContainerRef = useRef<HTMLDivElement>(null);
  const leafletRef = useRef<LeafletInstance | null>(null);
  const initialBoundsKeyRef = useRef<string | null>(null);
  const trackingRef = useRef(tracking);

  useEffect(() => {
    trackingRef.current = tracking;
  });

  const useGoogleMaps = Boolean(googleMapsApiKey);

  // Sync external zoomInTrigger / zoomOutTrigger / recenterTrigger props
  useEffect(() => {
    if (zoomInTrigger > 0) {
      setZoomAction((prev) => ({ seq: prev.seq + 1, delta: 1 }));
      leafletRef.current?.map.zoomIn?.();
    }
  }, [zoomInTrigger]);

  useEffect(() => {
    if (zoomOutTrigger > 0) {
      setZoomAction((prev) => ({ seq: prev.seq + 1, delta: -1 }));
      leafletRef.current?.map.zoomOut?.();
    }
  }, [zoomOutTrigger]);

  useEffect(() => {
    if (recenterTrigger > 0) {
      setLocalRecenterTrigger((n) => n + 1);
      const t = trackingRef.current;
      if (!useGoogleMaps && leafletRef.current && t) {
        leafletRef.current.map.panTo?.([t.currentLat, t.currentLng]);
      }
    }
  }, [recenterTrigger, useGoogleMaps]);

  useEffect(() => {
    if (fitToViewTrigger > 0) {
      setLocalFitTrigger((n) => n + 1);
      const t = trackingRef.current;
      if (!useGoogleMaps && leafletRef.current && t) {
        leafletRef.current.map.fitBounds(
          [
            [
              Math.min(t.pickupLat, t.dropoffLat, t.currentLat),
              Math.min(t.pickupLng, t.dropoffLng, t.currentLng),
            ],
            [
              Math.max(t.pickupLat, t.dropoffLat, t.currentLat),
              Math.max(t.pickupLng, t.dropoffLng, t.currentLng),
            ],
          ],
          { padding: [36, 36], maxZoom: 12 }
        );
      }
    }
  }, [fitToViewTrigger, useGoogleMaps]);

  const handleZoomIn = () => {
    setZoomAction((prev) => ({ seq: prev.seq + 1, delta: 1 }));
    leafletRef.current?.map.zoomIn?.();
  };

  const handleZoomOut = () => {
    setZoomAction((prev) => ({ seq: prev.seq + 1, delta: -1 }));
    leafletRef.current?.map.zoomOut?.();
  };

  const handleRecenterDriver = () => {
    setLocalRecenterTrigger((n) => n + 1);
    if (!useGoogleMaps && leafletRef.current) {
      leafletRef.current.map.panTo?.([smoothPos.lat, smoothPos.lng]);
    }
  };

  const handleFitToView = () => {
    setLocalFitTrigger((n) => n + 1);
    if (!useGoogleMaps && leafletRef.current) {
      leafletRef.current.map.fitBounds(
        [
          [
            Math.min(tracking.pickupLat, tracking.dropoffLat, tracking.currentLat),
            Math.min(tracking.pickupLng, tracking.dropoffLng, tracking.currentLng),
          ],
          [
            Math.max(tracking.pickupLat, tracking.dropoffLat, tracking.currentLat),
            Math.max(tracking.pickupLng, tracking.dropoffLng, tracking.currentLng),
          ],
        ],
        { padding: [36, 36], maxZoom: 12 }
      );
    }
  };

  const buildRiderPopupHtml = (t: DeliveryTracking) => {
    const driver = escapeHtml(t.driverName || 'Assigned Transport Partner');
    const vehicle = escapeHtml(t.vehicleNumber || 'Dispatch Vehicle');
    const speed = t.speedKmh != null ? `${Math.round(t.speedKmh)} km/h` : 'Stationary';
    const rem = t.distanceRemainingKm != null ? `${t.distanceRemainingKm.toFixed(1)} km remaining` : '';
    return `<div style="font-size:12px;line-height:1.4">
      <strong>${driver}</strong><br/>
      <span style="color:#525252">${vehicle} · ${speed}</span>
      ${rem ? `<br/><span style="color:#15803D;font-weight:600">${rem}</span>` : ''}
    </div>`;
  };

  const buildRiderIconHtml = (headingDeg?: number | null) => {
    const rot = typeof headingDeg === 'number' && Number.isFinite(headingDeg) ? Math.round(headingDeg) : 0;
    return `<div style="width:38px;height:38px;display:flex;align-items:center;justify-content:center;position:relative;">
      <div style="position:absolute;width:36px;height:36px;border-radius:9999px;background:rgba(21,128,61,0.22);"></div>
      <div style="width:28px;height:28px;border-radius:9999px;background:#15803D;border:2px solid #FFFFFF;box-shadow:0 2px 6px rgba(0,0,0,0.28);display:flex;align-items:center;justify-content:center;color:#FFFFFF;transform:rotate(${rot}deg);position:relative;">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 19 21 12 17 5 21 12 2"/></svg>
      </div>
    </div>`;
  };

  // Fallback Leaflet map when Google Maps key is unconfigured (e.g., offline test runner)
  useEffect(() => {
    if (useGoogleMaps || !tracking || !mapContainerRef.current) return;

    let cancelled = false;

    const getLeafletRoadSplit = (t: DeliveryTracking, pos: { lat: number; lng: number }) => {
      const roadPath =
        t.plannedWaypoints && t.plannedWaypoints.length >= 2
          ? t.plannedWaypoints
          : [
              { lat: t.pickupLat, lng: t.pickupLng },
              pos,
              { lat: t.dropoffLat, lng: t.dropoffLng },
            ];
      return splitRoadPathAtDriver(roadPath, pos);
    };

    const updateExistingMap = (inst: LeafletInstance, t: DeliveryTracking) => {
      const { L, map, pickupMarker, dropoffMarker, riderMarker, plannedPolyline, traveledPolyline } = inst;

      pickupMarker.setLatLng([t.pickupLat, t.pickupLng]);
      pickupMarker.setPopupContent(
        `<strong>Farm Pickup</strong><br/>${escapeHtml(t.pickupLabel || 'Farm Origin')}`
      );

      dropoffMarker.setLatLng([t.dropoffLat, t.dropoffLng]);
      dropoffMarker.setPopupContent(
        `<strong>Buyer Drop-off</strong><br/>${escapeHtml(t.dropoffLabel || 'Buyer Destination')}`
      );

      riderMarker.setLatLng([smoothPos.lat, smoothPos.lng]);
      riderMarker.setIcon(
        L.divIcon({
          className: '',
          html: buildRiderIconHtml(smoothPos.headingDeg),
          iconSize: [38, 38],
          iconAnchor: [19, 19],
        })
      );
      riderMarker.setPopupContent(buildRiderPopupHtml(t));

      const { traveled, remaining } = getLeafletRoadSplit(t, {
        lat: smoothPos.lat,
        lng: smoothPos.lng,
      });

      plannedPolyline.setLatLngs(remaining.map((pt) => [pt.lat, pt.lng] as [number, number]));
      traveledPolyline.setLatLngs(traveled.map((pt) => [pt.lat, pt.lng] as [number, number]));

      const endpointsKey = `${t.pickupLat.toFixed(4)},${t.pickupLng.toFixed(4)}->${t.dropoffLat.toFixed(4)},${t.dropoffLng.toFixed(4)}`;
      if (initialBoundsKeyRef.current !== endpointsKey) {
        initialBoundsKeyRef.current = endpointsKey;
        map.fitBounds(
          [
            [Math.min(t.pickupLat, t.dropoffLat, t.currentLat), Math.min(t.pickupLng, t.dropoffLng, t.currentLng)],
            [Math.max(t.pickupLat, t.dropoffLat, t.currentLat), Math.max(t.pickupLng, t.dropoffLng, t.currentLng)],
          ],
          { padding: [36, 36], maxZoom: 12 }
        );
      }
    };

    if (leafletRef.current) {
      updateExistingMap(leafletRef.current, tracking);
      return;
    }

    import('leaflet').then((mod) => {
      const L = mod.default ?? mod;
      if (cancelled || !mapContainerRef.current || leafletRef.current) return;

      const map = L.map(mapContainerRef.current, {
        zoomControl: true,
        attributionControl: true,
      }).setView([tracking.currentLat, tracking.currentLng], 7);

      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 18,
        referrerPolicy: 'strict-origin-when-cross-origin',
      } as Record<string, unknown>).addTo(map);

      const pickupIcon = L.divIcon({
        className: '',
        html: `<div style="width:28px;height:28px;display:flex;align-items:center;justify-content:center;">
          <span style="width:14px;height:14px;background:#15803D;border:2.5px solid #FFFFFF;border-radius:9999px;box-shadow:0 1px 4px rgba(0,0,0,0.35);display:block;"></span>
        </div>`,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });

      const dropoffIcon = L.divIcon({
        className: '',
        html: `<div style="width:28px;height:28px;display:flex;align-items:center;justify-content:center;">
          <span style="width:14px;height:14px;background:#171717;border:2.5px solid #FFFFFF;border-radius:3px;box-shadow:0 1px 4px rgba(0,0,0,0.35);display:block;"></span>
        </div>`,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });

      const riderIcon = L.divIcon({
        className: '',
        html: buildRiderIconHtml(smoothPos.headingDeg),
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      });

      const { traveled, remaining } = getLeafletRoadSplit(tracking, {
        lat: smoothPos.lat,
        lng: smoothPos.lng,
      });

      const plannedPolyline = L.polyline(
        remaining.map((pt) => [pt.lat, pt.lng] as [number, number]),
        {
          color: '#0F172A',
          weight: 4,
          opacity: 0.72,
        }
      ).addTo(map);

      const traveledPolyline = L.polyline(
        traveled.map((pt) => [pt.lat, pt.lng] as [number, number]),
        {
          color: '#15803D',
          weight: 5,
          opacity: 0.95,
        }
      ).addTo(map);

      const pickupMarker = L.marker([tracking.pickupLat, tracking.pickupLng], {
        icon: pickupIcon,
        title: `Pickup: ${tracking.pickupLabel || 'Farm Origin'}`,
      })
        .addTo(map)
        .bindPopup(`<strong>Farm Pickup</strong><br/>${escapeHtml(tracking.pickupLabel || 'Farm Origin')}`);

      const dropoffMarker = L.marker([tracking.dropoffLat, tracking.dropoffLng], {
        icon: dropoffIcon,
        title: `Drop-off: ${tracking.dropoffLabel || 'Buyer Destination'}`,
      })
        .addTo(map)
        .bindPopup(`<strong>Buyer Drop-off</strong><br/>${escapeHtml(tracking.dropoffLabel || 'Buyer Destination')}`);

      const riderMarker = L.marker([smoothPos.lat, smoothPos.lng], {
        icon: riderIcon,
        title: `Rider: ${tracking.driverName || 'Assigned Partner'}`,
        zIndexOffset: 500,
      })
        .addTo(map)
        .bindPopup(buildRiderPopupHtml(tracking));

      leafletRef.current = {
        map,
        L,
        pickupMarker,
        dropoffMarker,
        riderMarker,
        plannedPolyline,
        traveledPolyline,
      };

      initialBoundsKeyRef.current = `${tracking.pickupLat.toFixed(4)},${tracking.pickupLng.toFixed(4)}->${tracking.dropoffLat.toFixed(4)},${tracking.dropoffLng.toFixed(4)}`;
      map.fitBounds(
        [
          [
            Math.min(tracking.pickupLat, tracking.dropoffLat, tracking.currentLat),
            Math.min(tracking.pickupLng, tracking.dropoffLng, tracking.currentLng),
          ],
          [
            Math.max(tracking.pickupLat, tracking.dropoffLat, tracking.currentLat),
            Math.max(tracking.pickupLng, tracking.dropoffLng, tFallbackLat(tracking)),
          ],
        ],
        { padding: [36, 36], maxZoom: 12 }
      );
    });

    return () => {
      cancelled = true;
    };
  }, [useGoogleMaps, tracking, smoothPos.lat, smoothPos.lng, smoothPos.headingDeg]);

  useEffect(() => {
    return () => {
      if (leafletRef.current) {
        leafletRef.current.map.remove();
        leafletRef.current = null;
      }
    };
  }, []);

  const pointsList =
    tracking.points && tracking.points.length > 0
      ? tracking.points.map((pt) => ({ lat: pt.lat, lng: pt.lng }))
      : [
          { lat: tracking.pickupLat, lng: tracking.pickupLng },
          { lat: smoothPos.lat, lng: smoothPos.lng },
        ];
  const pointsKey = pointsList.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join('|');
  const centerLat = (tracking.pickupLat + tracking.dropoffLat) / 2;
  const centerLng = (tracking.pickupLng + tracking.dropoffLng) / 2;

  return (
    <div className="relative" data-testid="google-maps-tracking">
      {useGoogleMaps ? (
        <div
          aria-label="Live delivery route map"
          className={`w-full ${compact ? 'h-[300px] sm:h-[360px]' : 'h-[380px] sm:h-[480px]'} bg-gray-100`}
        >
          <APIProvider apiKey={googleMapsApiKey} libraries={['routes', 'marker']}>
            <GoogleMap
              mapId="DEMO_MAP_ID"
              defaultCenter={{ lat: centerLat, lng: centerLng }}
              defaultZoom={8}
              gestureHandling="greedy"
              zoomControl={true}
              fullscreenControl={false}
              streetViewControl={false}
              mapTypeControl={false}
              internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
              className="w-full h-full"
            >
              <GoogleRouteAndCameraController
                pickupLat={tracking.pickupLat}
                pickupLng={tracking.pickupLng}
                dropoffLat={tracking.dropoffLat}
                dropoffLng={tracking.dropoffLng}
                currentLat={smoothPos.lat}
                currentLng={smoothPos.lng}
                plannedWaypoints={tracking.plannedWaypoints}
                pointsKey={pointsKey}
                pointsList={pointsList}
                fitTrigger={localFitTrigger}
                recenterDriverTrigger={localRecenterTrigger}
                zoomAction={zoomAction}
                followRider={followRider}
                onRouteComputed={onRouteComputed}
              />
              <GoogleOrderMarkers
                tracking={tracking}
                smoothLat={smoothPos.lat}
                smoothLng={smoothPos.lng}
                smoothHeadingDeg={smoothPos.headingDeg}
              />
            </GoogleMap>
          </APIProvider>
        </div>
      ) : (
        <div
          ref={mapContainerRef}
          aria-label="Live delivery route map"
          className={`w-full ${compact ? 'h-[300px] sm:h-[360px]' : 'h-[380px] sm:h-[480px]'} bg-gray-100`}
        />
      )}

      {/* Floating Map Zoom, Recenter Driver & Fit-to-View Controls */}
      <div
        className="absolute top-3 right-3 z-10 flex flex-col gap-1.5"
        role="group"
        aria-label="Map view controls"
      >
        <button
          type="button"
          onClick={handleZoomIn}
          aria-label="Zoom in"
          title="Zoom in"
          className="w-9 h-9 rounded-lg bg-white/95 hover:bg-white border border-gray-200 shadow-sm flex items-center justify-center text-gray-800 transition-colors"
        >
          <Plus className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={handleZoomOut}
          aria-label="Zoom out"
          title="Zoom out"
          className="w-9 h-9 rounded-lg bg-white/95 hover:bg-white border border-gray-200 shadow-sm flex items-center justify-center text-gray-800 transition-colors"
        >
          <Minus className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={handleRecenterDriver}
          aria-label="Recenter on driver"
          title="Center map on delivery partner's live position"
          className="h-9 px-2.5 rounded-lg bg-white/95 hover:bg-white border border-gray-200 shadow-sm inline-flex items-center gap-1.5 text-xs font-medium text-gray-800 transition-colors whitespace-nowrap"
        >
          <LocateFixed className="w-3.5 h-3.5 text-[#15803D]" />
          <span>Recenter</span>
        </button>
        <button
          type="button"
          onClick={handleFitToView}
          aria-label="Fit to view"
          title="Center map between farmer origin and buyer destination"
          className="h-9 px-2.5 rounded-lg bg-white/95 hover:bg-white border border-gray-200 shadow-sm inline-flex items-center gap-1.5 text-xs font-medium text-gray-800 transition-colors whitespace-nowrap"
        >
          <Maximize2 className="w-3.5 h-3.5 text-[#15803D]" />
          <span>Fit to view</span>
        </button>
      </div>
    </div>
  );
}

function tFallbackLat(t: DeliveryTracking): number {
  return t.currentLng;
}
