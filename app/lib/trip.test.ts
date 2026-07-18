import { describe, expect, it } from 'vitest';
import {
  EMPTY_TRIP,
  formatMoney,
  greatCircle,
  isPhase,
  legsToRouteData,
  normalizeComponent,
  normalizeItinerary,
} from './trip';

describe('normalizeComponent', () => {
  it('accepts legacy bare status strings', () => {
    expect(normalizeComponent({ status: 'pending' }, 'booked')).toEqual({
      status: 'booked',
    });
  });

  it('merges detail objects over previous state', () => {
    const prev = { status: 'pending' as const, label: 'old' };
    expect(
      normalizeComponent(prev, { status: 'booked', price: 254.2 })
    ).toEqual({ status: 'booked', price: 254.2, label: 'old' });
  });

  it('ignores malformed payloads', () => {
    const prev = { status: 'booked' as const, price: 100 };
    expect(normalizeComponent(prev, 42)).toEqual(prev);
    expect(normalizeComponent(prev, null)).toEqual(prev);
  });
});

describe('formatMoney', () => {
  it('drops cents for whole dollars, keeps them otherwise', () => {
    expect(formatMoney(34)).toBe('34');
    expect(formatMoney(254.2)).toBe('254.20');
  });
});

describe('isPhase', () => {
  it('accepts only known phases', () => {
    expect(isPhase('flight')).toBe(true);
    expect(isPhase('dining')).toBe(true);
    expect(isPhase('summary')).toBe(false);
    expect(isPhase(3)).toBe(false);
  });
});

describe('greatCircle', () => {
  it('starts and ends at the given points', () => {
    const path = greatCircle([-121.93, 37.36], [-73.78, 40.64]);
    expect(path[0][0]).toBeCloseTo(-121.93, 1);
    expect(path[0][1]).toBeCloseTo(37.36, 1);
    expect(path.at(-1)![0]).toBeCloseTo(-73.78, 1);
    expect(path.at(-1)![1]).toBeCloseTo(40.64, 1);
  });

  it('stays continuous across the date line', () => {
    // LAX → NRT crosses the antimeridian
    const path = greatCircle([-118.4, 33.94], [140.39, 35.77]);
    for (let i = 1; i < path.length; i++) {
      expect(Math.abs(path[i][0] - path[i - 1][0])).toBeLessThan(10);
    }
  });

  it('handles identical endpoints without NaN', () => {
    const path = greatCircle([10, 10], [10, 10], 8);
    for (const [lng, lat] of path) {
      expect(Number.isFinite(lng)).toBe(true);
      expect(Number.isFinite(lat)).toBe(true);
    }
  });
});

describe('legsToRouteData', () => {
  it('builds one route and two airports per leg with coordinates', () => {
    const { routes, airports } = legsToRouteData([
      { from: 'SJC', to: 'IAH', from_lat: 37.36, from_lng: -121.93, to_lat: 29.98, to_lng: -95.34 },
      { from: 'IAH', to: 'EWR', from_lat: 29.98, from_lng: -95.34, to_lat: 40.69, to_lng: -74.17 },
    ]);
    expect(routes.features).toHaveLength(2);
    expect(airports.features).toHaveLength(4);
  });

  it('skips legs missing coordinates', () => {
    const { routes } = legsToRouteData([{ from: 'SJC', to: 'EWR' }]);
    expect(routes.features).toHaveLength(0);
  });
});

describe('normalizeItinerary', () => {
  it('keeps well-formed items and total', () => {
    const parsed = normalizeItinerary({
      items: [
        { title: 'Flight', detail: 'SJC → EWR', price: 254.2 },
        { title: 'Ferry' },
        { notitle: true },
        'junk',
      ],
      total: 288.2,
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.items).toHaveLength(2);
    expect(parsed!.total).toBe(288.2);
  });

  it('rejects payloads without any valid item', () => {
    expect(normalizeItinerary({ items: [] })).toBeNull();
    expect(normalizeItinerary({})).toBeNull();
    expect(normalizeItinerary('junk')).toBeNull();
  });
});

describe('EMPTY_TRIP', () => {
  it('starts every component pending with no budget', () => {
    expect(EMPTY_TRIP.cap).toBeNull();
    expect(EMPTY_TRIP.flight.status).toBe('pending');
    expect(EMPTY_TRIP.tradeoffs).toBe(0);
  });
});
