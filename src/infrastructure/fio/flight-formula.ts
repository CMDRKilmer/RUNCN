import {
  allocateTransferFuel,
  approachTransferFuel,
  departureTransferFuel,
  flightConditionMultiplier,
  missionParkingAltitudeRatio,
  predictSameSystemStlFlight,
  resolveFastStlTransferTime,
  resolveStlTransferTime,
  stlAcceleration,
  stlLandingDistanceKm,
  stlMinimumTransferFuel,
  stlSaturationFuel,
  stlSurfaceFlight,
  stlTakeoffDistanceRatio,
  stlTransferSeconds,
} from '@src/core/flight/stl';
import { ellipseBetween, fastEllipseLength } from '@src/core/flight/transfer-ellipse';
import {
  minSpeedPcPerSecond,
  naturalChargeSeconds,
  naturalJumpFuel,
  naturalJumpSpeed,
} from '@src/core/flight/ftl';
import { findFlightRoute } from '@src/core/flight/route';
import { stationGatewayFuelBudget } from '@src/core/flight/gateway';
import {
  gameCircularOrbitSpeedKmS,
  gameOrbitalSpeedKmS,
  predictWithGameModel,
  type PlanetOrbit,
} from './orbit-position';

export interface FlightBlueprint {
  performance: {
    acceleration: number;
    accelerationMax: number;
    operatingEmptyMass: number;
    ftlFuelMaterial: { weight: number };
    stlFuelCapacity: number;
    ftlFuelCapacity: number;
    storeCapacityWeight: number;
    totalVolume: number;
    ftlMaxSpeed: number;
    minReactorUsage: number;
    emitterChargeTime: number;
    maxOverchargeTime: number;
  };
  selections: {
    type: string;
    option: string;
    amount: number;
    modifiers: { type: string; value: number }[];
  }[];
}

export interface FlightRequest {
  origin: string;
  destination: string;
  missionId?: string;
  landing: boolean;
  payload: number;
  condition: number;
  stlFuel: number;
  ftlFuel: number;
  fuelUsageFactor: number;
  reactorUsageFactor: number;
  preferences: { useGateways: boolean; ftlPreference: 'LEAST_JUMPS' | 'SHORTEST_FTL' };
}

export interface FlightEndpoint {
  naturalId?: string;
  systemId?: string;
  orbit?: PlanetOrbit;
  parentMassKg?: number;
}

interface Gateway {
  naturalId: string;
  systemId: string;
  planetId?: string;
  operational: boolean;
  maxShipVolume?: number;
}

export interface FlightInputs {
  orbit: { motionFactor: number; simulationIntervalS: number; endpoints: FlightEndpoint[] };
  environment: { env?: { radiusKm: number; pressure?: number } }[];
  stars: {
    naturalId: string;
    systemId: string;
    position: { x: number; y: number; z: number };
    connections: string[];
  }[];
  gateways: Gateway[];
  gatewayConnections: { fromGatewayId?: string; toGatewayId?: string }[];
  gatewayEndpoints: Record<string, FlightEndpoint>;
}

type Vector = { x: number; y: number; z: number };
export interface FormulaSegment {
  type:
    | 'TAKE_OFF'
    | 'LANDING'
    | 'TRANSIT'
    | 'DEPARTURE'
    | 'APPROACH'
    | 'CHARGE'
    | 'JUMP'
    | 'LOCK'
    | 'JUMP_GATEWAY'
    | 'DECAY';
  seconds: number;
  stlFuel: number;
  ftlFuel: number;
}

// 「输入不全」专用错误：只有这类错误才算 inputIncomplete。
// 调用方（formula-plan）据此区分「缺数据」与「代码炸了」——编程错误若也伪装成缺输入，
// SFC 会静默跳过滑块、FLEET 会标缺，真正的 bug 就永远看不见。
export class FlightInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlightInputError';
  }
}

export class FlightFuelError extends FlightInputError {}

function requireInput(ok: boolean, message: string): asserts ok {
  if (!ok) {
    throw new FlightInputError(message);
  }
}

function requireFuel(ok: boolean, message: string) {
  if (!ok) {
    throw new FlightFuelError(message);
  }
}

// 同一个天体的两次快照（起点/终点 vs 网关母星）——网关母星与端点重合时不需要 STL 转移。
function sameBody(a: FlightEndpoint | undefined, b: FlightEndpoint | undefined) {
  return a?.naturalId !== undefined && a.naturalId === b?.naturalId;
}

function elements(endpoint: FlightEndpoint) {
  const { orbit, parentMassKg } = endpoint;
  requireInput(
    orbit !== undefined && parentMassKg !== undefined && parentMassKg > 0,
    `缺少 ${endpoint.naturalId ?? '天体'} 的轨道或恒星质量`,
  );
  requireInput(
    Number.isFinite(orbit.semiMajorAxis) &&
      Number.isFinite(orbit.eccentricity) &&
      Number.isFinite(orbit.inclination) &&
      Number.isFinite(orbit.rightAscension) &&
      Number.isFinite(orbit.periapsis) &&
      Number.isFinite(orbit.mass) &&
      orbit.semiMajorAxis > 0 &&
      orbit.eccentricity >= 0 &&
      orbit.eccentricity < 1,
    '轨道参数无效',
  );
  return { orbit, mass: parentMassKg + orbit.mass };
}

export type GatewayLeg = {
  from: string;
  to: string;
  gate: { a: Gateway; b: Gateway };
};

export function buildGatewayLegs(
  bp: FlightBlueprint,
  input: Pick<FlightInputs, 'gateways' | 'gatewayConnections'>,
): GatewayLeg[] {
  const gates = new Map(input.gateways.filter(x => x.operational).map(x => [x.naturalId, x]));
  return input.gatewayConnections.flatMap(x => {
    const a = gates.get(x.fromGatewayId ?? '');
    const b = gates.get(x.toGatewayId ?? '');
    if (a === undefined || b === undefined) {
      return [];
    }
    return [
      { a, b },
      { a: b, b: a },
    ]
      .filter(pair => bp.performance.totalVolume <= (pair.a.maxShipVolume ?? 6000))
      .map(gate => ({ from: gate.a.systemId, to: gate.b.systemId, gate }));
  });
}

export function selectFormulaRoute(
  q: FlightRequest,
  bp: FlightBlueprint,
  input: FlightInputs,
  precomputedGatewayLegs?: readonly GatewayLeg[],
) {
  const [from, to] = input.orbit.endpoints;
  requireInput(from?.systemId !== undefined && to?.systemId !== undefined, '缺少起终点星系');
  const legs = q.preferences.useGateways
    ? [...(precomputedGatewayLegs ?? buildGatewayLegs(bp, input))]
    : [];
  const route = findFlightRoute(
    input.stars,
    legs,
    from.systemId,
    to.systemId,
    q.preferences.ftlPreference,
  );
  requireInput(route !== undefined, '星图中没有可达航线，请刷新原生星图或检查网关连接');
  return route;
}

function gatewayLegsFor(q: FlightRequest, bp: FlightBlueprint, input: FlightInputs) {
  if (!q.preferences.useGateways) {
    return [];
  }
  return buildGatewayLegs(bp, input);
}

// 诊断用：**不加**端点约束时，星图上是否存在含网关段的路线。
// 用于在「勾了网关却按自然跃迁算」时告诉玩家原因（缺数据 / 只有不支持的形状 / 不需要网关）。
export function gatewayRouteAvailable(q: FlightRequest, bp: FlightBlueprint, input: FlightInputs) {
  const [from, to] = input.orbit.endpoints;
  if (from?.systemId === undefined || to?.systemId === undefined) {
    return false;
  }
  try {
    const route = findFlightRoute(
      input.stars,
      gatewayLegsFor(q, bp, input),
      from.systemId,
      to.systemId,
      q.preferences.ftlPreference,
    );
    return route?.some(leg => leg.gate !== undefined) === true;
  } catch {
    // 纯诊断用，不能因为它把整次计算弄挂。
    return false;
  }
}

export interface CrossSystemFuelContext {
  stlFuel: number;
  surfaceFuel: number;
  fixedFuel: number;
  isDestStation: boolean;
  targetMinimum: number;
  targetCircularMinimum: number;
  gatewayFirst: boolean;
  gatewayLast: boolean;
  mixed: boolean;
  noFirstTransfer: boolean;
  noLastTransfer: boolean;
  gateStartMinimum: number;
  mixedCount: number;
  targetSpeed: number;
  fuelSaving: boolean;
  flow: number;
}

function computeCrossSystemFuels(ctx: CrossSystemFuelContext, tier: number) {
  const base = ((ctx.stlFuel - ctx.surfaceFuel) * tier) / 2;
  let departureFuel = departureTransferFuel(ctx.stlFuel, ctx.surfaceFuel, ctx.targetMinimum, tier);
  let approachFuel = ctx.isDestStation
    ? Math.ceil(base + ctx.targetMinimum * (1 - 0.75 * tier)) - 1
    : approachTransferFuel(ctx.stlFuel, ctx.surfaceFuel, tier, ctx.targetCircularMinimum);
  let firstFuel = 0;
  let lastFuel = 0;
  if (ctx.gatewayFirst && ctx.gatewayLast && !ctx.mixed) {
    [firstFuel, lastFuel] = stationGatewayFuelBudget(
      ctx.stlFuel,
      ctx.fixedFuel,
      ctx.noFirstTransfer ? 0 : ctx.gateStartMinimum,
      ctx.noLastTransfer ? 0 : ctx.targetMinimum,
      tier,
      Number(!ctx.noFirstTransfer) + Number(!ctx.noLastTransfer),
    );
  } else if (ctx.mixed) {
    const mixedBase =
      ((ctx.stlFuel - ctx.surfaceFuel - ctx.fixedFuel - 15) * tier) / ctx.mixedCount;
    departureFuel = Math.floor(mixedBase + 1.25);
    approachFuel = Math.floor(mixedBase + 4.5 + 0.1 * ctx.targetSpeed * (1 - tier));
    firstFuel = lastFuel = Math.floor(mixedBase + 6);
    if (ctx.gatewayFirst && !ctx.gatewayLast) {
      const share = tier / ctx.mixedCount;
      const stationReserve = ctx.gateStartMinimum * (1 - share / 2);
      firstFuel = Math.floor(mixedBase + stationReserve + 1e-10);
      approachFuel = Math.floor(
        mixedBase +
          stationReserve -
          (ctx.gateStartMinimum - ctx.targetMinimum) * (1 - share) +
          1e-10,
      );
    } else if (ctx.fuelSaving) {
      const flowRatio = ctx.flow / 0.015;
      approachFuel = Math.floor(mixedBase + (4.5 + 0.1 * ctx.targetSpeed * (1 - tier)) * flowRatio);
      lastFuel = Math.floor(mixedBase + 6 * flowRatio);
    }
    if (ctx.noFirstTransfer) {
      firstFuel = 0;
    }
    if (ctx.noLastTransfer) {
      lastFuel = 0;
    }
  }
  return { departureFuel, approachFuel, firstFuel, lastFuel };
}

export interface FormulaBatchShipCache {
  flow: number;
  fuelSaving: boolean;
  power?: number;
  acceleration: number;
  condMult: number;
  surfaceCache: Map<string, { seconds: number; fuel: number }>;
  circularMinCache: Map<string, number>;
}

export interface FormulaFlightPrecomputed {
  route: ReturnType<typeof selectFormulaRoute>;
  starPositions?: ReadonlyMap<string, Vector>;
  gatewayAvailable?: boolean;
  minimumCache?: Map<string, number>;
  vectorCache?: Map<string, Vector & { length: number }>;
  departureDistanceCache?: Map<string, number>;
  batchCache?: FormulaBatchShipCache;
}

// Consumes preflight inputs only. A missing mission UUID uses the parking-altitude midpoint.
export function predictFormulaFlight(
  q: FlightRequest,
  bp: FlightBlueprint,
  input: FlightInputs,
  timeMs: number,
  precomputed?: FormulaFlightPrecomputed,
) {
  const p = bp.performance;
  requireInput(Number.isFinite(timeMs), '出发时间无效');
  requireInput(
    Number.isFinite(q.payload) &&
      q.payload >= 0 &&
      Number.isFinite(q.condition) &&
      q.condition >= 0 &&
      q.condition <= 1,
    '载重须非负，船况须在 0–1 之间',
  );
  requireInput(
    Number.isFinite(p.storeCapacityWeight) && q.payload <= p.storeCapacityWeight,
    '载重超过蓝图货舱容量',
  );
  requireInput(
    Number.isFinite(q.stlFuel) &&
      q.stlFuel >= 0 &&
      q.stlFuel <= p.stlFuelCapacity &&
      Number.isFinite(q.ftlFuel) &&
      q.ftlFuel >= 0 &&
      q.ftlFuel <= p.ftlFuelCapacity,
    '出发余油须在 0 与蓝图罐容量之间',
  );
  requireInput(
    Number.isFinite(q.fuelUsageFactor) && q.fuelUsageFactor >= 0.05 && q.fuelUsageFactor <= 1,
    'STL 档位须在 0.05–1 之间',
  );
  requireInput(
    p.ftlFuelMaterial?.weight >= 0 && p.operatingEmptyMass > 0,
    '蓝图缺少整备质量或 FTL 燃料重量',
  );
  const engine = bp.selections.find(x => x.type === 'STL_ENGINE' && x.amount > 0);
  const flow = engine?.modifiers.find(x => x.type === 'STL_USAGE')?.value;
  const a = stlAcceleration(p, q);
  requireInput(
    flow !== undefined && flow > 0 && Number.isFinite(a) && a > 0,
    '蓝图缺少有效 STL 流量或加速度',
  );
  const orbit = input.orbit;
  requireInput(
    orbit.endpoints.length === 2 && orbit.motionFactor > 0 && orbit.simulationIntervalS > 0,
    '缺少起终点轨道或世界时钟参数',
  );
  const [origin, destination] = orbit.endpoints;
  elements(origin);
  elements(destination);
  const kind = (address: string) => address.split('|')[1]?.split(',')[0];
  requireInput(
    ['PLA', 'STA'].includes(kind(q.origin)) && ['PLA', 'STA'].includes(kind(q.destination)),
    '请选择具体行星或空间站',
  );
  requireInput(q.origin !== q.destination, '起点和终点必须不同');
  const takesOff = kind(q.origin) === 'PLA';
  const lands = kind(q.destination) === 'PLA' && q.landing;
  const estimatedLanding = lands && !q.missionId;
  const surface = (takeoff: boolean) => {
    const env = input.environment[takeoff ? 0 : 1]?.env;
    requireInput(
      env !== undefined &&
        env.radiusKm > 0 &&
        env.pressure !== undefined &&
        Number.isFinite(env.pressure) &&
        env.pressure >= 0,
      '缺少起降行星半径或气压',
    );
    const ratio = !takeoff && q.missionId ? missionParkingAltitudeRatio(q.missionId) : 0.15;
    const distance = takeoff
      ? env.radiusKm * stlTakeoffDistanceRatio(env.pressure)
      : stlLandingDistanceKm(env.radiusKm * ratio, env.pressure);
    return stlSurfaceFlight(distance, a, flow);
  };
  const up = takesOff ? surface(true) : { seconds: 0, fuel: 0 };
  const down = lands ? surface(false) : { seconds: 0, fuel: 0 };
  const surfaceFuel = up.fuel + down.fuel;
  requireFuel(q.stlFuel >= surfaceFuel, `STL 余油不足以覆盖起降耗油（${surfaceFuel} u）`);
  const route = precomputed?.route ?? selectFormulaRoute(q, bp, input);
  const hasNatural = route.some(x => x.gate === undefined);
  let mixedNeedsBlindTest = false;
  let mixedUnsampled = false;
  const power = bp.selections
    .find(x => x.type === 'FTL_REACTOR' && x.amount > 0)
    ?.modifiers.find(x => x.type === 'FTL_POWER')?.value;
  if (hasNatural) {
    requireInput(
      power !== undefined &&
        power > 0 &&
        p.ftlMaxSpeed > 0 &&
        p.minReactorUsage >= 0 &&
        p.minReactorUsage < 1 &&
        p.emitterChargeTime >= 0 &&
        p.maxOverchargeTime >= 0,
      '蓝图缺少有效 FTL 性能',
    );
    requireInput(
      Number.isFinite(q.reactorUsageFactor) &&
        q.reactorUsageFactor >= p.minReactorUsage &&
        q.reactorUsageFactor <= 1,
      `反应堆档位须在 ${p.minReactorUsage}–1 之间`,
    );
  }
  const position = (endpoint: FlightEndpoint, at: number) => {
    const { orbit: el, mass } = elements(endpoint);
    return predictWithGameModel(el, mass, at, orbit.motionFactor, orbit.simulationIntervalS);
  };
  const minimum = (endpoint: FlightEndpoint, circular = false) => {
    const cache = precomputed?.minimumCache;
    if (cache !== undefined) {
      const key = circular ? `${endpoint.naturalId}:1` : `${endpoint.naturalId}:0:${timeMs}`;
      const hit = cache.get(key);
      if (hit !== undefined) {
        return hit;
      }
      const { orbit: el, mass } = elements(endpoint);
      const speed = circular
        ? gameCircularOrbitSpeedKmS(el, mass, orbit.motionFactor, orbit.simulationIntervalS)
        : gameOrbitalSpeedKmS(el, mass, timeMs, orbit.motionFactor, orbit.simulationIntervalS);
      const value = stlMinimumTransferFuel(speed, a, flow);
      cache.set(key, value);
      return value;
    }
    const { orbit: el, mass } = elements(endpoint);
    const speed = circular
      ? gameCircularOrbitSpeedKmS(el, mass, orbit.motionFactor, orbit.simulationIntervalS)
      : gameOrbitalSpeedKmS(el, mass, timeMs, orbit.motionFactor, orbit.simulationIntervalS);
    return stlMinimumTransferFuel(speed, a, flow);
  };
  const fromPoint = (
    from: Vector,
    to: FlightEndpoint,
    at: number,
    fuel: number,
    initialTime = 0,
  ) => {
    requireFuel(fuel > 0, 'STL 余油不足以分配转移段');
    return resolveStlTransferTime(
      seconds => ellipseBetween(from, position(to, at + seconds * 1000)).length,
      at,
      fuel,
      a,
      flow,
      initialTime,
    );
  };
  const transfer = (
    from: FlightEndpoint,
    to: FlightEndpoint,
    at: number,
    fuel: number,
    initialTime = 0,
  ) => fromPoint(position(from, at), to, at, fuel, initialTime);
  const segments: FormulaSegment[] = [];
  const totals = { seconds: 0, stlFuel: 0, ftlFuel: 0 };
  const append = (type: FormulaSegment['type'], seconds: number, stlFuel = 0, ftlFuel = 0) => {
    requireInput(
      [seconds, stlFuel, ftlFuel].every(x => Number.isFinite(x) && x >= 0),
      '公式无法计算此航线',
    );
    segments.push({ type, seconds, stlFuel, ftlFuel });
    totals.seconds += seconds;
    totals.stlFuel += stlFuel;
    totals.ftlFuel += ftlFuel;
  };
  const now = () => timeMs + totals.seconds * 1000;
  if (takesOff) {
    append('TAKE_OFF', up.seconds, up.fuel);
  }
  if (route.length === 0) {
    const sameSystem = predictSameSystemStlFlight(
      {
        departureTimeMs: timeMs,
        departureFuel: q.stlFuel,
        tier: q.fuelUsageFactor,
        minimumTransferFuel: minimum(destination),
        takeoff: up,
        landing: down,
      },
      (at, fuel) => transfer(origin, destination, at, fuel),
    );
    append('TRANSIT', sameSystem.transfer.seconds, sameSystem.transfer.fuel);
  } else {
    const blocks: {
      gateway: boolean;
      legs: typeof route;
      start?: FlightEndpoint;
      end?: FlightEndpoint;
    }[] = [];
    for (const leg of route) {
      const gateway = leg.gate !== undefined;
      if (blocks.at(-1)?.gateway !== gateway) {
        blocks.push({ gateway, legs: [] });
      }
      blocks.at(-1)!.legs.push(leg);
    }
    const gatewayFirst = blocks[0].gateway;
    const gatewayLast = blocks.at(-1)!.gateway;
    const mixed = blocks.length > 1;
    const fuelSaving = engine?.option === 'STL_ENGINE_FUEL_SAVING';
    if (mixed) {
      // 有原生试飞样本的形状只有两种两段（自然—网关、网关—自然）和一段三段（自然—网关—自然）。
      // 其余交替形状沿用同一套「按长段数均分预算」的算法，但标为外推值让玩家核对。
      const sampled =
        (blocks.length === 2 && (gatewayFirst ? lands : takesOff)) ||
        (blocks.length === 3 && !gatewayFirst && !gatewayLast && takesOff && lands);
      mixedUnsampled = !sampled || (fuelSaving && blocks.length > 2);
      mixedNeedsBlindTest = !gatewayFirst;
    }
    let fixedFuel = 0;
    for (const block of blocks.filter(x => x.gateway)) {
      const gates = block.legs.map(x => x.gate!);
      requireInput(
        gates
          .slice(1)
          .every((x, i) => x.a.planetId !== undefined && x.a.planetId === gates[i].b.planetId),
        '暂不支持跨行星网关接驳',
      );
      block.start = input.gatewayEndpoints[gates[0].a.naturalId];
      block.end = input.gatewayEndpoints[gates.at(-1)!.b.naturalId];
      requireInput(block.start !== undefined && block.end !== undefined, '缺少网关行星轨道');
      elements(block.start);
      elements(block.end);
      fixedFuel += gates.length * 10 + (gates.length + 1) * 15;
    }
    const noFirstTransfer = gatewayFirst && sameBody(origin, blocks[0].start);
    const noLastTransfer = gatewayLast && sameBody(blocks.at(-1)!.end, destination);
    const targetMinimum = minimum(destination);
    const target = elements(destination);
    const fuelContext: CrossSystemFuelContext = {
      stlFuel: q.stlFuel,
      surfaceFuel,
      fixedFuel,
      isDestStation: kind(q.destination) === 'STA',
      targetMinimum,
      targetCircularMinimum: kind(q.destination) === 'STA' ? 0 : minimum(destination, true),
      gatewayFirst,
      gatewayLast,
      mixed,
      noFirstTransfer,
      noLastTransfer,
      gateStartMinimum: gatewayFirst ? minimum(blocks[0].start!) : 0,
      mixedCount:
        Number(gatewayFirst) + Number(gatewayLast) + 2 * blocks.filter(x => !x.gateway).length,
      targetSpeed: mixed
        ? Math.sqrt((6.67384e-11 * destination.parentMassKg!) / target.orbit.semiMajorAxis) / 1000
        : 0,
      fuelSaving,
      flow,
    };
    const { departureFuel, approachFuel, firstFuel, lastFuel } = computeCrossSystemFuels(
      fuelContext,
      q.fuelUsageFactor,
    );
    const stars =
      precomputed?.starPositions ?? new Map(input.stars.map(x => [x.naturalId, x.position]));
    const vector = (from: string, to: string) => {
      const cache = precomputed?.vectorCache;
      if (cache !== undefined) {
        const key = `${from}>${to}`;
        const hit = cache.get(key);
        if (hit !== undefined) {
          return hit;
        }
        const u = stars.get(from);
        const v = stars.get(to);
        requireInput(u !== undefined && v !== undefined, '星图缺少跃迁端点坐标');
        const length = Math.hypot(v.x - u.x, v.y - u.y, v.z - u.z);
        requireInput(length > 0 && Number.isFinite(length), '跃迁距离无效');
        const res = {
          x: (v.x - u.x) / length,
          y: (v.y - u.y) / length,
          z: (v.z - u.z) / length,
          length,
        };
        cache.set(key, res);
        return res;
      }
      const u = stars.get(from);
      const v = stars.get(to);
      requireInput(u !== undefined && v !== undefined, '星图缺少跃迁端点坐标');
      const length = Math.hypot(v.x - u.x, v.y - u.y, v.z - u.z);
      requireInput(length > 0 && Number.isFinite(length), '跃迁距离无效');
      return { x: (v.x - u.x) / length, y: (v.y - u.y) / length, z: (v.z - u.z) / length, length };
    };
    const offset = (point: Vector, dir: Vector, sign: number, station: boolean) => {
      const d = sign * (station ? 22_439_680.5 : 74_798_935);
      return { x: point.x + d * dir.x, y: point.y + d * dir.y, z: point.z + d * dir.z };
    };
    for (const [index, block] of blocks.entries()) {
      const first = index === 0;
      const last = index === blocks.length - 1;
      if (block.gateway) {
        if (first && !noFirstTransfer) {
          append('TRANSIT', transfer(origin, block.start!, now(), firstFuel).seconds, firstFuel);
        }
        for (const leg of block.legs) {
          append('TRANSIT', 10, 15);
          append('LOCK', 600, 5);
          append(
            'JUMP_GATEWAY',
            Math.floor((vector(leg.from, leg.to).length / 12) * 1_200_000) / 1000,
          );
          append('DECAY', 600, 5);
        }
        append('TRANSIT', 10, 15);
        if (last && !noLastTransfer) {
          append('TRANSIT', transfer(block.end!, destination, now(), lastFuel).seconds, lastFuel);
        }
        continue;
      }
      const from = first ? origin : blocks[index - 1].end!;
      const to = last ? destination : blocks[index + 1].start!;
      const vectors = block.legs.map(x => vector(x.from, x.to));
      const atNow = now();
      // Only the first block's departure time (timeMs + takeoff) is invariant across fuel/reactor tiers.
      const depCache = first ? precomputed?.departureDistanceCache : undefined;
      const depKey =
        depCache !== undefined
          ? `${from.naturalId}:${block.legs[0]!.to}:${kind(q.origin) === 'STA' ? 1 : 0}:${atNow}`
          : undefined;
      let distance = depKey !== undefined ? depCache!.get(depKey) : undefined;
      if (distance === undefined) {
        const point = position(from, atNow);
        distance = ellipseBetween(
          point,
          offset(point, vectors[0], 1, first && kind(q.origin) === 'STA'),
        ).length;
        if (depKey !== undefined) {
          depCache!.set(depKey, distance);
        }
      }
      const burn = Math.min(departureFuel, stlSaturationFuel(distance, a, flow));
      requireFuel(burn > 0 && approachFuel > 0, 'STL 余油不足以分配离港与进近段');
      const speed =
        naturalJumpSpeed(p.ftlMaxSpeed, p.minReactorUsage, q.reactorUsageFactor) *
        flightConditionMultiplier(q.condition);
      for (const [i, v] of vectors.entries()) {
        const fuel = naturalJumpFuel(v.length / 12, power!, q.reactorUsageFactor);
        if (i === 0) {
          append('DEPARTURE', stlTransferSeconds(distance, burn, a, flow), burn, fuel);
        } else {
          append(
            'CHARGE',
            naturalChargeSeconds(p.emitterChargeTime, p.maxOverchargeTime, q.reactorUsageFactor),
            0,
            fuel,
          );
        }
        append('JUMP', Math.floor(v.length / 12 / speed));
      }
      const start = offset(
        position(to, now()),
        vectors.at(-1)!,
        -1,
        last && kind(q.destination) === 'STA',
      );
      append('APPROACH', fromPoint(start, to, now(), approachFuel).seconds, approachFuel);
    }
  }
  if (lands) {
    append('LANDING', down.seconds, down.fuel);
  }
  const stlShortage = Math.max(0, totals.stlFuel - q.stlFuel);
  const ftlShortage = Math.max(0, totals.ftlFuel - q.ftlFuel);
  const warnings: string[] = [];
  if (q.preferences.useGateways && !route.some(x => x.gate !== undefined)) {
    // 勾了网关却按纯自然跃迁算：把原因说出来，别让玩家以为网关生效了。
    warnings.push(
      input.gatewayConnections.length === 0
        ? `已勾选网关，但本地没有网关连接数据（网关实体 ${input.gateways.length} 个）：请点 FTC 面板的「网关」按钮获取网关快照后重试`
        : (precomputed?.gatewayAvailable ?? gatewayRouteAvailable(q, bp, input))
          ? '已勾选网关，但按当前跃迁偏好（最少跳数/最短 FTL）自然航线更优，所以没走网关'
          : '已勾选网关，但此航线按当前偏好不需要网关；当前按纯自然跃迁计算',
    );
  }
  const endpointGateway =
    (route[0]?.gate !== undefined && kind(q.origin) === 'PLA') ||
    (route.at(-1)?.gate !== undefined && kind(q.destination) === 'PLA');
  if (endpointGateway) {
    warnings.push(
      '网关段位于航线首/末段且端点是行星：该形状只有单条原生样本核对过，请按原生计划确认。',
    );
  }
  if (estimatedLanding) {
    warnings.push('着陆任务尚未确定，按停泊高度中值估算。实际着陆用时和耗油会随任务变化。');
  }
  if (mixedNeedsBlindTest) {
    warnings.push('此混合路径已通过现有数据回放，独立盲测尚未完成，请按原生计划确认。');
  }
  if (mixedUnsampled) {
    warnings.push('此混合航线形状没有原生试飞样本：燃料与时长按同类航段外推，请按原生计划确认。');
  }
  if (
    hasNatural &&
    engine?.option === 'STL_ENGINE_HYPERTHRUST' &&
    !q.landing &&
    q.fuelUsageFactor <= 0.1
  ) {
    warnings.push('超推力低档入轨存在进近偏差，建议核对原生计划。');
  }
  return {
    ...totals,
    segments,
    route,
    reactorRelevant: hasNatural,
    estimatedLanding,
    extrapolatedRoute: mixedUnsampled,
    warnings,
    stlShortage,
    ftlShortage,
    feasible: stlShortage === 0 && ftlShortage === 0,
    stlRemaining: q.stlFuel - totals.stlFuel,
    ftlRemaining: q.ftlFuel - totals.ftlFuel,
    arrivalTimeMs: timeMs + totals.seconds * 1000,
  };
}

export type FormulaFlight = ReturnType<typeof predictFormulaFlight>;

export interface FastStlPoint {
  fuel: number;
  stlSeconds: number;
  stlFuel: number;
  feasible: boolean;
}

export interface FastFtlPoint {
  reactor: number;
  ftlSeconds: number;
  ftlFuel: number;
  feasible: boolean;
}

export interface FastFlightModel {
  route: ReturnType<typeof selectFormulaRoute>;
  hasNatural: boolean;
  timeDependent: boolean;
  minReactor: number;
  minPossibleHours: number;
  evalStl: (tier: number) => FastStlPoint | undefined;
  evalFtl: (reactor: number) => FastFtlPoint;
  exactSecondsAt: (fuel: number, reactor: number) => number;
}

export interface CompiledFastFlightPair {
  route: ReturnType<typeof selectFormulaRoute>;
  hasNatural: boolean;
  usedGateway: boolean;
  timeDependent: boolean;
  minReactor: number;
  minPossibleHours: number;
  // Adaptive time-bucket width (ms) derived from the fastest moving transfer body's angular speed.
  bucketMs: number;
  evalFtl: (reactor: number) => FastFtlPoint;
  atTime: (timeMs: number) => FastFlightModel;
}

const GAME_G_CONST = 6.67384e-11;

function bodyAngularSpeedRadPerMs(
  endpoint: FlightEndpoint,
  motionFactor: number,
  simulationIntervalS: number,
): number {
  const { orbit, mass } = elements(endpoint);
  const a = orbit.semiMajorAxis;
  const n = Math.sqrt((GAME_G_CONST * mass) / (a * a * a));
  return (n * motionFactor * (simulationIntervalS / 86400)) / 1000;
}

function adaptiveBucketMs(
  maxOmegaRadPerMs: number,
  targetDeg: number,
  minMs: number,
  maxMs: number,
): number {
  if (!(maxOmegaRadPerMs > 0) || !Number.isFinite(maxOmegaRadPerMs)) {
    return minMs;
  }
  const targetRad = (targetDeg * Math.PI) / 180;
  const raw = targetRad / maxOmegaRadPerMs;
  return Math.max(minMs, Math.min(maxMs, Math.round(raw)));
}

interface SegmentInterp {
  loLen: number;
  hiLen: number;
  effLo: number;
  effHi: number;
  invHi: number;
  invSpan: number;
  satFuel: number;
  constant: boolean;
}

function makeSegmentInterp(
  loFuel: number,
  loLen: number,
  hiFuel: number,
  hiLen: number,
  a: number,
  flow: number,
): SegmentInterp {
  const satFuel = stlSaturationFuel(hiLen, a, flow);
  const effHi = Math.min(hiFuel, satFuel);
  const effLo = Math.min(loFuel, satFuel);
  const constant = effHi <= effLo || loLen === hiLen;
  const invHi = constant ? 0 : 1 / effHi;
  const invSpan = constant ? 1 : 1 / effLo - invHi;
  return { loLen, hiLen, effLo, effHi, invHi, invSpan, satFuel, constant };
}

function sampleSegmentInterp(seg: SegmentInterp, fuel: number): number {
  if (seg.constant) {
    return seg.hiLen;
  }
  const effFuel = fuel < seg.satFuel ? fuel : seg.satFuel;
  if (effFuel <= seg.effLo) {
    return seg.loLen;
  }
  if (effFuel >= seg.effHi) {
    return seg.hiLen;
  }
  const t = (1 / effFuel - seg.invHi) / seg.invSpan;
  return seg.hiLen + (seg.loLen - seg.hiLen) * t;
}

// Compiles the time-invariant structure of a directed leg (route blocks, fuel context, FTL curve,
// adaptive orbital bucket) once per pair so repeated timestamp evaluations only re-solve moving
// orbital transfers.
export function compileFastFlightPair(
  q: FlightRequest,
  bp: FlightBlueprint,
  input: FlightInputs,
  precomputed?: FormulaFlightPrecomputed,
): CompiledFastFlightPair {
  const p = bp.performance;
  const batchCache = precomputed?.batchCache;
  let flow: number;
  let fuelSaving: boolean;
  let a: number;
  let power: number | undefined;
  let condMult: number;

  if (batchCache !== undefined) {
    flow = batchCache.flow;
    fuelSaving = batchCache.fuelSaving;
    a = batchCache.acceleration;
    power = batchCache.power;
    condMult = batchCache.condMult;
  } else {
    requireInput(
      Number.isFinite(q.payload) &&
        q.payload >= 0 &&
        Number.isFinite(q.condition) &&
        q.condition >= 0 &&
        q.condition <= 1,
      '载重须非负，船况须在 0–1 之间',
    );
    requireInput(
      Number.isFinite(p.storeCapacityWeight) && q.payload <= p.storeCapacityWeight,
      '载重超过蓝图货舱容量',
    );
    requireInput(
      Number.isFinite(q.stlFuel) &&
        q.stlFuel >= 0 &&
        q.stlFuel <= p.stlFuelCapacity &&
        Number.isFinite(q.ftlFuel) &&
        q.ftlFuel >= 0 &&
        q.ftlFuel <= p.ftlFuelCapacity,
      '出发余油须在 0 与蓝图罐容量之间',
    );
    requireInput(
      p.ftlFuelMaterial?.weight >= 0 && p.operatingEmptyMass > 0,
      '蓝图缺少整备质量或 FTL 燃料重量',
    );
    const engine = bp.selections.find(x => x.type === 'STL_ENGINE' && x.amount > 0);
    const foundFlow = engine?.modifiers.find(x => x.type === 'STL_USAGE')?.value;
    fuelSaving = engine?.option === 'STL_ENGINE_FUEL_SAVING';
    a = stlAcceleration(p, q);
    requireInput(
      foundFlow !== undefined && foundFlow > 0 && Number.isFinite(a) && a > 0,
      '蓝图缺少有效 STL 流量或加速度',
    );
    flow = foundFlow;
    power = bp.selections
      .find(x => x.type === 'FTL_REACTOR' && x.amount > 0)
      ?.modifiers.find(x => x.type === 'FTL_POWER')?.value;
    condMult = flightConditionMultiplier(q.condition);
  }

  const orbit = input.orbit;
  requireInput(
    orbit.endpoints.length === 2 && orbit.motionFactor > 0 && orbit.simulationIntervalS > 0,
    '缺少起终点轨道或世界时钟参数',
  );
  const [origin, destination] = orbit.endpoints;
  elements(origin);
  elements(destination);
  const kind = (address: string) => address.split('|')[1]?.split(',')[0];
  requireInput(
    ['PLA', 'STA'].includes(kind(q.origin)) && ['PLA', 'STA'].includes(kind(q.destination)),
    '请选择具体行星或空间站',
  );
  requireInput(q.origin !== q.destination, '起点和终点必须不同');
  const takesOff = kind(q.origin) === 'PLA';
  const lands = kind(q.destination) === 'PLA' && q.landing;
  const surface = (takeoff: boolean) => {
    const epId = takeoff ? origin.naturalId : destination.naturalId;
    const sCache = batchCache !== undefined && !q.missionId ? batchCache.surfaceCache : undefined;
    const sKey =
      sCache !== undefined && epId !== undefined ? `${epId}:${takeoff ? 1 : 0}` : undefined;
    if (sKey !== undefined) {
      const hit = sCache!.get(sKey);
      if (hit !== undefined) {
        return hit;
      }
    }
    const env = input.environment[takeoff ? 0 : 1]?.env;
    requireInput(
      env !== undefined &&
        env.radiusKm > 0 &&
        env.pressure !== undefined &&
        Number.isFinite(env.pressure) &&
        env.pressure >= 0,
      '缺少起降行星半径或气压',
    );
    const ratio = !takeoff && q.missionId ? missionParkingAltitudeRatio(q.missionId) : 0.15;
    const distance = takeoff
      ? env.radiusKm * stlTakeoffDistanceRatio(env.pressure)
      : stlLandingDistanceKm(env.radiusKm * ratio, env.pressure);
    const res = stlSurfaceFlight(distance, a, flow);
    if (sKey !== undefined) {
      sCache!.set(sKey, res);
    }
    return res;
  };
  const up = takesOff ? surface(true) : { seconds: 0, fuel: 0 };
  const down = lands ? surface(false) : { seconds: 0, fuel: 0 };
  const surfaceFuel = up.fuel + down.fuel;
  requireFuel(q.stlFuel >= surfaceFuel, `STL 余油不足以覆盖起降耗油（${surfaceFuel} u）`);

  const route = precomputed?.route ?? selectFormulaRoute(q, bp, input);
  const hasNatural = route.some(x => x.gate === undefined);
  const usedGateway = route.some(x => x.gate !== undefined);
  if (hasNatural) {
    requireInput(
      power !== undefined &&
        power > 0 &&
        p.ftlMaxSpeed > 0 &&
        p.minReactorUsage >= 0 &&
        p.minReactorUsage < 1 &&
        p.emitterChargeTime >= 0 &&
        p.maxOverchargeTime >= 0,
      '蓝图缺少有效 FTL 性能',
    );
  }

  const position = (endpoint: FlightEndpoint, at: number) => {
    const { orbit: el, mass } = elements(endpoint);
    return predictWithGameModel(el, mass, at, orbit.motionFactor, orbit.simulationIntervalS);
  };
  const circularMin = (endpoint: FlightEndpoint) => {
    if (batchCache !== undefined && endpoint.naturalId !== undefined) {
      const hit = batchCache.circularMinCache.get(endpoint.naturalId);
      if (hit !== undefined) {
        return hit;
      }
      const { orbit: el, mass } = elements(endpoint);
      const speed = gameCircularOrbitSpeedKmS(
        el,
        mass,
        orbit.motionFactor,
        orbit.simulationIntervalS,
      );
      const value = stlMinimumTransferFuel(speed, a, flow);
      batchCache.circularMinCache.set(endpoint.naturalId, value);
      return value;
    }
    const { orbit: el, mass } = elements(endpoint);
    const speed = gameCircularOrbitSpeedKmS(
      el,
      mass,
      orbit.motionFactor,
      orbit.simulationIntervalS,
    );
    return stlMinimumTransferFuel(speed, a, flow);
  };
  const orbitalMinAt = (endpoint: FlightEndpoint, timeMs: number) => {
    const { orbit: el, mass } = elements(endpoint);
    const speed = gameOrbitalSpeedKmS(
      el,
      mass,
      timeMs,
      orbit.motionFactor,
      orbit.simulationIntervalS,
    );
    return stlMinimumTransferFuel(speed, a, flow);
  };
  const fromPoint = (
    from: Vector,
    to: FlightEndpoint,
    at: number,
    fuel: number,
    initialTime = 0,
  ) => {
    requireFuel(fuel > 0, 'STL 余油不足以分配转移段');
    return resolveFastStlTransferTime(
      seconds => fastEllipseLength(from, position(to, at + seconds * 1000)),
      at,
      fuel,
      a,
      flow,
      initialTime,
    );
  };
  const transfer = (
    from: FlightEndpoint,
    to: FlightEndpoint,
    at: number,
    fuel: number,
    initialTime = 0,
  ) => fromPoint(position(from, at), to, at, fuel, initialTime);

  const zeroFtl = (reactor: number): FastFtlPoint => ({
    reactor,
    ftlSeconds: 0,
    ftlFuel: 0,
    feasible: true,
  });

  if (route.length === 0) {
    const maxOmega = Math.max(
      bodyAngularSpeedRadPerMs(origin, orbit.motionFactor, orbit.simulationIntervalS),
      bodyAngularSpeedRadPerMs(destination, orbit.motionFactor, orbit.simulationIntervalS),
    );
    const bucketMs = adaptiveBucketMs(maxOmega, 1.5, 600_000, 1_800_000);
    const availableFuel = q.stlFuel - surfaceFuel;
    const minPossibleHours = (up.seconds + down.seconds) / 3600;

    const atTime = (timeMs: number): FastFlightModel => {
      requireInput(Number.isFinite(timeMs), '出发时间无效');
      const targetMinimum = orbitalMinAt(destination, timeMs);
      const refTiers = [0.05, 0.1, 0.25, 0.5, 1];
      let loTier = 0.05;
      let loFuel = 0;
      for (const t of refTiers) {
        const candidate = allocateTransferFuel(targetMinimum, t, availableFuel);
        if (candidate > 0) {
          loTier = t;
          loFuel = candidate;
          break;
        }
      }
      requireFuel(loFuel > 0, 'STL 余油不足以分配转移段');
      const departTransferMs = timeMs + up.seconds * 1000;
      const loTransfer = transfer(origin, destination, departTransferMs, loFuel);
      const hiTier = 0.35;
      const hiFuelCandidate = allocateTransferFuel(targetMinimum, hiTier, availableFuel);
      const hasHi = hiTier > loTier && hiFuelCandidate > loFuel;
      const hiFuel = hasHi ? hiFuelCandidate : loFuel;
      const hiGuess = hasHi ? stlTransferSeconds(loTransfer.length, hiFuel, a, flow) : 0;
      const hiTransfer = hasHi
        ? transfer(origin, destination, departTransferMs, hiFuel, hiGuess)
        : loTransfer;
      const segInterp = makeSegmentInterp(
        loFuel,
        loTransfer.length,
        hiFuel,
        hiTransfer.length,
        a,
        flow,
      );

      const evalStl = (tier: number): FastStlPoint | undefined => {
        const tf = allocateTransferFuel(targetMinimum, tier, availableFuel);
        if (!(tf > 0)) {
          return undefined;
        }
        const stlFuel = surfaceFuel + tf;
        const len = sampleSegmentInterp(segInterp, tf);
        const stlSeconds = up.seconds + stlTransferSeconds(len, tf, a, flow) + down.seconds;
        return { fuel: tier, stlSeconds, stlFuel, feasible: stlFuel <= q.stlFuel };
      };

      const exactSecondsAt = (fuel: number): number => {
        const stl = evalStl(fuel);
        if (stl === undefined) {
          throw new FlightFuelError('STL 余油不足以分配转移段');
        }
        const tf = allocateTransferFuel(targetMinimum, fuel, availableFuel);
        return (
          up.seconds +
          transfer(
            origin,
            destination,
            departTransferMs,
            tf,
            stl.stlSeconds - up.seconds - down.seconds,
          ).seconds +
          down.seconds
        );
      };

      return {
        route,
        hasNatural: false,
        timeDependent: true,
        minReactor: p.minReactorUsage,
        minPossibleHours,
        evalStl,
        evalFtl: zeroFtl,
        exactSecondsAt,
      };
    };

    return {
      route,
      hasNatural: false,
      usedGateway: false,
      timeDependent: true,
      minReactor: p.minReactorUsage,
      minPossibleHours,
      bucketMs,
      evalFtl: zeroFtl,
      atTime,
    };
  }

  // Cross-system route: compile blocks, vectors, fixed gateway seconds, and FTL curve ONCE.
  const blocks: {
    gateway: boolean;
    legs: typeof route;
    start?: FlightEndpoint;
    end?: FlightEndpoint;
  }[] = [];
  for (const leg of route) {
    const gateway = leg.gate !== undefined;
    if (blocks.at(-1)?.gateway !== gateway) {
      blocks.push({ gateway, legs: [] });
    }
    blocks.at(-1)!.legs.push(leg);
  }
  const gatewayFirst = blocks[0].gateway;
  const gatewayLast = blocks.at(-1)!.gateway;
  const mixed = blocks.length > 1;
  let fixedFuel = 0;
  for (const block of blocks) {
    if (!block.gateway) {
      continue;
    }
    const gates = block.legs.map(x => x.gate!);
    requireInput(
      gates
        .slice(1)
        .every((x, i) => x.a.planetId !== undefined && x.a.planetId === gates[i].b.planetId),
      '暂不支持跨行星网关接驳',
    );
    block.start = input.gatewayEndpoints[gates[0].a.naturalId];
    block.end = input.gatewayEndpoints[gates.at(-1)!.b.naturalId];
    requireInput(block.start !== undefined && block.end !== undefined, '缺少网关行星轨道');
    elements(block.start);
    elements(block.end);
    fixedFuel += gates.length * 10 + (gates.length + 1) * 15;
  }

  const noFirstTransfer = gatewayFirst && sameBody(origin, blocks[0].start);
  const noLastTransfer = gatewayLast && sameBody(blocks.at(-1)!.end, destination);
  // Natural-jump departure/approach STL arcs also depend on orbital position relative to the jump vector.
  const hasAnyOrbitalTransfer =
    (gatewayFirst && !noFirstTransfer) || (gatewayLast && !noLastTransfer) || hasNatural;
  const timeDependent = hasAnyOrbitalTransfer;

  let maxMovingOmega = 0;
  if (gatewayFirst && !noFirstTransfer) {
    maxMovingOmega = Math.max(
      maxMovingOmega,
      bodyAngularSpeedRadPerMs(origin, orbit.motionFactor, orbit.simulationIntervalS),
      bodyAngularSpeedRadPerMs(blocks[0].start!, orbit.motionFactor, orbit.simulationIntervalS),
    );
  }
  if (gatewayLast && !noLastTransfer) {
    maxMovingOmega = Math.max(
      maxMovingOmega,
      bodyAngularSpeedRadPerMs(blocks.at(-1)!.end!, orbit.motionFactor, orbit.simulationIntervalS),
      bodyAngularSpeedRadPerMs(destination, orbit.motionFactor, orbit.simulationIntervalS),
    );
  }
  if (hasNatural) {
    for (let index = 0; index < blocks.length; index++) {
      if (blocks[index]!.gateway) {
        continue;
      }
      const from = index === 0 ? origin : blocks[index - 1]!.end!;
      const to = index === blocks.length - 1 ? destination : blocks[index + 1]!.start!;
      maxMovingOmega = Math.max(
        maxMovingOmega,
        bodyAngularSpeedRadPerMs(from, orbit.motionFactor, orbit.simulationIntervalS),
        bodyAngularSpeedRadPerMs(to, orbit.motionFactor, orbit.simulationIntervalS),
      );
    }
  }
  const bucketMs = timeDependent
    ? adaptiveBucketMs(maxMovingOmega, 2.0, 900_000, 5_400_000)
    : Number.MAX_SAFE_INTEGER;

  const isDestStation = kind(q.destination) === 'STA';
  const targetCircularMinimum = isDestStation ? 0 : circularMin(destination);
  const target = elements(destination);
  const mixedCount =
    Number(gatewayFirst) + Number(gatewayLast) + 2 * blocks.filter(x => !x.gateway).length;
  const targetSpeed = mixed
    ? Math.sqrt((GAME_G_CONST * destination.parentMassKg!) / target.orbit.semiMajorAxis) / 1000
    : 0;

  const stars =
    precomputed?.starPositions ?? new Map(input.stars.map(x => [x.naturalId, x.position]));
  const vector = (from: string, to: string) => {
    const cache = precomputed?.vectorCache;
    if (cache !== undefined) {
      const key = `${from}>${to}`;
      const hit = cache.get(key);
      if (hit !== undefined) {
        return hit;
      }
      const u = stars.get(from);
      const v = stars.get(to);
      requireInput(u !== undefined && v !== undefined, '星图缺少跃迁端点坐标');
      const length = Math.hypot(v.x - u.x, v.y - u.y, v.z - u.z);
      requireInput(length > 0 && Number.isFinite(length), '跃迁距离无效');
      const res = {
        x: (v.x - u.x) / length,
        y: (v.y - u.y) / length,
        z: (v.z - u.z) / length,
        length,
      };
      cache.set(key, res);
      return res;
    }
    const u = stars.get(from);
    const v = stars.get(to);
    requireInput(u !== undefined && v !== undefined, '星图缺少跃迁端点坐标');
    const length = Math.hypot(v.x - u.x, v.y - u.y, v.z - u.z);
    requireInput(length > 0 && Number.isFinite(length), '跃迁距离无效');
    return { x: (v.x - u.x) / length, y: (v.y - u.y) / length, z: (v.z - u.z) / length, length };
  };
  const offset = (point: Vector, dir: Vector, sign: number, station: boolean) => {
    const d = sign * (station ? 22_439_680.5 : 74_798_935);
    return { x: point.x + d * dir.x, y: point.y + d * dir.y, z: point.z + d * dir.z };
  };

  let gwFixedSeconds = 0;
  const natJumpDistsPc: number[] = [];
  let natChargeCount = 0;
  const blockMeta: {
    gateway: boolean;
    gwSeconds: number;
    vectors: (Vector & { length: number })[];
  }[] = [];

  for (const block of blocks) {
    if (block.gateway) {
      let gwSeconds = 10;
      for (const leg of block.legs) {
        gwSeconds +=
          10 + 600 + Math.floor((vector(leg.from, leg.to).length / 12) * 1_200_000) / 1000 + 600;
      }
      gwFixedSeconds += gwSeconds;
      blockMeta.push({ gateway: true, gwSeconds, vectors: [] });
    } else {
      const vectors = block.legs.map(x => vector(x.from, x.to));
      natChargeCount += Math.max(0, vectors.length - 1);
      for (const v of vectors) {
        natJumpDistsPc.push(v.length / 12);
      }
      blockMeta.push({ gateway: false, gwSeconds: 0, vectors });
    }
  }

  const lnSpeedRatio = hasNatural
    ? Math.log(p.ftlMaxSpeed / minSpeedPcPerSecond) / (1 - p.minReactorUsage)
    : 0;
  const chargeBase = p.emitterChargeTime + p.maxOverchargeTime;
  const evalFtl = hasNatural
    ? (reactor: number): FastFtlPoint => {
        const speed =
          minSpeedPcPerSecond * Math.exp((reactor - p.minReactorUsage) * lnSpeedRatio) * condMult;
        let ftlSeconds = natChargeCount * chargeBase * reactor;
        let ftlFuel = 0;
        for (let i = 0; i < natJumpDistsPc.length; i++) {
          const distPc = natJumpDistsPc[i]!;
          ftlSeconds += Math.floor(distPc / speed);
          ftlFuel += naturalJumpFuel(distPc, power!, reactor);
        }
        return { reactor, ftlSeconds, ftlFuel, feasible: ftlFuel <= q.ftlFuel };
      }
    : zeroFtl;

  const baseStlSeconds = up.seconds + down.seconds + gwFixedSeconds;
  const baseStlFuel = surfaceFuel + fixedFuel;
  // Sound lower bound over all reactor usages in [minReactorUsage, 1], including Math.floor on each jump.
  // When lnSpeedRatio <= 0, jump speed does not increase with reactor while charge time is non-decreasing,
  // so minReactorUsage minimizes FTL time. Otherwise when there is no charge time, r=1 is exact minimum;
  // else f(r) = A*r + B*exp(-k*r) is convex on [minReactor, 1] and sum(floor(x_i)) >= sum(x_i) - n.
  let minFtlSeconds = 0;
  if (hasNatural) {
    if (lnSpeedRatio <= 0) {
      minFtlSeconds = evalFtl(p.minReactorUsage).ftlSeconds;
    } else {
      const fullFtl = evalFtl(1).ftlSeconds;
      if (natChargeCount === 0 || chargeBase === 0) {
        minFtlSeconds = fullFtl;
      } else {
        const totalJumpPc = natJumpDistsPc.reduce((sum, d) => sum + d, 0);
        const A = natChargeCount * chargeBase;
        const B =
          (totalJumpPc / (minSpeedPcPerSecond * condMult)) *
          Math.exp(p.minReactorUsage * lnSpeedRatio);
        const rOpt = Math.max(
          p.minReactorUsage,
          Math.min(1, Math.log((B * lnSpeedRatio) / A) / lnSpeedRatio),
        );
        const continuousMin = A * rOpt + B * Math.exp(-lnSpeedRatio * rOpt);
        minFtlSeconds = Math.max(0, Math.min(fullFtl, continuousMin - natJumpDistsPc.length));
      }
    }
  }
  const minPossibleHours = (baseStlSeconds + minFtlSeconds) / 3600;
  const refReactor = hasNatural
    ? Math.max(p.minReactorUsage, Math.min(1, 0.5))
    : q.reactorUsageFactor;
  const refSpeed = hasNatural
    ? minSpeedPcPerSecond * Math.exp((refReactor - p.minReactorUsage) * lnSpeedRatio) * condMult
    : 0;
  const refChargeSec = hasNatural ? chargeBase * refReactor : 0;

  const isFuelsValid = (candidate: ReturnType<typeof computeCrossSystemFuels>) => {
    const firstOk = !(gatewayFirst && !noFirstTransfer) || candidate.firstFuel > 0;
    const lastOk = !(gatewayLast && !noLastTransfer) || candidate.lastFuel > 0;
    const natOk = !hasNatural || (candidate.departureFuel > 0 && candidate.approachFuel > 0);
    return firstOk && lastOk && natOk;
  };

  // Cross-timestamp precomputed subset for exactSecondsAt: omits timestamp-dependent caches.
  const exactPrecomputed: FormulaFlightPrecomputed = {
    route,
    starPositions: stars,
    vectorCache: precomputed?.vectorCache,
    batchCache: precomputed?.batchCache,
  };

  const atTime = (timeMs: number): FastFlightModel => {
    requireInput(Number.isFinite(timeMs), '出发时间无效');
    const targetMinimum = orbitalMinAt(destination, timeMs);
    const gateStartMinimum = gatewayFirst ? orbitalMinAt(blocks[0].start!, timeMs) : 0;
    const fuelContext: CrossSystemFuelContext = {
      stlFuel: q.stlFuel,
      surfaceFuel,
      fixedFuel,
      isDestStation,
      targetMinimum,
      targetCircularMinimum,
      gatewayFirst,
      gatewayLast,
      mixed,
      noFirstTransfer,
      noLastTransfer,
      gateStartMinimum,
      mixedCount,
      targetSpeed,
      fuelSaving,
      flow,
    };
    const refTiers = [0.05, 0.1, 0.25, 0.5, 1];
    let loTier = 0.05;
    let loCandidate: ReturnType<typeof computeCrossSystemFuels> | undefined;
    for (const t of refTiers) {
      const candidate = computeCrossSystemFuels(fuelContext, t);
      if (isFuelsValid(candidate)) {
        loTier = t;
        loCandidate = candidate;
        break;
      }
    }
    if (loCandidate === undefined) {
      throw new FlightFuelError('STL 余油不足以分配转移段');
    }
    const loFuels = loCandidate;
    const hiTier = 0.35;
    const hiCandidate =
      hasAnyOrbitalTransfer && hiTier > loTier
        ? computeCrossSystemFuels(fuelContext, hiTier)
        : undefined;
    const hiFuels = hiCandidate !== undefined && isFuelsValid(hiCandidate) ? hiCandidate : loFuels;

    const measurePass = (
      fuels: ReturnType<typeof computeCrossSystemFuels>,
      prevMeasure?: {
        firstDist: number;
        lastDist: number;
        natBlocks: { depCurSeconds: number; depDist: number; depSat: number; appDist: number }[];
      },
    ) => {
      let curSeconds = up.seconds;
      let firstDist = 0;
      let lastDist = 0;
      const natBlocks: {
        depCurSeconds: number;
        depDist: number;
        depSat: number;
        appDist: number;
      }[] = [];
      let natIdx = 0;
      for (let index = 0; index < blocks.length; index++) {
        const block = blocks[index]!;
        const meta = blockMeta[index]!;
        const first = index === 0;
        const last = index === blocks.length - 1;
        if (block.gateway) {
          if (first && !noFirstTransfer) {
            const guess =
              prevMeasure !== undefined
                ? stlTransferSeconds(prevMeasure.firstDist, fuels.firstFuel, a, flow)
                : 0;
            const res = transfer(
              origin,
              block.start!,
              timeMs + curSeconds * 1000,
              fuels.firstFuel,
              guess,
            );
            firstDist = res.length;
            curSeconds += res.seconds;
          }
          curSeconds += meta.gwSeconds;
          if (last && !noLastTransfer) {
            const guess =
              prevMeasure !== undefined
                ? stlTransferSeconds(prevMeasure.lastDist, fuels.lastFuel, a, flow)
                : 0;
            const res = transfer(
              block.end!,
              destination,
              timeMs + curSeconds * 1000,
              fuels.lastFuel,
              guess,
            );
            lastDist = res.length;
            curSeconds += res.seconds;
          }
          continue;
        }
        const from = first ? origin : blocks[index - 1]!.end!;
        const to = last ? destination : blocks[index + 1]!.start!;
        const vectors = meta.vectors;
        const prevNb = prevMeasure?.natBlocks[natIdx];
        natIdx++;
        const depCurSeconds = curSeconds;
        let depDist: number;
        let depSat: number;
        if (prevNb !== undefined && prevNb.depCurSeconds === depCurSeconds) {
          depDist = prevNb.depDist;
          depSat = prevNb.depSat;
        } else {
          const atNow = timeMs + depCurSeconds * 1000;
          const point = position(from, atNow);
          depDist = fastEllipseLength(
            point,
            offset(point, vectors[0]!, 1, first && kind(q.origin) === 'STA'),
          );
          depSat = stlSaturationFuel(depDist, a, flow);
        }
        const refBurn = Math.min(fuels.departureFuel, depSat);
        requireFuel(refBurn > 0 && fuels.approachFuel > 0, 'STL 余油不足以分配离港与进近段');
        curSeconds += stlTransferSeconds(depDist, refBurn, a, flow);
        for (let i = 0; i < vectors.length; i++) {
          if (i > 0) {
            curSeconds += refChargeSec;
          }
          curSeconds += Math.floor(vectors[i]!.length / 12 / refSpeed);
        }
        const arriveAt = timeMs + curSeconds * 1000;
        const start = offset(position(to, arriveAt), vectors.at(-1)!, -1, last && isDestStation);
        const appGuess =
          prevNb !== undefined
            ? stlTransferSeconds(prevNb.appDist, fuels.approachFuel, a, flow)
            : 0;
        const appRes = fromPoint(start, to, arriveAt, fuels.approachFuel, appGuess);
        curSeconds += appRes.seconds;
        natBlocks.push({ depCurSeconds, depDist, depSat, appDist: appRes.length });
      }
      return { firstDist, lastDist, natBlocks };
    };

    const loMeasure = measurePass(loFuels);
    const hiMeasure = hiFuels !== loFuels ? measurePass(hiFuels, loMeasure) : loMeasure;

    const natInterps = loMeasure.natBlocks.map((nbLo, i) => {
      const nbHi = hiMeasure.natBlocks[i]!;
      const depInterp =
        nbLo.depCurSeconds !== nbHi.depCurSeconds && nbLo.depDist !== nbHi.depDist
          ? makeSegmentInterp(
              loFuels.departureFuel,
              nbLo.depDist,
              hiFuels.departureFuel,
              nbHi.depDist,
              a,
              flow,
            )
          : undefined;
      return {
        depDist: nbLo.depDist,
        depSat: nbLo.depSat,
        depInterp,
        appInterp: makeSegmentInterp(
          loFuels.approachFuel,
          nbLo.appDist,
          hiFuels.approachFuel,
          nbHi.appDist,
          a,
          flow,
        ),
      };
    });

    const firstInterp =
      gatewayFirst && !noFirstTransfer
        ? makeSegmentInterp(
            loFuels.firstFuel,
            loMeasure.firstDist,
            hiFuels.firstFuel,
            hiMeasure.firstDist,
            a,
            flow,
          )
        : undefined;
    const lastInterp =
      gatewayLast && !noLastTransfer
        ? makeSegmentInterp(
            loFuels.lastFuel,
            loMeasure.lastDist,
            hiFuels.lastFuel,
            hiMeasure.lastDist,
            a,
            flow,
          )
        : undefined;
    const ctx = fuelContext;

    const evalStl = (tier: number): FastStlPoint | undefined => {
      const fuels = computeCrossSystemFuels(ctx, tier);
      if (
        (firstInterp !== undefined && !(fuels.firstFuel > 0)) ||
        (lastInterp !== undefined && !(fuels.lastFuel > 0))
      ) {
        return undefined;
      }
      let stlSeconds = baseStlSeconds;
      let stlFuel = baseStlFuel;
      if (firstInterp !== undefined) {
        const len = sampleSegmentInterp(firstInterp, fuels.firstFuel);
        stlSeconds += stlTransferSeconds(len, fuels.firstFuel, a, flow);
        stlFuel += fuels.firstFuel;
      }
      if (lastInterp !== undefined) {
        const len = sampleSegmentInterp(lastInterp, fuels.lastFuel);
        stlSeconds += stlTransferSeconds(len, fuels.lastFuel, a, flow);
        stlFuel += fuels.lastFuel;
      }
      for (let i = 0; i < natInterps.length; i++) {
        const nb = natInterps[i]!;
        const depDist =
          nb.depInterp !== undefined
            ? sampleSegmentInterp(nb.depInterp, fuels.departureFuel)
            : nb.depDist;
        const depSat = nb.depInterp !== undefined ? stlSaturationFuel(depDist, a, flow) : nb.depSat;
        const burn = fuels.departureFuel < depSat ? fuels.departureFuel : depSat;
        if (!(burn > 0 && fuels.approachFuel > 0)) {
          return undefined;
        }
        const appLen = sampleSegmentInterp(nb.appInterp, fuels.approachFuel);
        stlSeconds +=
          stlTransferSeconds(depDist, burn, a, flow) +
          stlTransferSeconds(appLen, fuels.approachFuel, a, flow);
        stlFuel += burn + fuels.approachFuel;
      }
      return { fuel: tier, stlSeconds, stlFuel, feasible: stlFuel <= q.stlFuel };
    };

    const exactSecondsAt = (fuel: number, reactor: number): number => {
      const stl = evalStl(fuel);
      if (stl === undefined) {
        throw new FlightFuelError('STL 余油不足以分配转移段');
      }
      if (!hasAnyOrbitalTransfer) {
        return stl.stlSeconds + evalFtl(reactor).ftlSeconds;
      }
      return predictFormulaFlight(
        { ...q, fuelUsageFactor: fuel, reactorUsageFactor: reactor },
        bp,
        input,
        timeMs,
        exactPrecomputed,
      ).seconds;
    };

    return {
      route,
      hasNatural,
      timeDependent,
      minReactor: p.minReactorUsage,
      minPossibleHours,
      evalStl,
      evalFtl,
      exactSecondsAt,
    };
  };

  return {
    route,
    hasNatural,
    usedGateway,
    timeDependent,
    minReactor: p.minReactorUsage,
    minPossibleHours,
    bucketMs,
    evalFtl,
    atTime,
  };
}

// Convenience wrapper for single-timestamp fast flight evaluation.
export function buildFastFlightModel(
  q: FlightRequest,
  bp: FlightBlueprint,
  input: FlightInputs,
  timeMs: number,
  precomputed?: FormulaFlightPrecomputed,
): FastFlightModel {
  return compileFastFlightPair(q, bp, input, precomputed).atTime(timeMs);
}
