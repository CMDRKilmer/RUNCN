import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  isWaypointPercent,
  percentAtLeast,
  withOriginRefuels,
  type NativeWaypoint,
} from '@src/features/XIT/FLEET/native-route-plan';

describe('XIT/FLEET/native-route-plan', () => {
  // Regression d5b98192: integer percentage rounds UP so reactor/fuel never falls below blueprint minimum.
  it('percentAtLeast always returns a valid waypoint percent >= max(value, min)', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (value, min) => {
          const pct = percentAtLeast(value, min);
          expect(isWaypointPercent(pct)).toBe(true);
          expect(pct / 100).toBeGreaterThanOrEqual(Math.max(value, min) - 1e-9);
        },
      ),
    );
  });

  it('withOriginRefuels inserts refuel steps only at origin, before load steps', () => {
    const waypoints: NativeWaypoint[] = [
      {
        location: 'MOR',
        steps: [
          { kind: 'unload', ticker: 'FE', amount: 10 },
          { kind: 'load', ticker: 'RAT', amount: 20 },
        ],
      },
      {
        location: 'OT-580b',
        steps: [{ kind: 'unload', ticker: 'RAT', amount: 20 }],
      },
    ];
    const result = withOriginRefuels(waypoints, ['STL', 'FTL']);
    expect(result[1]).toEqual(waypoints[1]);
    expect(result[0].steps.map(s => s.kind)).toEqual(['unload', 'refuel', 'refuel', 'load']);
  });
});
