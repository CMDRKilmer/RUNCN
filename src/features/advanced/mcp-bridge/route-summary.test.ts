import { describe, expect, it } from 'vitest';
import type { NativeRouteRecord } from '@src/features/XIT/FLEET/native-route-registry';
import {
  buildRouteList,
  matchesRouteQuery,
  summarizeRouteRecord,
  type LiveRouteRow,
} from './route-summary';

function makeRecord(overrides: Partial<NativeRouteRecord> = {}): NativeRouteRecord {
  return {
    routeId: 'route-1',
    naturalId: 'RT-AAAA-0001',
    name: 'RAT',
    shipId: 'ship-1',
    shipLabel: 'Ship One',
    chainName: 'RAT',
    createdAt: 1_700_000_000_000,
    repeats: false,
    waypoints: [
      {
        location: 'HRT',
        encoded: 'sys|STA,hash',
        fuelPercent: 25,
        reactorPercent: 50,
        useGateways: true,
        landing: true,
        steps: [{ kind: 'refuel', tank: 'STL' }],
      },
      {
        location: 'VH-331g',
        fuelPercent: 10,
        useGateways: false,
        landing: true,
        flightHours: 5.448333333333333,
        steps: [{ kind: 'load', ticker: 'RAT', amount: 100 }],
      },
    ],
    ...overrides,
  };
}

describe('mcp-bridge/route-summary', () => {
  it('drops waypoint encoded blobs and rounds flight/cycle hours', () => {
    const summary = summarizeRouteRecord(makeRecord({ cycleHours: 11.95323333 }));

    expect('encoded' in summary.waypoints[0]).toBe(false);
    expect(summary.waypoints[0]).toMatchObject({
      location: 'HRT',
      fuelPercent: 25,
      steps: [{ kind: 'refuel', tank: 'STL' }],
    });
    expect(summary.waypoints[1].flightHours).toBe(5.45);
    expect(summary.cycleHours).toBe(11.95);
  });

  it('merges registered and live routes into one entry per route', () => {
    const registered = makeRecord();
    const live: LiveRouteRow[] = [
      { record: makeRecord(), shipId: 'ship-1', running: true },
      {
        record: makeRecord({
          routeId: 'route-2',
          naturalId: 'RT-BBBB-0002',
          name: 'H2O',
          shipId: 'ship-2',
        }),
        shipId: 'ship-2',
        running: true,
        status: 'waiting',
      },
    ];

    const list = buildRouteList([registered], live);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      routeId: 'route-1',
      registered: true,
      running: true,
    });
    expect(list[1]).toMatchObject({
      routeId: 'route-2',
      registered: false,
      running: true,
      status: 'waiting',
    });
    expect('status' in list[0]).toBe(false);
  });

  it('keeps registered routes that have no live row', () => {
    const list = buildRouteList([makeRecord()], []);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ routeId: 'route-1', registered: true, running: false });
  });

  it('keeps one entry per ship when two ships run the same route', () => {
    const live: LiveRouteRow[] = [
      { record: makeRecord({ shipId: 'ship-1' }), shipId: 'ship-1', running: true },
      { record: makeRecord({ shipId: 'ship-2' }), shipId: 'ship-2', running: true },
    ];

    const list = buildRouteList([makeRecord()], live);
    expect(list.map(x => x.shipId)).toEqual(['ship-1', 'ship-2']);
    expect(list.every(x => x.registered && x.running)).toBe(true);
  });

  it('filters live and registered routes by routeId or naturalId (case-insensitive)', () => {
    const live: LiveRouteRow[] = [
      { record: makeRecord(), shipId: 'ship-1', running: true },
      {
        record: makeRecord({ routeId: 'route-2', naturalId: 'RT-BBBB-0002', name: 'H2O' }),
        shipId: 'ship-2',
        running: true,
      },
    ];

    expect(buildRouteList([makeRecord()], live, 'rt-aaaa-0001').map(x => x.routeId)).toEqual([
      'route-1',
    ]);
    expect(buildRouteList([makeRecord()], live, 'ROUTE-2').map(x => x.routeId)).toEqual([
      'route-2',
    ]);
    expect(matchesRouteQuery({ id: 'route-2', naturalId: 'RT-BBBB-0002' }, 'rt-bbbb-0002')).toBe(
      true,
    );
    expect(matchesRouteQuery({ id: 'route-2', naturalId: 'RT-BBBB-0002' }, 'nope')).toBe(false);
  });
});
