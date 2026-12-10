import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { getGoogleMapsServerKey } from '../config/env';
import { HttpError } from '../lib/httpError';
import { haversineKm } from '../lib/geo';
import { resolveVerifiedRouteDistance } from '../services/serviceabilityService';

const router = Router();

const ReverseGeocodeSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

const KNOWN_HUBS: Array<{
  city: string;
  district: string;
  state: string;
  pincode: string;
  area: string;
  lat: number;
  lng: number;
}> = [
  { city: 'Pune', district: 'Pune', state: 'Maharashtra', pincode: '411001', area: 'Shivajinagar', lat: 18.5204, lng: 73.8567 },
  { city: 'Nashik', district: 'Nashik', state: 'Maharashtra', pincode: '422001', area: 'Panchavati', lat: 19.9975, lng: 73.7898 },
  { city: 'Bengaluru', district: 'Bengaluru Urban', state: 'Karnataka', pincode: '560001', area: 'MG Road', lat: 12.9716, lng: 77.5946 },
  { city: 'Mysuru', district: 'Mysuru', state: 'Karnataka', pincode: '570001', area: 'Devaraja Market', lat: 12.2958, lng: 76.6394 },
  { city: 'Karnal', district: 'Karnal', state: 'Haryana', pincode: '132001', area: 'GT Road Mandi', lat: 29.6857, lng: 76.9905 },
  { city: 'Indore', district: 'Indore', state: 'Madhya Pradesh', pincode: '452001', area: 'Laxmibai Nagar', lat: 22.7196, lng: 75.8577 },
  { city: 'Mumbai', district: 'Mumbai', state: 'Maharashtra', pincode: '400001', area: 'Fort', lat: 19.076, lng: 72.8777 },
];

// POST /api/maps/reverse-geocode
router.post('/reverse-geocode', async (req: Request, res: Response): Promise<void> => {
  const parsed = ReverseGeocodeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const { latitude, longitude } = parsed.data;
  const apiKey = getGoogleMapsServerKey();

  if (apiKey) {
    try {
      const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${encodeURIComponent(
        `${latitude},${longitude}`
      )}&key=${encodeURIComponent(apiKey)}`;
      const resp = await fetch(url);
      if (resp.ok) {
        const body = (await resp.json()) as {
          status?: string;
          results?: Array<{
            place_id?: string;
            formatted_address?: string;
            address_components?: Array<{ long_name: string; types: string[] }>;
          }>;
        };
        const first = body.results?.[0];
        if (first && first.address_components) {
          const findComp = (...types: string[]) =>
            first.address_components?.find((c) => types.some((t) => c.types.includes(t)))?.long_name;
          const pincode = findComp('postal_code') ?? '411001';
          const city = findComp('locality', 'administrative_area_level_2') ?? 'Pune';
          const district = findComp('administrative_area_level_2', 'locality') ?? city;
          const state = findComp('administrative_area_level_1') ?? 'Maharashtra';
          const area = findComp('sublocality_level_1', 'sublocality', 'neighborhood') ?? city;
          const route = findComp('route', 'premise', 'street_number') ?? area;

          res.json({
            source: 'GOOGLE_GEOCODING_API',
            latitude,
            longitude,
            placeId: first.place_id ?? null,
            formattedAddress: first.formatted_address ?? `${route}, ${city}, ${state} - ${pincode}`,
            line1: route,
            area,
            city,
            district,
            state,
            pincode: /^\d{6}$/.test(pincode) ? pincode : '411001',
          });
          return;
        }
      }
    } catch {
      // Fall back to nearest known hub resolution
    }
  }

  let nearest = KNOWN_HUBS[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const h of KNOWN_HUBS) {
    const d = haversineKm({ lat: latitude, lng: longitude }, { lat: h.lat, lng: h.lng });
    if (d < bestDist) {
      bestDist = d;
      nearest = h;
    }
  }

  res.json({
    source: 'REGIONAL_CENTROID_FALLBACK',
    latitude,
    longitude,
    placeId: null,
    formattedAddress: `${nearest.area}, ${nearest.city}, ${nearest.state} - ${nearest.pincode}`,
    line1: `${nearest.area} Road`,
    area: nearest.area,
    city: nearest.city,
    district: nearest.district,
    state: nearest.state,
    pincode: nearest.pincode,
  });
});

const RouteEstimateSchema = z.object({
  originLat: z.number().min(-90).max(90),
  originLng: z.number().min(-180).max(180),
  destinationLat: z.number().min(-90).max(90),
  destinationLng: z.number().min(-180).max(180),
  maxRadiusKm: z.number().positive().default(50),
  customerPincode: z.string().default('411001'),
  verifiedPincodes: z.array(z.string()).default(['411001', '411014', '422001', '560001']),
});

// POST /api/maps/route-estimate
router.post('/route-estimate', async (req: Request, res: Response): Promise<void> => {
  const parsed = RouteEstimateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;
  try {
    const route = await resolveVerifiedRouteDistance({
      origin: { lat: d.originLat, lng: d.originLng },
      destination: { lat: d.destinationLat, lng: d.destinationLng },
      maxRadiusKm: d.maxRadiusKm,
      customerPincode: d.customerPincode,
      verifiedPincodes: d.verifiedPincodes,
    });
    res.json(route);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra ?? {}) });
      return;
    }
    throw err;
  }
});

export default router;
