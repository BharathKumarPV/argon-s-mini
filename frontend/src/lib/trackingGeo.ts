export function haversineMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number }
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function computeBearingDegrees(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number }
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const toDeg = (r: number) => (r * 180) / Math.PI;
  const dLng = toRad(to.lng - from.lng);
  const lat1 = toRad(from.lat);
  const lat2 = toRad(to.lat);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return Math.round((toDeg(Math.atan2(y, x)) + 360) % 360);
}

export function splitRoadPathAtDriver(
  roadPath: Array<{ lat: number; lng: number }>,
  currentPos: { lat: number; lng: number }
): {
  traveled: Array<{ lat: number; lng: number }>;
  remaining: Array<{ lat: number; lng: number }>;
  minDistMeters: number;
} {
  if (roadPath.length < 2) {
    return {
      traveled: [currentPos],
      remaining: [currentPos],
      minDistMeters: 0,
    };
  }

  let bestIndex = 0;
  let minDistMeters = Number.POSITIVE_INFINITY;

  for (let i = 0; i < roadPath.length; i++) {
    const d = haversineMeters(roadPath[i], currentPos);
    if (d < minDistMeters) {
      minDistMeters = d;
      bestIndex = i;
    }
  }

  const traveled = [...roadPath.slice(0, bestIndex + 1), currentPos];
  const remaining = [currentPos, ...roadPath.slice(bestIndex + 1)];

  return {
    traveled: traveled.length >= 2 ? traveled : [roadPath[0], currentPos],
    remaining:
      remaining.length >= 2
        ? remaining
        : [currentPos, roadPath[roadPath.length - 1]],
    minDistMeters,
  };
}
