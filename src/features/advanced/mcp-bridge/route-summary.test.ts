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
  it('drops waypoint encoded blobs by default and restores them on demand', () => {
    const record = makeRecord({ cycleHours: 11.95323333 });
    const summary = summarizeRouteRecord(record);

    expect('encoded' in summary.waypoints[0]).toBe(false);
    expect(summary.waypoints[0]).toMatchObject({
      location: 'HRT',
      fuelPercent: 25,
      steps: [{ kind: 'refuel', tank: 'STL' }],
    });
    expect(summary.waypoints[1].flightHours).toBe(5.45);
    expect(summary.cycleHours).toBe(11.95);

    const detailed = summarizeRouteRecord(record, { includeEncoded: true });
    expect(detailed.waypoints[0].encoded).toBe('sys|STA,hash');
  });

  it('merges registered and live routes into one entry per matching route', () => {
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
      source: 'live',
      registered: true,
      registeredShipId: 'ship-1',
      running: true,
    });
    expect(list[1]).toMatchObject({
      routeId: 'route-2',
      source: 'live',
      registered: false,
      running: true,
      status: 'waiting',
    });
    expect('registeredShipId' in list[1]).toBe(false);
    expect('status' in list[0]).toBe(false);
  });

  it('keeps registered routes that have no live row', () => {
    const list = buildRouteList([makeRecord()], []);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      routeId: 'route-1',
      source: 'registered',
      registered: true,
      running: false,
    });
  });

  it('keeps one entry per ship when two ships run the same route and uses live shipId', () => {
    const registered = makeRecord({ shipId: 'ship-1' });
    const live: LiveRouteRow[] = [
      { record: makeRecord({ shipId: 'stale-ship' }), shipId: 'ship-1', running: true },
      { record: makeRecord({ shipId: 'stale-ship' }), shipId: 'ship-2', running: true },
    ];

    const list = buildRouteList([registered], live);
    expect(list.map(x => x.shipId)).toEqual(['ship-1', 'ship-2']);
    expect(
      list.every(
        x => x.source === 'live' && x.registered && x.running && x.registeredShipId === 'ship-1',
      ),
    ).toBe(true);
  });

  it('keeps registered snapshots per ship when multiple registered records share a routeId', () => {
    const registered = [
      makeRecord({ shipId: 'ship-a', shipLabel: 'A' }),
      makeRecord({ shipId: 'ship-b', shipLabel: 'B' }),
    ];

    const list = buildRouteList(registered, []);
    expect(list.map(x => x.shipId)).toEqual(['ship-a', 'ship-b']);
    expect(list.every(x => x.source === 'registered' && x.registered && !x.running)).toBe(true);
  });

  it('keeps remaining registered snapshots when only some ships have live rows', () => {
    const registered = [makeRecord({ shipId: 'ship-a' }), makeRecord({ shipId: 'ship-b' })];
    const live: LiveRouteRow[] = [
      { record: makeRecord({ shipId: 'ship-a' }), shipId: 'ship-a', running: true },
    ];

    const list = buildRouteList(registered, live);
    expect(list.map(x => [x.shipId, x.source])).toEqual([
      ['ship-a', 'live'],
      ['ship-b', 'registered'],
    ]);
  });

  it('keeps the registered plan snapshot when a route has been reassigned to another ship', () => {
    const registered = makeRecord({ shipId: 'plan-ship' });
    const live: LiveRouteRow[] = [
      { record: makeRecord({ shipId: 'current-ship' }), shipId: 'current-ship', running: true },
    ];

    const list = buildRouteList([registered], live);
    expect(list.map(x => [x.shipId, x.source])).toEqual([
      ['current-ship', 'live'],
      ['plan-ship', 'registered'],
    ]);
    expect(list[0]).toMatchObject({
      registered: true,
      registeredShipId: 'plan-ship',
      running: true,
    });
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
