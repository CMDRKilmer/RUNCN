// 环线各段预计飞行时间（XIT FLEET 环线）。
//
// 每段时长 = 该段在新公式模型下的最优方案时长（`predictFormulaFlight`，与 XIT FTC 面板
// 同一模块、同一选点口径：设了时间价值 → 燃料+时间成本最优；未设 → Pareto 平衡点）。
// 航线几何、起降距离与天体位置全部由模型按出发时刻推算，**不再依赖服务器原生 STL 段记录**，
// 也不再需要旧的自建弧形近似（`transfer-geometry.ts` 的均值圆弧）—— 那两条路径随本次切换
// 一并停用。
//
// 时刻口径：每段出发时刻 = 起点时刻 + 前序各段飞行时长累计（供面板显示到达时刻与到港预测）。
// 注意：这里只估算"飞行"时长，不包含各站的卸货/提取停留时间。
// 逐段状态按规格（26-11-14 重测）递推：每段用**该段离站载重**与**上一段到达后的剩余油量**
// 计算，不再按「当前油量 + 当前质量」重复估算——新公式的转移速度取决于出发余油与总重，
// 不递推会把装载后的后续航段算得偏快、把低油量船算得偏慢。
// 出发油量默认取罐容量，与原生 RT 向导默认的补满步骤一致。refuelAtOrigin 为 false 时按当前余量估算。
//
// 判缺：缺少轨道/环境/星图数据，或航线不可达时，该段 ok = false 并给出成因全文
// （`formula-plan` 返回的 inputIncomplete），面板显示「--（成因）」，不会把缺数据写成 0 小时。
import { gameNow, orbitVersion } from '@src/infrastructure/fio/orbit';
import { starsVersion } from '@src/infrastructure/prun-api/data/stars';
import {
  loadFormulaBatchInputs,
  type FormulaBatchInputs,
} from '@src/features/XIT/FTC/formula-inputs';
import {
  createFastFormulaHoursEvaluator,
  planFormulaFlight,
} from '@src/features/XIT/FTC/formula-plan';
import { shipFuelRemainingFor } from '@src/features/XIT/FTC/ship-fuel';
import { nativeFormulaLeg, type NativeRouteLegPercent } from './native-route-plan';
import {
  solveTimeDependentFlightOrder,
  solveTimeDependentFlightOrderSync,
  TD_EXACT_DFS_LIMIT,
  type TimeDependentLegResult,
} from './chain-waypoint-order';
import type { ChainFlow } from './chain-types';

/** 环线的一个航段：从 `from` 到 `to` 的预计飞行。 */
export interface ChainFlightLeg {
  from: string;
  to: string;
  fromName: string;
  toName: string;
  // 是否成功算出时长（无航线/模型输入残缺时为 false）。
  ok: boolean;
  error?: string;
  // 输入残缺时的**成因全文**（中文，来自 formula-plan），供面板 tooltip 展示。
  // 此时 ok = false、hours = 0。
  missingInputs?: string[];
  // 预计飞行时长（小时，= 该段最优方案总时长）。
  hours: number;
  // 预计出发/到达时刻（毫秒，游戏世界时间）。
  departAtMs: number;
  arriveAtMs: number;
  // 该段预计油耗（u），供规划预览和循环每轮 SF/FF 账单。
  stlUsed?: number;
  ftlUsed?: number;
  // 档位、估时和油耗来自同一个方案；循环 RT 沿用这些档位。
  settings?: NativeRouteLegPercent;
}

/** 一条环线（一艘船）的各段飞行时间预估。 */
export interface ChainFlightEstimate {
  ok: boolean;
  shipRegistration: string;
  legs: ChainFlightLeg[];
  // 各段飞行时长合计（小时；只累加 ok 段 —— 判缺段按 0 计，由 ok = false 标出）。
  totalHours: number;
  endpointHours?: { outbound: (number | undefined)[]; inbound: (number | undefined)[] };
}

export interface ChainFlightTimeInput {
  ship: PrunApi.Ship;
  // 出发地 naturalId（环线起点，也是归航终点）。
  origin: string;
  // 按到访顺序排列的站点。
  stops: { naturalId: string; planetName: string }[];
  // 起始时刻（毫秒，游戏世界时间）；缺省为当前游戏时刻。
  startAtMs?: number;
  // Sample each possible segment endpoint for multi-ship allocation.
  includeEndpointHours?: boolean;
  // 每段离站载重（t），与航段一一对应：`[起点→站0, 站0→站1, …, 末站→起点]`。
  // 缺省项由模型按飞船当前质量反推（含船上现有货物）。
  legPayloads?: readonly (number | undefined)[];
  // 出发地补满油罐（缺省 true）：首段按罐容量出发，后续段按上一段剩余量递推。
  refuelAtOrigin?: boolean;
  // 价格（可选；0 时平衡点不依赖价格）。
  stlPrice?: number;
  ftlPrice?: number;
  timeValue?: number;
  // 是否走网关航线（缺省 false：环线实际用自然航线飞行）。
  useGateway?: boolean;
  // 单趟规划按航段自动比较启用/不启用网关，取更短耗时的方案。
  autoGateway?: boolean;
  // 可选取消信号：在航段之间协作式停止后续估算。
  signal?: AbortSignal;
  // 候选评分剪枝：累计飞行时长超过该阈值时提前终止（不用于最终展示估时）。
  abortAfterHours?: number;
  nativeRoute?: boolean;
}

interface LegFuel {
  stl: number | undefined;
  ftl: number | undefined;
}

// 出发油量：默认按补满后的罐容量，否则按当前余量。容量读不出（store 未加载）时保持
// undefined，交给公式模型自己判缺，而不是假装有油。余量 0 是真空罐，必须原样保留。
function departureFuel(ship: PrunApi.Ship, refuelAtOrigin: boolean): LegFuel {
  const fuel = shipFuelRemainingFor(ship);
  const pick = (cap: number, remaining: number) =>
    cap > 0 ? (refuelAtOrigin ? cap : remaining) : undefined;
  return {
    stl: pick(fuel.stlCap, fuel.stlRemaining),
    ftl: pick(fuel.ftlCap, fuel.ftlRemaining),
  };
}

// 船当前油罐容量（units）。FLEET 取油罐口径的唯一出口：本模块已经把 XIT FTC 的燃料模型借过来
// （planFormulaFlight / shipFuelRemainingFor），面板及其子组件不必再直接引用另一个 feature。
export function chainShipFuelCaps(ship: PrunApi.Ship): { stlCap: number; ftlCap: number } {
  const fuel = shipFuelRemainingFor(ship);
  return { stlCap: fuel.stlCap, ftlCap: fuel.ftlCap };
}

export function chainShipFirstRefill(ship: PrunApi.Ship, estimated: { stl: number; ftl: number }) {
  const fuel = shipFuelRemainingFor(ship);
  return {
    stl: fuel.stlCap > 0 ? Math.max(0, fuel.stlCap - fuel.stlRemaining) : estimated.stl,
    ftl: fuel.ftlCap > 0 ? Math.max(0, fuel.ftlCap - fuel.ftlRemaining) : estimated.ftl,
  };
}

// 计算一条环线各段的预计飞行时间（按到访顺序逐段累计）。
export async function estimateChainFlightTimes(
  input: ChainFlightTimeInput,
): Promise<ChainFlightEstimate> {
  const { ship, origin, stops } = input;
  const signal = input.signal;
  if (signal?.aborted) {
    return { ok: false, shipRegistration: ship.registration, legs: [], totalHours: 0 };
  }
  const startAtMs = input.startAtMs ?? gameNow();
  const prices = {
    stl: input.stlPrice ?? 0,
    ftl: input.ftlPrice ?? 0,
    time: input.timeValue ?? 0,
  };
  const forcedGateway = input.nativeRoute === true || input.useGateway === true;
  const autoGateway =
    input.nativeRoute !== true && input.useGateway === undefined && input.autoGateway === true;
  const loadGateways = forcedGateway || autoGateway;

  const nameOf = new Map<string, string>();
  nameOf.set(origin.toUpperCase(), origin);
  for (const stop of stops) {
    nameOf.set(stop.naturalId.toUpperCase(), stop.planetName || stop.naturalId);
  }
  const nodeName = (id: string) => nameOf.get(id.toUpperCase()) ?? id;

  // Preload shared inputs once for multi-stop routes (>= 3 distinct bodies) to avoid
  // repeating endpoint lookups, orbit checks, and 698-star cloning on every leg.
  const distinctNodeIds = [...nameOf.keys()];
  let preloadedBatch: FormulaBatchInputs | undefined;
  if (distinctNodeIds.length > 2) {
    try {
      preloadedBatch = await loadFormulaBatchInputs(
        [origin, ...stops.map(s => s.naturalId)],
        loadGateways,
      );
    } catch {
      preloadedBatch = undefined;
    }
  }

  async function estimateLeg(
    from: string,
    to: string,
    departAtMs: number,
    legIndex: number,
    fuel: LegFuel,
  ): Promise<{ leg: ChainFlightLeg; remaining?: LegFuel }> {
    const leg: ChainFlightLeg = {
      from,
      to,
      fromName: nodeName(from),
      toName: nodeName(to),
      ok: false,
      hours: 0,
      departAtMs,
      arriveAtMs: departAtMs,
    };
    // 起点与终点相同（如站点重复/归航即出发地）：无航程。
    if (from.toUpperCase() === to.toUpperCase()) {
      leg.ok = true;
      leg.stlUsed = 0;
      leg.ftlUsed = 0;
      return { leg };
    }
    if (signal?.aborted) {
      leg.error = '已取消估算';
      return { leg };
    }
    const payload = input.legPayloads?.[legIndex];
    const fromKey = from.trim().toUpperCase();
    const toKey = to.trim().toUpperCase();
    // Only reuse preloadedBatch when both endpoints resolved cleanly; if either endpoint failed
    // during batch preloading (e.g. transient timeout), omit the batch so this leg retries per-leg.
    const batchHasBoth =
      preloadedBatch !== undefined &&
      !preloadedBatch.errors.has(fromKey) &&
      !preloadedBatch.errors.has(toKey) &&
      preloadedBatch.endpoints.has(fromKey) &&
      preloadedBatch.endpoints.has(toKey);
    const planFor = (useGateway: boolean) =>
      planFormulaFlight({
        ship,
        from,
        to,
        useGateway,
        atMs: departAtMs,
        prices,
        selection: input.nativeRoute ? 'value' : 'balance',
        ...(batchHasBoth ? { preloadedBatch } : {}),
        ...(payload === undefined ? {} : { payload }),
        ...(fuel.stl === undefined ? {} : { stlFuel: fuel.stl }),
        ...(fuel.ftl === undefined ? {} : { ftlFuel: fuel.ftl }),
      });
    let plan: Awaited<ReturnType<typeof planFormulaFlight>>;
    if (autoGateway) {
      const gwPlan = await planFor(true);
      if (signal?.aborted) {
        leg.error = '已取消估算';
        return { leg };
      }
      const natPlan = await planFor(false);
      if (signal?.aborted) {
        leg.error = '已取消估算';
        return { leg };
      }
      const gwHours =
        gwPlan.ok && isValidHours(gwPlan.best?.totalHours) ? gwPlan.best.totalHours : undefined;
      const natHours =
        natPlan.ok && isValidHours(natPlan.best?.totalHours) ? natPlan.best.totalHours : undefined;
      const gwUsable = gwHours !== undefined && gwPlan.best?.feasible !== false;
      const natUsable = natHours !== undefined && natPlan.best?.feasible !== false;
      if (gwUsable && natUsable) {
        const gwFeasible = gwPlan.best?.feasible === true;
        const natFeasible = natPlan.best?.feasible === true;
        if (gwFeasible !== natFeasible) {
          plan = gwFeasible ? gwPlan : natPlan;
        } else {
          plan = gwHours < natHours ? gwPlan : natPlan;
        }
      } else if (gwUsable) {
        plan = gwPlan;
      } else if (natUsable) {
        plan = natPlan;
      } else {
        const gwFailed = !gwPlan.ok || gwPlan.best === undefined;
        const natFailed = !natPlan.ok || natPlan.best === undefined;
        if (gwFailed && !natFailed) {
          plan = gwPlan;
        } else if (natFailed && !gwFailed) {
          plan = natPlan;
        } else {
          const natHasMissing = (natPlan.inputIncomplete?.length ?? 0) > 0;
          const gwHasMissing = (gwPlan.inputIncomplete?.length ?? 0) > 0;
          plan = natHasMissing ? natPlan : gwHasMissing ? gwPlan : natPlan;
        }
      }
    } else {
      plan = await planFor(forcedGateway);
      if (signal?.aborted) {
        leg.error = '已取消估算';
        return { leg };
      }
    }
    if (!plan.ok || plan.best === undefined) {
      const items = plan.inputIncomplete ?? [];
      leg.missingInputs = items.length > 0 ? items : undefined;
      leg.error = items.length > 0 ? '缺规划输入' : plan.message;
      return { leg };
    }
    if (plan.best.feasible === false) {
      leg.error = plan.message || '油量不足，无法执行该航线。';
      return { leg };
    }
    const hours = plan.best.totalHours;
    if (!(Number.isFinite(hours) && hours > 0)) {
      leg.error = '飞行时长为 0（检查起终点与油量）';
      return { leg };
    }
    leg.ok = true;
    leg.hours = hours;
    leg.arriveAtMs = departAtMs + hours * 3600000;
    // 下一段按到达后的余量起飞（新公式的转移速度取决于出发余油）。
    // 不足时保留 0（而不是回退成满罐）——后续段会如实判缺，不会伪造一箱不存在的油。
    const remaining: LegFuel = {
      stl: Number.isFinite(plan.best.stlRemaining) ? Math.max(0, plan.best.stlRemaining) : fuel.stl,
      ftl: Number.isFinite(plan.best.ftlRemaining) ? Math.max(0, plan.best.ftlRemaining) : fuel.ftl,
    };
    leg.settings = nativeFormulaLeg(plan.best);
    leg.stlUsed = plan.best.stlFuel;
    leg.ftlUsed = plan.best.ftlFuel;
    return { leg, remaining };
  }

  // 环线起点油量：默认补满，后续段按上一段剩余递推。
  const initialFuel = departureFuel(ship, input.refuelAtOrigin ?? true);

  const legs: ChainFlightLeg[] = [];
  let departAtMs = startAtMs;
  let fuel = initialFuel;
  let aborted = false;
  for (let i = 0; i <= stops.length; i++) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const from = i === 0 ? origin : stops[i - 1]!.naturalId;
    const to = i === stops.length ? origin : stops[i]!.naturalId;
    const result = await estimateLeg(from, to, departAtMs, i, fuel);
    legs.push(result.leg);
    departAtMs = result.leg.arriveAtMs;
    if (result.remaining !== undefined) {
      fuel = result.remaining;
    }
    if (input.abortAfterHours !== undefined) {
      const totalHours = legs.reduce((sum, l) => sum + (l.ok ? l.hours : 0), 0);
      if (totalHours > input.abortAfterHours + 1e-9) {
        return { ok: false, shipRegistration: ship.registration, legs, totalHours };
      }
    }
  }
  if (aborted || signal?.aborted) {
    const totalHours = legs.reduce((sum, l) => sum + (l.ok ? l.hours : 0), 0);
    return { ok: false, shipRegistration: ship.registration, legs, totalHours };
  }

  let endpointHours: ChainFlightEstimate['endpointHours'];
  if (input.includeEndpointHours) {
    endpointHours = { outbound: [], inbound: [] };
    const useFastEndpoints =
      stops.length >= 2 && prices.time === 0 && input.legPayloads === undefined;
    const fastEndpointEval = useFastEndpoints
      ? await createFastFormulaHoursEvaluator({
          ship,
          naturalIds: [origin, ...stops.map(s => s.naturalId)],
          selection: input.nativeRoute ? 'value' : 'balance',
          // autoGateway 保持 useGateway 为 undefined，让快速评估器同样逐段自动比较网关/自然航线。
          ...(autoGateway ? {} : { useGateway: forcedGateway }),
          preloadedBatch,
          ...(initialFuel.stl === undefined ? {} : { stlFuel: initialFuel.stl }),
          ...(initialFuel.ftl === undefined ? {} : { ftlFuel: initialFuel.ftl }),
        })
      : undefined;
    for (const [index, stop] of stops.entries()) {
      if (signal?.aborted) {
        const totalHours = legs.reduce((sum, l) => sum + (l.ok ? l.hours : 0), 0);
        return { ok: false, shipRegistration: ship.registration, legs, totalHours };
      }
      if (fastEndpointEval?.ok) {
        let outHours: number | undefined;
        let outArriveAtMs: number;
        if (index === 0) {
          outHours = legs[0]!.ok ? legs[0]!.hours : undefined;
          outArriveAtMs = legs[0]!.arriveAtMs;
        } else {
          const fastOut = fastEndpointEval.evaluateShortestLeg(origin, stop.naturalId, startAtMs);
          if (fastOut.ok && isValidHours(fastOut.hours)) {
            outHours = fastOut.hours;
            outArriveAtMs = startAtMs + outHours * 3600000;
          } else {
            const fallbackOut = (
              await estimateLeg(origin, stop.naturalId, startAtMs, index + 1, initialFuel)
            ).leg;
            outHours = fallbackOut.ok ? fallbackOut.hours : undefined;
            outArriveAtMs = fallbackOut.arriveAtMs;
          }
        }
        let backHours: number | undefined;
        const fastBack = fastEndpointEval.evaluateShortestLeg(
          stop.naturalId,
          origin,
          outArriveAtMs,
        );
        if (fastBack.ok && isValidHours(fastBack.hours)) {
          backHours = fastBack.hours;
        } else {
          const fallbackBack = (
            await estimateLeg(stop.naturalId, origin, outArriveAtMs, index + 1, initialFuel)
          ).leg;
          backHours = fallbackBack.ok ? fallbackBack.hours : undefined;
        }
        endpointHours.outbound.push(outHours);
        endpointHours.inbound.push(backHours);
        continue;
      }
      // 端点采样是假设性分段（从出发地直飞该站/从该站直飞出发地），都按起始油量与
      // 该站对应航段的载重计算，不继承主环线前面的消耗。
      const out =
        index === 0
          ? legs[0]!
          : (await estimateLeg(origin, stop.naturalId, startAtMs, index + 1, initialFuel)).leg;
      // Sample the return at direct arrival; the final assigned route recomputes its actual ETA.
      const back =
        stops.length === 1
          ? legs[1]!
          : (await estimateLeg(stop.naturalId, origin, out.arriveAtMs, index + 1, initialFuel)).leg;
      endpointHours.outbound.push(out.ok ? out.hours : undefined);
      endpointHours.inbound.push(back.ok ? back.hours : undefined);
    }
  }

  const totalHours = legs.reduce((sum, l) => sum + (l.ok ? l.hours : 0), 0);
  return {
    // est.ok 语义不变：所有段都算出来了；有判缺段时 ok = false。
    ok: legs.every(l => l.ok),
    shipRegistration: ship.registration,
    legs,
    totalHours,
    ...(endpointHours !== undefined ? { endpointHours } : {}),
  };
}

export interface ChainFlightTimeMatrixInput {
  ship: PrunApi.Ship;
  origin: string;
  stops: readonly { naturalId: string }[];
  startAtMs?: number;
  nativeRoute?: boolean;
  // When undefined, compares gateway-enabled vs pure natural FTL per leg and picks the shorter time.
  // Set true/false to lock leg routing to a single mode (e.g. native RT uses useGateways: true).
  useGateway?: boolean;
  // External graph version (e.g. routesStore.version + starsVersion + orbitVersion) to invalidate cached legs.
  cacheVersion?: string;
  signal?: AbortSignal;
}

export interface ChainFlightTimeMatrixResult {
  ok: boolean;
  hours: Record<string, Record<string, number>>;
  error?: string;
  missingInputs?: string[];
}

export interface OptimalFlightTimeOrderInput {
  ship: PrunApi.Ship;
  origin: string;
  stops: readonly { naturalId: string }[];
  edges?: readonly Pick<ChainFlow, 'from' | 'to'>[];
  // 同星系产业链顺序约束：基地 naturalId → 星系 naturalId。
  baseSystems?: Readonly<Record<string, string>>;
  comparePlanets?: (a: string, b: string) => number;
  startAtMs?: number;
  nativeRoute?: boolean;
  useGateway?: boolean;
  cacheVersion?: string;
  signal?: AbortSignal;
}

export interface OptimalFlightTimeOrderResult {
  ok: boolean;
  order: string[];
  totalHours: number;
  hours: Record<string, Record<string, number>>;
  error?: string;
  missingInputs?: string[];
}

const MATRIX_CACHE_BUCKET_MS = 600_000;
const MATRIX_CACHE_MAX_ENTRIES = 4000;
const legHoursCache = new Map<string, number>();

function isValidHours(hours: number | undefined): hours is number {
  return hours !== undefined && Number.isFinite(hours) && hours > 0;
}

function createShortestLegEvaluator(
  input: {
    ship: PrunApi.Ship;
    nativeRoute?: boolean;
    useGateway?: boolean;
    cacheVersion?: string;
    signal?: AbortSignal;
  },
  planner: typeof planFormulaFlight,
) {
  const { ship } = input;
  const selection = input.nativeRoute === true ? 'value' : 'balance';
  const fuel = departureFuel(ship, true);
  const prices = { stl: 0, ftl: 0, time: 0 };
  const useCache = planner === planFormulaFlight;
  const gwMode = input.useGateway === undefined ? 'auto' : input.useGateway ? 'gw' : 'nat';
  const baseScopeKey = [
    ship.id,
    ship.blueprintNaturalId,
    Math.round(ship.condition * 1000),
    fuel.stl ?? '',
    fuel.ftl ?? '',
    selection,
    gwMode,
    starsVersion.value,
    orbitVersion.value,
    input.cacheVersion ?? '',
  ].join('|');

  let firstError: string | undefined;
  let firstMissing: string[] | undefined;

  const evalSingle = (from: string, to: string, useGateway: boolean, atMs: number) =>
    planner({
      ship,
      from,
      to,
      useGateway,
      atMs,
      payload: 0,
      prices,
      selection,
      ...(fuel.stl === undefined ? {} : { stlFuel: fuel.stl }),
      ...(fuel.ftl === undefined ? {} : { ftlFuel: fuel.ftl }),
    });

  async function evaluateLeg(
    from: string,
    to: string,
    departAtMs: number,
  ): Promise<TimeDependentLegResult> {
    if (input.signal?.aborted) {
      firstError ??= '已取消估算';
      return { fatal: true };
    }
    const fromKey = from.toUpperCase();
    const toKey = to.toUpperCase();
    if (fromKey === toKey) {
      return { hours: 0 };
    }
    const bucket = Math.floor(departAtMs / MATRIX_CACHE_BUCKET_MS);
    const cacheKey = `${baseScopeKey}|${bucket}|${fromKey}>${toKey}`;
    const cached = useCache ? legHoursCache.get(cacheKey) : undefined;
    if (cached !== undefined) {
      return { hours: cached };
    }

    if (input.useGateway !== undefined) {
      const single = await evalSingle(from, to, input.useGateway, departAtMs);
      if (input.signal?.aborted) {
        firstError ??= '已取消估算';
        return { fatal: true };
      }
      if (single.inputIncomplete?.includes('飞船蓝图')) {
        firstError = single.message;
        firstMissing = single.inputIncomplete;
        return { fatal: true };
      }
      if (single.ok && isValidHours(single.best?.totalHours)) {
        const hours = single.best!.totalHours;
        if (useCache) {
          if (legHoursCache.size >= MATRIX_CACHE_MAX_ENTRIES) {
            legHoursCache.clear();
          }
          legHoursCache.set(cacheKey, hours);
        }
        return { hours };
      }
      if (firstError === undefined) {
        const items = single.inputIncomplete ?? [];
        firstMissing = items.length > 0 ? items : undefined;
        firstError =
          items.length > 0
            ? `${from} → ${to} 缺规划输入（${items.join('、')}）`
            : `${from} → ${to}：${single.message || '无法估算飞行时长'}`;
      }
      return {};
    }

    const gwPlan = await evalSingle(from, to, true, departAtMs);
    if (input.signal?.aborted) {
      firstError ??= '已取消估算';
      return { fatal: true };
    }
    // Blueprint is ship-global: abort early instead of repeating across every pair/path.
    if (gwPlan.inputIncomplete?.includes('飞船蓝图')) {
      firstError = gwPlan.message;
      firstMissing = gwPlan.inputIncomplete;
      return { fatal: true };
    }
    const gwOk = gwPlan.ok && isValidHours(gwPlan.best?.totalHours);
    const gwHours = gwOk ? gwPlan.best!.totalHours : undefined;
    const gwUsable = gwHours !== undefined && gwPlan.best?.feasible !== false;
    const usedGateway = gwPlan.route?.some(leg => leg.gate !== undefined) === true;

    let natHours: number | undefined;
    let natPlan: Awaited<ReturnType<typeof planFormulaFlight>> | undefined;
    if (!gwUsable || usedGateway) {
      natPlan = await evalSingle(from, to, false, departAtMs);
      if (input.signal?.aborted) {
        firstError ??= '已取消估算';
        return { fatal: true };
      }
      if (natPlan.ok && isValidHours(natPlan.best?.totalHours)) {
        natHours = natPlan.best!.totalHours;
      }
    }
    const natUsable = natHours !== undefined && natPlan?.best?.feasible !== false;

    let bestHours: number | undefined;
    if (gwUsable && natUsable) {
      const gwFeasible = gwPlan.best?.feasible === true;
      const natFeasible = natPlan?.best?.feasible === true;
      bestHours =
        gwFeasible !== natFeasible
          ? gwFeasible
            ? gwHours
            : natHours
          : Math.min(gwHours!, natHours!);
    } else {
      bestHours = gwUsable ? gwHours : natUsable ? natHours : undefined;
    }

    if (bestHours !== undefined) {
      if (useCache) {
        if (legHoursCache.size >= MATRIX_CACHE_MAX_ENTRIES) {
          legHoursCache.clear();
        }
        legHoursCache.set(cacheKey, bestHours);
      }
      return { hours: bestHours };
    }

    if (firstError === undefined) {
      const gwFailed = !gwPlan.ok || gwHours === undefined;
      const natFailed = natPlan !== undefined && (!natPlan.ok || natHours === undefined);
      let source = natPlan ?? gwPlan;
      if (gwFailed && !natFailed) {
        source = gwPlan;
      } else if (natFailed && !gwFailed && natPlan !== undefined) {
        source = natPlan;
      }
      const items = source.inputIncomplete ?? gwPlan.inputIncomplete ?? [];
      firstMissing = items.length > 0 ? items : undefined;
      const infeasible = gwPlan.best?.feasible === false || natPlan?.best?.feasible === false;
      firstError =
        items.length > 0
          ? `${from} → ${to} 缺规划输入（${items.join('、')}）`
          : `${from} → ${to}：${
              source.message ||
              gwPlan.message ||
              (infeasible ? '油量不足，无法执行该航线。' : '无法估算飞行时长')
            }`;
    }
    return {};
  }

  return {
    evaluateLeg,
    getError: () => firstError,
    getMissingInputs: () => firstMissing,
  };
}

async function createFastShortestLegEvaluator(
  input: {
    ship: PrunApi.Ship;
    nativeRoute?: boolean;
    useGateway?: boolean;
    cacheVersion?: string;
    signal?: AbortSignal;
  },
  nodes: readonly string[],
  exactTiming = false,
) {
  const { ship } = input;
  const selection = input.nativeRoute === true ? 'value' : 'balance';
  const fuel = departureFuel(ship, true);
  const gwMode = input.useGateway === undefined ? 'auto' : input.useGateway ? 'gw' : 'nat';
  const baseScopeKey = [
    ship.id,
    ship.blueprintNaturalId,
    Math.round(ship.condition * 1000),
    fuel.stl ?? '',
    fuel.ftl ?? '',
    selection,
    gwMode,
    starsVersion.value,
    orbitVersion.value,
    input.cacheVersion ?? '',
  ].join('|');

  let firstError: string | undefined;
  let firstMissing: string[] | undefined;

  if (input.signal?.aborted) {
    firstError = '已取消估算';
    return {
      evaluateLeg: (): TimeDependentLegResult => ({ fatal: true }),
      getError: () => firstError,
      getMissingInputs: () => firstMissing,
    };
  }

  const fast = await createFastFormulaHoursEvaluator({
    ship,
    naturalIds: nodes,
    payload: 0,
    selection,
    exactTiming,
    ...(input.useGateway === undefined ? {} : { useGateway: input.useGateway }),
    ...(fuel.stl === undefined ? {} : { stlFuel: fuel.stl }),
    ...(fuel.ftl === undefined ? {} : { ftlFuel: fuel.ftl }),
  });

  if (input.signal?.aborted) {
    firstError = '已取消估算';
    return {
      evaluateLeg: (): TimeDependentLegResult => ({ fatal: true }),
      getError: () => firstError,
      getMissingInputs: () => firstMissing,
    };
  }

  if (!fast.ok) {
    firstError = fast.message;
    firstMissing = fast.inputIncomplete;
    return {
      evaluateLeg: (): TimeDependentLegResult => ({ fatal: true }),
      getError: () => firstError,
      getMissingInputs: () => firstMissing,
    };
  }

  const evaluateLeg = (from: string, to: string, departAtMs: number): TimeDependentLegResult => {
    if (input.signal?.aborted) {
      firstError ??= '已取消估算';
      return { fatal: true };
    }
    const fromKey = from.toUpperCase();
    const toKey = to.toUpperCase();
    if (fromKey === toKey) {
      return { hours: 0 };
    }
    const invKey = `${baseScopeKey}|inv|${fromKey}>${toKey}`;
    const invCached = legHoursCache.get(invKey);
    if (invCached !== undefined) {
      return { hours: invCached };
    }
    const tdCacheKey = exactTiming
      ? `${baseScopeKey}|t:${departAtMs}|${fromKey}>${toKey}`
      : `${baseScopeKey}|${Math.floor(departAtMs / MATRIX_CACHE_BUCKET_MS)}|${fromKey}>${toKey}`;
    const cached = legHoursCache.get(tdCacheKey);
    if (cached !== undefined) {
      return { hours: cached };
    }

    const res = fast.evaluateShortestLeg(from, to, departAtMs);
    if (res.fatal === true) {
      firstError ??= res.message;
      firstMissing ??= res.inputIncomplete;
      return { fatal: true };
    }
    if (res.ok && isValidHours(res.hours)) {
      if (legHoursCache.size >= MATRIX_CACHE_MAX_ENTRIES) {
        legHoursCache.clear();
      }
      legHoursCache.set(res.timeDependent === false ? invKey : tdCacheKey, res.hours);
      return { hours: res.hours };
    }
    if (firstError === undefined) {
      const items = res.inputIncomplete ?? [];
      firstMissing = items.length > 0 ? items : undefined;
      firstError =
        items.length > 0
          ? `${from} → ${to} 缺规划输入（${items.join('、')}）`
          : `${from} → ${to}：${res.message || '无法估算飞行时长'}`;
    }
    return {};
  };

  return {
    evaluateLeg,
    getError: () => firstError,
    getMissingInputs: () => firstMissing,
  };
}

// Estimates directed pairwise flight hours across {origin, ...stops} at a fixed startAtMs.
// For each leg, automatically compares gateway-enabled vs natural FTL and picks the shorter time.
export async function estimateChainFlightTimeMatrix(
  input: ChainFlightTimeMatrixInput,
  planner: typeof planFormulaFlight = planFormulaFlight,
): Promise<ChainFlightTimeMatrixResult> {
  const { origin, stops } = input;
  const startAtMs = input.startAtMs ?? gameNow();

  const nodes: string[] = [];
  const seen = new Set<string>();
  const addNode = (id: string) => {
    const trimmed = id.trim();
    const key = trimmed.toUpperCase();
    if (key !== '' && !seen.has(key)) {
      seen.add(key);
      nodes.push(trimmed);
    }
  };
  addNode(origin);
  for (const stop of stops) {
    addNode(stop.naturalId);
  }

  const hours: Record<string, Record<string, number>> = {};
  if (nodes.length < 2) {
    return { ok: true, hours };
  }

  const evaluator =
    planner === planFormulaFlight
      ? await createFastShortestLegEvaluator(input, nodes)
      : createShortestLegEvaluator(input, planner);
  let failedCount = 0;

  for (const from of nodes) {
    const fromKey = from.toUpperCase();
    for (const to of nodes) {
      const toKey = to.toUpperCase();
      if (fromKey === toKey) {
        continue;
      }
      const raw = evaluator.evaluateLeg(from, to, startAtMs);
      const res = raw instanceof Promise ? await raw : raw;
      if (res.fatal === true) {
        const error = evaluator.getError();
        const missingInputs = evaluator.getMissingInputs();
        return {
          ok: false,
          hours: {},
          ...(error !== undefined ? { error } : {}),
          ...(missingInputs !== undefined ? { missingInputs } : {}),
        };
      }
      if (res.hours !== undefined) {
        let row = hours[fromKey];
        if (row === undefined) {
          row = {};
          hours[fromKey] = row;
        }
        row[toKey] = res.hours;
      } else {
        failedCount++;
      }
    }
  }

  const error = evaluator.getError();
  const missingInputs = evaluator.getMissingInputs();
  return {
    ok: failedCount === 0,
    hours,
    ...(error !== undefined ? { error } : {}),
    ...(missingInputs !== undefined ? { missingInputs } : {}),
  };
}

// Finds the optimal closed-loop waypoint order using time-dependent flight durations:
// advances departure timestamp leg-by-leg so moving planets along their orbits are evaluated
// at actual arrival/departure times, while comparing gateway vs natural FTL per leg.
export async function findOptimalFlightTimeOrder(
  input: OptimalFlightTimeOrderInput,
  planner: typeof planFormulaFlight = planFormulaFlight,
): Promise<OptimalFlightTimeOrderResult> {
  const startAtMs = input.startAtMs ?? gameNow();
  const ids = input.stops.map(x => x.naturalId);
  if (ids.length <= 1) {
    return { ok: true, order: ids, totalHours: 0, hours: {} };
  }
  const nodes = [input.origin, ...ids];
  if (planner === planFormulaFlight) {
    const exactTiming = ids.length <= TD_EXACT_DFS_LIMIT;
    const evaluator = await createFastShortestLegEvaluator(input, nodes, exactTiming);
    const solved = solveTimeDependentFlightOrderSync({
      ids,
      originNaturalId: input.origin,
      startAtMs,
      edges: input.edges ?? [],
      comparePlanets: input.comparePlanets ?? ((a, b) => a.localeCompare(b)),
      ...(input.baseSystems === undefined ? {} : { baseSystems: input.baseSystems }),
      evaluateLeg: evaluator.evaluateLeg,
      signal: input.signal,
    });
    const error = evaluator.getError();
    const missingInputs = evaluator.getMissingInputs();
    return {
      ok: solved.ok,
      order: solved.order,
      totalHours: solved.totalHours,
      hours: solved.staticLegHours,
      ...(error !== undefined ? { error } : {}),
      ...(missingInputs !== undefined ? { missingInputs } : {}),
    };
  }
  const evaluator = createShortestLegEvaluator(input, planner);
  const solved = await solveTimeDependentFlightOrder({
    ids,
    originNaturalId: input.origin,
    startAtMs,
    edges: input.edges ?? [],
    comparePlanets: input.comparePlanets ?? ((a, b) => a.localeCompare(b)),
    ...(input.baseSystems === undefined ? {} : { baseSystems: input.baseSystems }),
    evaluateLeg: evaluator.evaluateLeg,
    signal: input.signal,
  });
  const error = evaluator.getError();
  const missingInputs = evaluator.getMissingInputs();
  return {
    ok: solved.ok,
    order: solved.order,
    totalHours: solved.totalHours,
    hours: solved.staticLegHours,
    ...(error !== undefined ? { error } : {}),
    ...(missingInputs !== undefined ? { missingInputs } : {}),
  };
}
