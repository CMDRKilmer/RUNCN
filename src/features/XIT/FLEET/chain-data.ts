import { getPlanetBurn } from '@src/core/burn';
import type { BurnValues } from '@src/core/burn';
import { getBaseProducts } from '@src/core/base-products';
import {
  clampTargetDays as clampTargetDaysUtil,
  getSuppliesCap,
} from '@src/features/XIT/FLEET/supplies-cap';
import { comparePlanets } from '@src/core/game-lookups';
import { getBaseStorageAnalysis } from '@src/core/storage-analysis';
import { findFlightRoute } from '@src/core/flight/route';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { productionStore } from '@src/infrastructure/prun-api/data/production';
import { gameNow, getStationSystem, predictPosition } from '@src/infrastructure/fio/orbit';
import {
  routesStore,
  type GatewayConnection,
  type GatewayInfo,
} from '@src/infrastructure/fio/routes';
import {
  getEntityNaturalIdFromAddress,
  getSystemLineFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { starsStore, getStarNaturalId } from '@src/infrastructure/prun-api/data/stars';
import { stationsStore } from '@src/infrastructure/prun-api/data/stations';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { combinedBaseBill } from '@src/features/XIT/FLEET/utils';
import { cycleDelivery, MIN_LOOP_SUPPLY_DAYS } from './native-route-loop';
import type {
  ChainPlannerBase,
  ChainCapacity,
  ChainWaypointSortMode,
  RouteLegCost,
} from './chain-types';
import type { BodyPosition3D } from './chain-waypoint-order';
import type { ChainPlanningSnapshot, ChainPlanningBase } from './chain-plan-core';

export type ChainRouteInput = {
  originNaturalId: string;
  capacity: ChainCapacity;
  bases: ChainPlannerBase[];
  manualBaseOrder?: boolean;
  waypointSortMode?: ChainWaypointSortMode;
  flightTimeOrder?: string[];
  flightTimeCosts?: Record<string, Record<string, number>>;
  // 出发地空间站仓库库存（ticker → 数量），用于以「取货」补足组内产出的缺口。
  originStock?: Record<string, number>;
  // 组内产出 ticker 集合（多船分段时传全局集合，跨段产物在任何段都不纳入采购）。
  groupProducedTickers?: Set<string>;
  // 出发地交易所代码（CX Buy 下单处），用于购买时检测空间站订单簿库存。
  exchangeCode?: string;
  purchaseStock?: Record<string, number>;
  // 各站预计到达时刻（相对规划时刻的小时数）：飞行期间基地继续生产/消耗，
  // 取货量按到达时预计库存计算，否则到港时取货包装不完飞行期间的新增产出。
  arrivalHoursByNaturalId?: Map<string, number>;
  // 允许从 CX 采购组内产出、但未被上游产量或空间站库存补足的缺口。
  buyGap?: boolean;
  // 循环按 BURN 净额配货，不扣现有库存或读取单趟补给设置。
  loop?: boolean;
};

export function matWeightVolume(ticker: string, amount: number) {
  const mat = materialsStore.getByTicker(ticker);
  return {
    weight: mat ? mat.weight * amount : 0,
    volume: mat ? mat.volume * amount : 0,
  };
}

// burn 不含已启动订单；按生产线容量和订单总时长补足日耗/日产。
function startedOrderSupplement(siteId: string): {
  input: Map<string, number>;
  output: Map<string, number>;
} {
  const input = new Map<string, number>();
  const output = new Map<string, number>();
  const lines = productionStore.getBySiteId(siteId);
  if (!lines) {
    return { input, output };
  }
  for (const line of lines) {
    const started = line.orders.filter(o => o.started && !o.halted && o.duration?.millis != null);
    if (started.length === 0) {
      continue;
    }
    const capacity = line.capacity;
    let totalMillis = 0;
    for (const order of started) {
      totalMillis += order.duration!.millis!;
    }
    const totalDays = totalMillis / 86400000;
    if (totalDays <= 0) {
      continue;
    }
    for (const order of started) {
      for (const mat of order.outputs) {
        const ticker = mat.material.ticker;
        output.set(ticker, (output.get(ticker) ?? 0) + (mat.amount * capacity) / totalDays);
      }
      for (const mat of order.inputs) {
        const ticker = mat.material.ticker;
        input.set(ticker, (input.get(ticker) ?? 0) + (mat.amount * capacity) / totalDays);
      }
    }
  }
  return { input, output };
}

// 预计到港时新增产出：按生产线订单起止时间精确推算。
// 产出只在整批订单完成时入库，所以只计「到港前已完成」的订单（end ≤ 到港时刻）；
// 到港时仍在生产的那一批按 0 计（按进度折算会把不存在的库存算进来）。
// 生产线模型：capacity = 并行槽位数，每订单占一个槽位、产出 outputs[].amount；
// 排队订单按序填满空闲槽位；循环（recurring）订单完成后副本在队尾重新入队
// （循环添加）——生产线到港前持续排产，连续多批（含未开始与循环批次）都能计入。
// 每个槽位按「释放时刻」参与事件排序，订单开始时刻 = max(槽位空闲, 订单就绪)：
// 循环副本必须等上一批真正结束（不能抢用其它槽位提前释放的时间）。
// 已完成订单（end ≤ now）的产出已计入当前库存，不重复计算。
function projectedProductionByArrival(
  siteId: string,
  ticker: string,
  now: number,
  arrivalMs: number,
): number {
  const lines = productionStore.getBySiteId(siteId);
  if (!lines || arrivalMs <= now) {
    return 0;
  }
  let produced = 0;

  const countOrder = (outputs: PrunApi.MaterialAmountValue[], end: number) => {
    // 已完成订单的产出已在库存里；到港时仍未完成的批次不出料。
    if (end <= now || end > arrivalMs) {
      return;
    }
    for (const out of outputs) {
      if (out.material.ticker === ticker) {
        produced += out.amount;
      }
    }
  };

  interface PendingOrder {
    duration: number;
    recurring: boolean;
    outputs: PrunApi.MaterialAmountValue[];
    // 可开始时刻：排队订单 = 现在；循环订单的下一份 = 本次结束时刻。
    // 只有槽位空闲且订单已就绪才能开产——否则多槽位线上不同时长的订单会让
    // 循环副本抢在上一批结束前开工（到港产量被高估）。
    readyAt: number;
    seq: number;
  }

  let seq = 0;
  for (const line of lines) {
    const capacity = line.capacity;
    if (capacity <= 0) {
      continue;
    }
    // 槽位可用时刻（升序；长度 = 运行中的订单数 + 当前空闲槽位）。
    const slots: number[] = [];
    // 待开产订单：未开始订单现在就绪，循环副本在上一批结束时就绪。
    const pending: PendingOrder[] = [];

    for (const order of line.orders) {
      if (order.duration?.millis == null || order.duration.millis <= 0 || order.halted) {
        continue;
      }
      const run: PendingOrder = {
        duration: order.duration.millis,
        recurring: order.recurring,
        outputs: order.outputs,
        readyAt: now,
        seq: seq++,
      };
      if (order.started) {
        // 已开始订单：占用槽位直到 completion（已完成的不占位）。
        const start = order.started.timestamp;
        const end = order.completion?.timestamp ?? start + order.duration.millis;
        if (end > now) {
          slots.push(end);
        }
        countOrder(order.outputs, end);
        if (order.recurring) {
          run.readyAt = end;
          pending.push(run);
        }
      } else {
        pending.push(run);
      }
    }
    // 空闲槽位立即可用。
    while (slots.length < capacity) {
      slots.push(now);
    }

    // 离散事件：每次取最早可用的槽位，与最早就绪的订单配对；开始时刻 =
    // max(槽位空闲, 订单就绪)。时间只前进，循环副本绝不提前开工。
    while (slots.length > 0 && pending.length > 0) {
      slots.sort((a, b) => a - b);
      pending.sort((a, b) => {
        if (a.readyAt !== b.readyAt) {
          return a.readyAt - b.readyAt;
        }
        return a.seq - b.seq;
      });
      const slot = slots.shift()!;
      if (slot >= arrivalMs) {
        break;
      }
      const next = pending.shift()!;
      const start = Math.max(slot, next.readyAt);
      if (start >= arrivalMs) {
        break;
      }
      const end = start + next.duration;
      countOrder(next.outputs, end);
      if (next.recurring) {
        pending.push({ ...next, readyAt: end, seq: seq++ });
      }
      slots.push(end);
    }
  }
  return produced;
}

// 有效 burn：在 getPlanetBurn 基础上并入 started 订单的日耗/日产。
// burn 只记录「已出现在生产/劳动力」的 ticker，纯 started 产线的物料
// （如正在运行的 PCB 线的 BCO/BGO）不在 burn 中，其库存也从存储补读，
// 否则上游可提取量 / 下游缺口都会按 0 计。
export function effectiveBurn(siteId: string): BurnValues | undefined {
  const burn = getPlanetBurn(siteId);
  if (!burn) {
    return undefined;
  }
  const { input, output } = startedOrderSupplement(siteId);
  if (input.size === 0 && output.size === 0) {
    return burn.burn;
  }
  const stores = storagesStore.getByAddressableId(siteId);
  const merged: BurnValues = { ...burn.burn };
  const patch = (ticker: string, extra: number, key: 'input' | 'output') => {
    const existing = merged[ticker];
    if (existing !== undefined) {
      merged[ticker] = { ...existing, [key]: existing[key] + extra };
      return;
    }
    // 新建条目：真实库存从存储读取（burn 未记录该 ticker）。
    let inventory = 0;
    if (stores !== undefined) {
      for (const store of stores) {
        for (const item of store.items) {
          const q = item.quantity;
          if (q && q.material.ticker === ticker) {
            inventory += q.amount;
          }
        }
      }
    }
    merged[ticker] = {
      input: 0,
      output: 0,
      workforce: 0,
      dailyAmount: 0,
      remainingAllocation: 0,
      inventory,
      daysLeft: 0,
      type: key === 'output' ? 'output' : 'input',
    };
    merged[ticker]![key] = extra;
  };
  for (const [ticker, extra] of input) {
    patch(ticker, extra, 'input');
  }
  for (const [ticker, extra] of output) {
    patch(ticker, extra, 'output');
  }
  return merged;
}

// 循环账单按配货天数的净缺口，自给或净产的材料不送。
export function loopBurnBill(burn: BurnValues, days: number): Record<string, number> {
  const bill: Record<string, number> = {};
  for (const [ticker, mat] of Object.entries(burn)) {
    const amount = cycleDelivery(mat, days);
    if (amount > 0) {
      bill[ticker] = amount;
    }
  }
  return bill;
}

function resolveLocationSystem(naturalId: string, address?: PrunApi.Address): string | undefined {
  const fromAddress = getSystemLineFromAddress(address)?.entity.naturalId;
  if (fromAddress !== undefined && fromAddress !== '') {
    return fromAddress.toUpperCase();
  }
  const trimmed = naturalId.trim();
  const upper = trimmed.toUpperCase();
  if (upper === '') {
    return undefined;
  }
  const star = starsStore.getByNaturalId?.(upper);
  if (star !== undefined) {
    return getStarNaturalId(star).toUpperCase();
  }
  const bundledStation = getStationSystem(upper);
  if (bundledStation !== undefined && bundledStation !== '') {
    return bundledStation.toUpperCase();
  }
  const station = stationsStore.getByNaturalId(upper);
  const stationSystem = getSystemLineFromAddress(station?.address)?.entity.naturalId;
  if (stationSystem !== undefined && stationSystem !== '') {
    return stationSystem.toUpperCase();
  }
  const exchange = exchangesStore.getByCode?.(upper) ?? exchangesStore.getByNaturalId(upper);
  const exchangeSystem = getSystemLineFromAddress(exchange?.address)?.entity.naturalId;
  if (exchangeSystem !== undefined && exchangeSystem !== '') {
    return exchangeSystem.toUpperCase();
  }
  const byPlanet = starsStore.getByPlanetNaturalId?.(trimmed);
  if (byPlanet !== undefined) {
    return getStarNaturalId(byPlanet).toUpperCase();
  }
  const planetMatch = /^([A-Za-z]{2}-\d{3})[a-z]$/.exec(trimmed);
  if (planetMatch !== null) {
    return planetMatch[1]!.toUpperCase();
  }
  if (/^[A-Z]{2}-\d{3}$/.test(upper)) {
    return upper;
  }
  return undefined;
}

interface RouteGraphCache {
  starsRef: PrunApi.Star[] | undefined;
  starsLength: number;
  routesVersion: number;
  gatewaySig: string;
  stars: {
    naturalId: string;
    systemId: string;
    position: { x: number; y: number; z: number };
    connections: string[];
  }[];
  starPositions: Map<string, { x: number; y: number; z: number }>;
  gatewayLegs: { from: string; to: string; gate: boolean }[];
  gatewayAdj: Map<string, string[]>;
  pairs: Map<string, RouteLegCost | null>;
}

let routeGraphCache: RouteGraphCache | undefined;

function isOperationalGatewayConnection(
  connection: GatewayConnection,
  allGatewaysById: ReadonlyMap<string, GatewayInfo>,
  activeSystems: ReadonlySet<string>,
): boolean {
  const { fromGatewayId, toGatewayId } = connection;
  if (fromGatewayId !== undefined) {
    const known = allGatewaysById.get(fromGatewayId);
    if (known !== undefined ? !known.operational : allGatewaysById.size > 0) {
      return false;
    }
  }
  if (toGatewayId !== undefined) {
    const known = allGatewaysById.get(toGatewayId);
    if (known !== undefined ? !known.operational : allGatewaysById.size > 0) {
      return false;
    }
  }
  if (fromGatewayId === undefined && toGatewayId === undefined && allGatewaysById.size > 0) {
    return (
      activeSystems.has(connection.fromSystem.toUpperCase()) &&
      activeSystems.has(connection.toSystem.toUpperCase())
    );
  }
  return true;
}

function getRouteGraphCache(): RouteGraphCache {
  const starsRef = starsStore.all.value;
  const starsLength = starsRef?.length ?? 0;
  const routesVersion = routesStore.version;
  const allGateways = routesStore.getAllGateways();
  const allGatewaysById = new Map(allGateways.map(x => [x.naturalId, x] as const));
  const activeGateways = allGateways.filter(x => x.operational);
  const activeSystems = new Set(activeGateways.map(x => x.systemId.toUpperCase()));
  const gatewayLegs = routesStore.getGatewayConnections().flatMap(x => {
    if (!isOperationalGatewayConnection(x, allGatewaysById, activeSystems)) {
      return [];
    }
    const from = x.fromSystem.toUpperCase();
    const to = x.toSystem.toUpperCase();
    return [
      { from, to, gate: true },
      { from: to, to: from, gate: true },
    ];
  });
  const gatewaySig = `${gatewayLegs.map(x => `${x.from}>${x.to}`).join(',')}|${activeGateways.length}|${allGateways.length}`;

  if (
    routeGraphCache !== undefined &&
    routeGraphCache.starsRef === starsRef &&
    routeGraphCache.starsLength === starsLength &&
    routeGraphCache.routesVersion === routesVersion &&
    routeGraphCache.gatewaySig === gatewaySig
  ) {
    return routeGraphCache;
  }

  const stars = (starsRef ?? []).flatMap(x => {
    const naturalId = (
      getSystemLineFromAddress(x.address)?.entity.naturalId ?? getStarNaturalId(x)
    ).toUpperCase();
    if (naturalId === '') {
      return [];
    }
    return [
      {
        naturalId,
        systemId: x.systemId,
        position: { ...x.position },
        connections: [...x.connections],
      },
    ];
  });
  const starPositions = new Map(stars.map(x => [x.naturalId, x.position] as const));
  const gatewayAdj = new Map<string, string[]>();
  for (const leg of gatewayLegs) {
    const list = gatewayAdj.get(leg.from) ?? [];
    if (!list.includes(leg.to)) {
      list.push(leg.to);
    }
    gatewayAdj.set(leg.from, list);
  }

  routeGraphCache = {
    starsRef,
    starsLength,
    routesVersion,
    gatewaySig,
    stars,
    starPositions,
    gatewayLegs,
    gatewayAdj,
    pairs: new Map(),
  };
  return routeGraphCache;
}

// Offline BFS using bundled natural star connections plus the same operational-only gateway filter.
function findOfflineHops(
  from: string,
  to: string,
  gatewayAdj: ReadonlyMap<string, readonly string[]>,
): number | undefined {
  if (from === to) {
    return 0;
  }
  const visited = new Set<string>([from]);
  const queue: { id: string; hops: number }[] = [{ id: from, hops: 0 }];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    const bundled = routesStore.getBundledNeighbors(cur.id);
    const gates = gatewayAdj.get(cur.id) ?? [];
    for (const next of [...bundled, ...gates]) {
      const upper = next.toUpperCase();
      if (upper === to) {
        return cur.hops + 1;
      }
      if (!visited.has(upper)) {
        visited.add(upper);
        queue.push({ id: upper, hops: cur.hops + 1 });
      }
    }
  }
  return undefined;
}

export function collectBaseSystems(bases: readonly ChainPlannerBase[]): Record<string, string> {
  const baseSystems: Record<string, string> = {};
  for (const base of bases) {
    const sys = resolveLocationSystem(base.naturalId, base.site.address);
    if (sys !== undefined) {
      baseSystems[base.naturalId] = sys;
    }
  }
  return baseSystems;
}

function collectDistanceSnapshot(
  originNaturalId: string,
  bases: readonly ChainPlannerBase[],
  nowMs: number,
): {
  originSystem?: string;
  baseSystems: Record<string, string>;
  routeCosts: Record<string, Record<string, RouteLegCost>>;
  bodyPositions: Record<string, BodyPosition3D>;
} {
  const originSystem = resolveLocationSystem(originNaturalId);
  const baseSystems: Record<string, string> = {};
  const uniqueSet = new Set<string>();
  const systemBodyCounts = new Map<string, number>();
  if (originSystem !== undefined) {
    uniqueSet.add(originSystem);
    systemBodyCounts.set(originSystem, 1);
  }
  for (const base of bases) {
    const sys = resolveLocationSystem(base.naturalId, base.site.address);
    if (sys !== undefined) {
      baseSystems[base.naturalId] = sys;
      uniqueSet.add(sys);
      systemBodyCounts.set(sys, (systemBodyCounts.get(sys) ?? 0) + 1);
    }
  }
  const bodyPositions: Record<string, BodyPosition3D> = {};
  const recordPosition = (id: string) => {
    const key = id.trim().toUpperCase();
    if (key === '' || bodyPositions[key] !== undefined) {
      return;
    }
    const pos = predictPosition?.(id, nowMs);
    if (pos !== undefined) {
      bodyPositions[key] = { x: pos.x, y: pos.y, z: pos.z };
    }
  };
  if (originSystem !== undefined && (systemBodyCounts.get(originSystem) ?? 0) >= 2) {
    recordPosition(originNaturalId);
  }
  for (const base of bases) {
    const sys = baseSystems[base.naturalId];
    if (sys !== undefined && (systemBodyCounts.get(sys) ?? 0) >= 2) {
      recordPosition(base.naturalId);
    }
  }
  const uniqueSystems = [...uniqueSet];
  const routeCosts: Record<string, Record<string, RouteLegCost>> = {};
  if (uniqueSystems.length < 2) {
    return { originSystem, baseSystems, routeCosts, bodyPositions };
  }

  const graph = getRouteGraphCache();

  const recordCost = (a: string, b: string, cost: RouteLegCost) => {
    let mapA = routeCosts[a];
    if (mapA === undefined) {
      mapA = {};
      routeCosts[a] = mapA;
    }
    mapA[b] = cost;
    let mapB = routeCosts[b];
    if (mapB === undefined) {
      mapB = {};
      routeCosts[b] = mapB;
    }
    mapB[a] = cost;
  };

  for (let i = 0; i < uniqueSystems.length; i++) {
    for (let j = i + 1; j < uniqueSystems.length; j++) {
      const a = uniqueSystems[i]!;
      const b = uniqueSystems[j]!;
      const pairKey = a < b ? `${a}|${b}` : `${b}|${a}`;
      let cached = graph.pairs.get(pairKey);
      if (cached === undefined) {
        let computed: RouteLegCost | null = null;
        if (graph.stars.length > 0 && graph.starPositions.has(a) && graph.starPositions.has(b)) {
          const legs = findFlightRoute(graph.stars, graph.gatewayLegs, a, b, 'LEAST_JUMPS');
          if (legs !== undefined) {
            let distance = 0;
            for (const leg of legs) {
              const pa = graph.starPositions.get(leg.from);
              const pb = graph.starPositions.get(leg.to);
              if (pa !== undefined && pb !== undefined) {
                distance += Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z) / 12;
              }
            }
            computed = { hops: legs.length, distance };
          }
        } else if (graph.stars.length === 0) {
          const hops = findOfflineHops(a, b, graph.gatewayAdj);
          if (hops !== undefined) {
            computed = { hops, distance: 0 };
          }
        }
        graph.pairs.set(pairKey, computed);
        cached = computed;
      }
      if (cached !== null) {
        recordCost(a, b, cached);
      }
    }
  }

  return { originSystem, baseSystems, routeCosts, bodyPositions };
}

// 推断所选基地间的产业链有向边（A 产出白名单 ticker 且 B 消耗该 ticker → A→B），
// 供飞行时间排序在整数秒等时平局时按产业链上下游顺序破平局。
export function collectSupplyChainEdges(
  bases: readonly ChainPlannerBase[],
  loop = false,
): { from: string; to: string }[] {
  const burnForSite = loop ? (siteId: string) => getPlanetBurn(siteId)?.burn : effectiveBurn;
  const selectedIds = new Set(bases.map(b => b.naturalId));
  const consumers = new Map<string, string[]>();
  for (const base of bases) {
    const burn = burnForSite(base.siteId);
    if (burn === undefined) {
      continue;
    }
    for (const [ticker, mat] of Object.entries(burn)) {
      if (mat.input <= 0 && mat.workforce <= 0) {
        continue;
      }
      const list = consumers.get(ticker) ?? [];
      if (!list.includes(base.naturalId)) {
        list.push(base.naturalId);
      }
      consumers.set(ticker, list);
    }
  }
  const edges: { from: string; to: string }[] = [];
  for (const base of bases) {
    const burn = burnForSite(base.siteId);
    const products = getBaseProducts(base.siteId);
    if (burn === undefined || products === undefined || products.length === 0) {
      continue;
    }
    for (const ticker of products) {
      const mat = burn[ticker];
      if (mat === undefined || mat.output <= 0) {
        continue;
      }
      for (const to of consumers.get(ticker) ?? []) {
        if (to !== base.naturalId && selectedIds.has(to)) {
          edges.push({ from: base.naturalId, to });
        }
      }
    }
  }
  return edges;
}

export function collectChainPlanningSnapshot(
  input: ChainRouteInput,
): ChainPlanningSnapshot | undefined {
  const now = gameNow();
  const burnForSite = input.loop ? (siteId: string) => getPlanetBurn(siteId)?.burn : effectiveBurn;
  const bases: ChainPlanningBase[] = [];
  const tickers = new Set<string>(Object.keys(input.originStock ?? {}));
  for (const base of input.bases) {
    const current = burnForSite(base.siteId);
    if (current === undefined) {
      return undefined;
    }
    const burn = Object.fromEntries(
      Object.entries(current).map(([ticker, value]) => [ticker, { ...value }]),
    );
    const days = input.loop
      ? MIN_LOOP_SUPPLY_DAYS
      : clampTargetDaysUtil(base.config.days, getSuppliesCap(base.site));
    const bill = input.loop
      ? loopBurnBill(burn, days)
      : { ...(combinedBaseBill(base.naturalId, base.config, base.site) ?? {}) };
    const products = [...(getBaseProducts(base.siteId) ?? [])];
    const hours = input.arrivalHoursByNaturalId?.get(base.naturalId) ?? 0;
    const projectedStock: Record<string, number> = {};
    for (const [ticker, mat] of Object.entries(burn)) {
      // 循环提取按 BURN 日产；到港预计库存用于单趟。
      if (!input.loop) {
        projectedStock[ticker] =
          hours <= 0
            ? mat.inventory
            : mat.inventory +
              projectedProductionByArrival(base.siteId, ticker, now, now + hours * 3600000) -
              ((mat.input + mat.workforce) * hours) / 24;
      }
      tickers.add(ticker);
    }
    for (const ticker of [...Object.keys(bill), ...products]) {
      tickers.add(ticker);
    }
    const analysis = getBaseStorageAnalysis(base.site);
    bases.push({
      naturalId: base.naturalId,
      planetName: base.planetName,
      days,
      cxBuy: base.config.cxBuy,
      burn,
      bill,
      products,
      projectedStock,
      daysUntilFull: analysis?.daysUntilFull ?? Infinity,
    });
  }
  const consumers = new Map<string, string[]>();
  for (const site of sitesStore.all.value ?? []) {
    const burn = burnForSite(site.siteId);
    const id = getEntityNaturalIdFromAddress(site.address);
    if (burn === undefined || id === undefined) {
      continue;
    }
    for (const [ticker, mat] of Object.entries(burn)) {
      if (mat.input <= 0 && mat.workforce <= 0) {
        continue;
      }
      const ids = consumers.get(ticker) ?? [];
      if (!ids.includes(id)) {
        ids.push(id);
      }
      consumers.set(ticker, ids);
    }
  }
  const materials: ChainPlanningSnapshot['materials'] = {};
  const purchaseStock: Record<string, number> = {};
  for (const ticker of tickers) {
    const material = materialsStore.getByTicker(ticker);
    if (material !== undefined) {
      materials[ticker] = { weight: material.weight, volume: material.volume };
    }
    const supply =
      input.purchaseStock?.[ticker] ??
      (input.exchangeCode === undefined
        ? undefined
        : cxobStore.getByTicker(`${ticker}.${input.exchangeCode}`)?.supply);
    if (typeof supply === 'number' && !Number.isNaN(supply)) {
      purchaseStock[ticker] = supply;
    }
  }
  const orderedIds = input.bases.map(x => x.naturalId);
  if (!input.manualBaseOrder) {
    orderedIds.sort(comparePlanets);
  }
  const planetRanks: Record<string, number> = {};
  let rank = 0;
  for (let i = 0; i < orderedIds.length; i++) {
    if (
      i > 0 &&
      (input.manualBaseOrder || comparePlanets(orderedIds[i - 1], orderedIds[i]) !== 0)
    ) {
      rank++;
    }
    planetRanks[orderedIds[i]] = rank;
  }
  const distanceSnapshot =
    !input.manualBaseOrder && input.waypointSortMode === 'distance'
      ? collectDistanceSnapshot(input.originNaturalId, input.bases, now)
      : undefined;
  const baseSystems =
    distanceSnapshot?.baseSystems ??
    (!input.manualBaseOrder && input.waypointSortMode === 'flight-time'
      ? collectBaseSystems(input.bases)
      : undefined);
  return {
    originNaturalId: input.originNaturalId,
    capacity: { ...input.capacity },
    bases,
    consumers,
    materials,
    planetRanks,
    manualBaseOrder: input.manualBaseOrder,
    waypointSortMode: input.waypointSortMode,
    originSystem: distanceSnapshot?.originSystem,
    baseSystems,
    routeCosts: distanceSnapshot?.routeCosts,
    bodyPositions: distanceSnapshot?.bodyPositions,
    flightTimeOrder: input.flightTimeOrder,
    flightTimeCosts: input.flightTimeCosts,
    originStock: { ...input.originStock },
    purchaseStock,
    groupProducedTickers:
      input.groupProducedTickers === undefined ? undefined : new Set(input.groupProducedTickers),
    buyGap: input.buyGap,
    loop: input.loop,
  };
}
