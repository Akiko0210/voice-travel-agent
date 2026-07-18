// Pure trip-state and geometry helpers shared by the voice UI.
// Kept free of React/SDK imports so they can be unit-tested directly.

export type ComponentStatus = 'pending' | 'booked' | 'declined';

export interface FlightLeg {
  from: string;
  to: string;
  from_lat?: number;
  from_lng?: number;
  to_lat?: number;
  to_lng?: number;
}

export interface ComponentInfo {
  status: ComponentStatus;
  price?: number;
  label?: string;
  legs?: FlightLeg[];
}

export interface TripState {
  cap: number | null;
  spent: number | null;
  flight: ComponentInfo;
  transport: ComponentInfo;
  lodging: ComponentInfo;
  dining: ComponentInfo;
  tradeoffs: number; // 0–3 tolerance trade-offs negotiated
}

export const PENDING: ComponentInfo = { status: 'pending' };

export const EMPTY_TRIP: TripState = {
  cap: null,
  spent: null,
  flight: PENDING,
  transport: PENDING,
  lodging: PENDING,
  dining: PENDING,
  tradeoffs: 0,
};

export const PHASES = ['flight', 'transport', 'lodging', 'dining'] as const;
export type Phase = (typeof PHASES)[number];

export function isPhase(v: unknown): v is Phase {
  return typeof v === 'string' && (PHASES as readonly string[]).includes(v);
}

// The agent may send a component as a bare status string (early prompt
// versions) or as a detail object — normalize either into ComponentInfo.
export function normalizeComponent(
  prev: ComponentInfo,
  incoming: unknown
): ComponentInfo {
  if (typeof incoming === 'string') {
    return { ...prev, status: incoming as ComponentStatus };
  }
  if (incoming && typeof incoming === 'object') {
    return { ...prev, ...(incoming as Partial<ComponentInfo>) };
  }
  return prev;
}

export function formatMoney(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

// Spherical interpolation between two lng/lat points, longitudes unwrapped so
// date-line-crossing routes stay continuous (per the MapLibre reference impl).
export function greatCircle(
  a: [number, number],
  b: [number, number],
  steps = 128
): [number, number][] {
  const toVec = ([lng, lat]: [number, number]) => {
    const la = (lat * Math.PI) / 180;
    const lo = (lng * Math.PI) / 180;
    return [
      Math.cos(la) * Math.cos(lo),
      Math.cos(la) * Math.sin(lo),
      Math.sin(la),
    ];
  };
  const A = toVec(a);
  const B = toVec(b);
  const dot = Math.max(-1, Math.min(1, A[0] * B[0] + A[1] * B[1] + A[2] * B[2]));
  const om = Math.acos(dot);
  const so = Math.sin(om);
  const out: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    let x, y, z;
    if (so < 1e-7) {
      x = A[0] + (B[0] - A[0]) * t;
      y = A[1] + (B[1] - A[1]) * t;
      z = A[2] + (B[2] - A[2]) * t;
    } else {
      const s1 = Math.sin((1 - t) * om) / so;
      const s2 = Math.sin(t * om) / so;
      x = s1 * A[0] + s2 * B[0];
      y = s1 * A[1] + s2 * B[1];
      z = s1 * A[2] + s2 * B[2];
    }
    const m = Math.hypot(x, y, z) || 1;
    let lng = (Math.atan2(y / m, x / m) * 180) / Math.PI;
    const lat = (Math.asin(Math.max(-1, Math.min(1, z / m))) * 180) / Math.PI;
    if (out.length) {
      const prev = out[out.length - 1][0];
      while (lng - prev > 180) lng -= 360;
      while (lng - prev < -180) lng += 360;
    }
    out.push([lng, lat]);
  }
  return out;
}

export function legsToRouteData(legs: FlightLeg[]) {
  const routes: GeoJSON.Feature[] = [];
  const airports: GeoJSON.Feature[] = [];
  for (const leg of legs) {
    if (leg.from_lat == null || leg.to_lat == null) continue;
    const from: [number, number] = [leg.from_lng ?? 0, leg.from_lat];
    const to: [number, number] = [leg.to_lng ?? 0, leg.to_lat];
    routes.push({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: greatCircle(from, to) },
    });
    airports.push(
      {
        type: 'Feature',
        properties: { destination: false },
        geometry: { type: 'Point', coordinates: from },
      },
      {
        type: 'Feature',
        properties: { destination: true },
        geometry: { type: 'Point', coordinates: to },
      }
    );
  }
  return {
    routes: { type: 'FeatureCollection' as const, features: routes },
    airports: { type: 'FeatureCollection' as const, features: airports },
  };
}

export interface ItineraryItem {
  title: string;
  detail?: string;
  price?: number;
}

export interface Itinerary {
  items: ItineraryItem[];
  total?: number;
}

// Itinerary payloads come from the LLM — keep only well-formed items.
export function normalizeItinerary(payload: unknown): Itinerary | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = (payload as { items?: unknown }).items;
  if (!Array.isArray(raw)) return null;
  const items: ItineraryItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.title !== 'string' || !e.title.trim()) continue;
    items.push({
      title: e.title,
      detail: typeof e.detail === 'string' ? e.detail : undefined,
      price: typeof e.price === 'number' ? e.price : undefined,
    });
  }
  if (items.length === 0) return null;
  const total = (payload as { total?: unknown }).total;
  return { items, total: typeof total === 'number' ? total : undefined };
}
