// 单段航线的一次公式规划：把「停靠船 + 起终点 + 油量/载重 + 时刻」收敛成一套方案，
// 供 SFC 自动联动（写滑块）与 FLEET（环线时长、原生航点档位）共用。
//
// 与 XIT FTC 面板的关系：面板自己持有玩家输入（蓝图/载重/余油/时刻），直接调
// formula-options.calculateFormulaOptions；本模块是同一函数在「无面板、后台」场景下的入口，
// 输入来自 store（ships / blueprints / orbit / routes / planet-environment）。
//
// 判缺口径：几何、环境或星图不全时**返回 inputIncomplete 而不是退化数值** ——
// SFC 按此跳过滑块写入（宁可不动，也不写错值），FLEET 按此标缺。
import { blueprintsStore } from '@src/infrastructure/prun-api/data/blueprints';
import { createFlightRouteFinder } from '@src/core/flight/route';
import {
  flightConditionMultiplier,
  stlAcceleration,
  stlFuelMassPerUnit,
} from '@src/core/flight/stl';
import {
  buildGatewayLegs,
  FlightFuelError,
  FlightInputError,
  selectFormulaRoute,
  type FlightBlueprint,
  type FlightInputs,
  type FlightRequest,
  type FormulaBatchShipCache,
  type FormulaFlight,
  type FormulaFlightPrecomputed,
  type GatewayLeg,
} from '@src/infrastructure/fio/flight-formula';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { gameNow } from '@src/infrastructure/fio/orbit';
import { sleep } from '@src/utils/sleep';
import {
  loadFormulaBatchInputs,
  loadFormulaInputs,
  pairInputsFromBatch,
  type FormulaBatchInputs,
} from './formula-inputs';
import {
  calculateFormulaOptions,
  clampReactorUsage,
  compileFastFormulaPairEvaluator,
  type CompiledFastFormulaPairEvaluator,
  type FormulaOption,
  type FormulaPrices,
  type FormulaSelection,
} from './formula-options';
import { shipFuelRemainingFor } from './ship-fuel';

export interface FormulaPlanRequest {
  ship: PrunApi.Ship;
  // 起终点实体（naturalId，如 HRT / VH-331g）。
  from: string;
  to: string;
  useGateway: boolean;
  // 出发时刻（游戏世界时间）；缺省当前游戏时刻。
  atMs?: number;
  // 规划载重（t）。缺省按飞船当前质量反推（含已装货）。
  payload?: number;
  // 出发时两类油缸余量（u）。缺省读油罐 store 实测。
  stlFuel?: number;
  ftlFuel?: number;
  // 固定档位：给定 fuel 时不扫网格，只算这一档（燃料默认 0.5，反应堆默认不低于蓝图下限的 0.5）。
  fuel?: number;
  reactor?: number;
  prices?: Partial<FormulaPrices>;
  // 'value' 仅用于原生 RT：按整数档在油量足够的方案中选性价比档。
  selection?: FormulaSelection;
  // Optional preloaded batch inputs (reused across legs of a multi-stop route to avoid
  // repeating endpoint resolution, orbit checks, and 698-star cloning per leg).
  preloadedBatch?: FormulaBatchInputs;
}

export interface FormulaPlan {
  ok: boolean;
  message: string;
  // 非空 = 输入缺失，方案不可信：SFC 不得写滑块，FLEET 按缺项显示。
  inputIncomplete?: string[];
  insufficientFuel?: boolean;
  best?: FormulaOption;
  options?: FormulaOption[];
  request?: FlightRequest;
  route?: FormulaFlight['route'];
  reactorRelevant: boolean;
  remaining?: { stlRemaining: number; ftlRemaining: number; stlCap: number; ftlCap: number };
}

// 蓝图可能还没到：blueprintsStore 只含已加载的公司蓝图，首次访问会触发 BLU 请求。
// 与旧 ftc-compute.ensureShipBlueprint 同口径：等最多 6 s。失败按「缺飞船蓝图」判缺，
// 并记一次 60 s 的负缓存，避免 FLEET 多段估算每段都白等 6 s。
const BLUEPRINT_WAIT_MS = 6000;
const BLUEPRINT_MISS_TTL_MS = 60_000;
const blueprintMisses = new Map<string, number>();

async function blueprintOf(ship: PrunApi.Ship): Promise<FlightBlueprint | undefined> {
  const id = ship.blueprintNaturalId;
  // blueprintsStore 的蓝图结构与 FlightBlueprint 逐字段一致（面板同样直接使用）。
  const loaded = blueprintsStore.getByNaturalId(id) as unknown as FlightBlueprint | undefined;
  if (loaded !== undefined) {
    return loaded;
  }
  const missedAt = blueprintMisses.get(id);
  if (missedAt !== undefined && Date.now() - missedAt < BLUEPRINT_MISS_TTL_MS) {
    return undefined;
  }
  const deadline = Date.now() + BLUEPRINT_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(100);
    const value = blueprintsStore.getByNaturalId(id) as unknown as FlightBlueprint | undefined;
    if (value !== undefined) {
      blueprintMisses.delete(id);
      return value;
    }
  }
  blueprintMisses.set(id, Date.now());
  return undefined;
}

// 飞船当前质量减去空重与两类燃料重量 = 已装货重量（t）。
function payloadOf(ship: PrunApi.Ship, stlFuel: number, ftlFuel: number, ftlWeight: number) {
  const fuelMass = stlFuelMassPerUnit * stlFuel + ftlWeight * ftlFuel;
  return Math.max(0, ship.mass - ship.operatingEmptyMass - fuelMass);
}

export async function planFormulaFlight(input: FormulaPlanRequest): Promise<FormulaPlan> {
  const { ship, from, to } = input;
  const atMs = input.atMs ?? gameNow();
  const blueprint = await blueprintOf(ship);
  if (blueprint === undefined) {
    return {
      ok: false,
      message: '缺少飞船蓝图数据（先在 BLU 打开蓝图列表；非本公司蓝图无法用于计算）',
      inputIncomplete: ['飞船蓝图'],
      reactorRelevant: false,
    };
  }
  const remaining = shipFuelRemainingFor(ship);
  const stlKnown = input.stlFuel !== undefined || remaining.stlCap > 0;
  const ftlKnown = input.ftlFuel !== undefined || remaining.ftlCap > 0;
  const stlFuel = input.stlFuel ?? (remaining.stlCap > 0 ? remaining.stlRemaining : 0);
  const ftlFuel = input.ftlFuel ?? (remaining.ftlCap > 0 ? remaining.ftlRemaining : 0);
  const ftlWeight = blueprint.performance.ftlFuelMaterial?.weight ?? 0;
  const payload = input.payload ?? payloadOf(ship, stlFuel, ftlFuel, ftlWeight);
  let loaded: { input: FlightInputs; origin: string; destination: string };
  if (input.preloadedBatch !== undefined) {
    const paired = pairInputsFromBatch(input.preloadedBatch, from, to, input.useGateway);
    if ('error' in paired) {
      return {
        ok: false,
        message: paired.error,
        inputIncomplete: [paired.error],
        reactorRelevant: false,
        remaining,
      };
    }
    loaded = paired;
  } else {
    try {
      loaded = await loadFormulaInputs(from, to, input.useGateway);
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        inputIncomplete: [error instanceof Error ? error.message : String(error)],
        reactorRelevant: false,
        remaining,
      };
    }
  }
  const minReactor = blueprint.performance.minReactorUsage;
  const request: FlightRequest = {
    origin: loaded.origin,
    destination: loaded.destination,
    landing: true,
    payload,
    condition: ship.condition,
    stlFuel,
    ftlFuel,
    fuelUsageFactor: input.fuel ?? 0.5,
    reactorUsageFactor: input.reactor ?? clampReactorUsage(undefined, minReactor) ?? 0.5,
    preferences: { useGateways: input.useGateway, ftlPreference: 'LEAST_JUMPS' },
  };
  const optimize = input.fuel === undefined;
  try {
    const { best, options } = calculateFormulaOptions(
      request,
      blueprint,
      loaded.input,
      atMs,
      { stl: input.prices?.stl, ftl: input.prices?.ftl, time: input.prices?.time ?? 0 },
      optimize,
      input.selection,
    );
    const insufficientFuel = input.selection === 'value' && !best.feasible;
    const unknownTanks = [
      best.stlShortage > 0 && !stlKnown ? 'STL 油箱数据' : undefined,
      best.ftlShortage > 0 && !ftlKnown ? 'FTL 油箱数据' : undefined,
    ].filter(x => x !== undefined);
    if (insufficientFuel && unknownTanks.length > 0) {
      return {
        ok: false,
        message: `缺少${unknownTanks.join('、')}，无法核对出发余油。`,
        inputIncomplete: unknownTanks,
        reactorRelevant: best.reactorRelevant,
        remaining,
      };
    }
    const shortages = [
      best.stlShortage > 0 ? `STL 缺 ${Math.ceil(best.stlShortage)} u` : undefined,
      best.ftlShortage > 0 ? `FTL 缺 ${Math.ceil(best.ftlShortage)} u` : undefined,
    ].filter(x => x !== undefined);
    return {
      ok: !insufficientFuel,
      message: insufficientFuel ? `已扫描的档位均油量不足（${shortages.join('、')}）。` : '',
      insufficientFuel,
      best,
      options,
      request: { ...request, origin: loaded.origin, destination: loaded.destination },
      route: best.route,
      reactorRelevant: best.reactorRelevant,
      remaining,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (input.selection === 'value' && error instanceof FlightFuelError) {
      if (!stlKnown) {
        return {
          ok: false,
          message: '缺少 STL 油箱数据，无法核对出发余油。',
          inputIncomplete: ['STL 油箱数据'],
          reactorRelevant: false,
          remaining,
        };
      }
      return { ok: false, message, insufficientFuel: true, reactorRelevant: false, remaining };
    }
    if (error instanceof FlightInputError) {
      return { ok: false, message, inputIncomplete: [message], reactorRelevant: false, remaining };
    }
    // 编程错误不是「缺输入」：不能让它变成 inputIncomplete，否则 SFC 静默跳过、FLEET 标缺，
    // 真正的 bug 就没人看见。这里如实报告失败并留一条控制台记录。
    console.error('[rprun] planFormulaFlight 计算失败', error);
    return { ok: false, message: `公式计算失败：${message}`, reactorRelevant: false, remaining };
  }
}

// SFC 联动按船注册号调用（面板/动作只持有 registration）。
export async function planFormulaFlightForRegistration(
  input: Omit<FormulaPlanRequest, 'ship'> & { shipRegistration: string },
): Promise<FormulaPlan> {
  const ship = shipsStore.getByRegistration(input.shipRegistration);
  if (ship === undefined) {
    return {
      ok: false,
      message: '请选择停靠中的飞船',
      inputIncomplete: ['停靠中的飞船'],
      reactorRelevant: false,
    };
  }
  const rest: FormulaPlanRequest = { ...input, ship };
  return planFormulaFlight(rest);
}

export interface FastFlightHoursRequest {
  ship: PrunApi.Ship;
  naturalIds: readonly string[];
  payload?: number;
  stlFuel?: number;
  ftlFuel?: number;
  selection?: FormulaSelection;
  // When undefined, automatically compares gateway-enabled vs natural FTL and returns the shorter time.
  // When explicitly boolean, evaluates only that gateway preference (e.g. multi-ship allocation timings).
  useGateway?: boolean;
  // When true, caches time-dependent legs by exact departure timestamp instead of adaptive buckets.
  exactTiming?: boolean;
  preloadedBatch?: FormulaBatchInputs;
}

export interface FastLegHoursResult {
  ok: boolean;
  hours?: number;
  timeDependent?: boolean;
  message?: string;
  inputIncomplete?: string[];
  fatal?: boolean;
}

export interface FastFormulaHoursEvaluator {
  ok: boolean;
  message?: string;
  inputIncomplete?: string[];
  evaluateShortestLeg: (from: string, to: string, atMs: number) => FastLegHoursResult;
}

// Preloads blueprint, orbits, environments, stars, and gateways once, then exposes a
// synchronous shortest-time (auto gateway vs natural) evaluator for FLEET route search.
export async function createFastFormulaHoursEvaluator(
  input: FastFlightHoursRequest,
): Promise<FastFormulaHoursEvaluator> {
  const { ship } = input;
  const selection = input.selection ?? 'balance';
  const blueprint = await blueprintOf(ship);
  if (blueprint === undefined) {
    const message = '缺少飞船蓝图数据（先在 BLU 打开蓝图列表；非本公司蓝图无法用于计算）';
    const inputIncomplete = ['飞船蓝图'];
    return {
      ok: false,
      message,
      inputIncomplete,
      evaluateShortestLeg: () => ({ ok: false, fatal: true, message, inputIncomplete }),
    };
  }
  const remaining = shipFuelRemainingFor(ship);
  const stlKnown = input.stlFuel !== undefined || remaining.stlCap > 0;
  const ftlKnown = input.ftlFuel !== undefined || remaining.ftlCap > 0;
  const stlFuel = input.stlFuel ?? (remaining.stlCap > 0 ? remaining.stlRemaining : 0);
  const ftlFuel = input.ftlFuel ?? (remaining.ftlCap > 0 ? remaining.ftlRemaining : 0);
  const ftlWeight = blueprint.performance.ftlFuelMaterial?.weight ?? 0;
  const payload = input.payload ?? payloadOf(ship, stlFuel, ftlFuel, ftlWeight);
  const minReactor = blueprint.performance.minReactorUsage;
  const defaultReactor = clampReactorUsage(undefined, minReactor) ?? 0.5;

  const batch =
    input.preloadedBatch ??
    (await loadFormulaBatchInputs(input.naturalIds, input.useGateway !== false));
  const gatewayLegs = buildGatewayLegs(blueprint, batch);
  const noGatewayLegs: GatewayLeg[] = [];
  const gwRouteFinder = createFlightRouteFinder(batch.stars, gatewayLegs, 'LEAST_JUMPS');
  const natRouteFinder = createFlightRouteFinder(batch.stars, noGatewayLegs, 'LEAST_JUMPS');
  const routeCache = new Map<string, ReturnType<typeof selectFormulaRoute> | Error>();
  const vectorCache = new Map<string, { x: number; y: number; z: number; length: number }>();
  const timeInvariantCache = new Map<string, number>();

  // Pre-validate ship-wide constants once for the entire route search.
  const p = blueprint.performance;
  const engine = blueprint.selections.find(x => x.type === 'STL_ENGINE' && x.amount > 0);
  const flow = engine?.modifiers.find(x => x.type === 'STL_USAGE')?.value;
  const ftlFuelWeight = p.ftlFuelMaterial?.weight;
  const ftlFuelWeightValid =
    typeof ftlFuelWeight === 'number' && Number.isFinite(ftlFuelWeight) && ftlFuelWeight >= 0;
  const acceleration = ftlFuelWeightValid
    ? stlAcceleration(p, {
        payload,
        stlFuel,
        ftlFuel,
        condition: ship.condition,
      })
    : Number.NaN;
  const power = blueprint.selections
    .find(x => x.type === 'FTL_REACTOR' && x.amount > 0)
    ?.modifiers.find(x => x.type === 'FTL_POWER')?.value;
  const shipValid =
    Number.isFinite(payload) &&
    payload >= 0 &&
    Number.isFinite(ship.condition) &&
    ship.condition >= 0 &&
    ship.condition <= 1 &&
    Number.isFinite(p.storeCapacityWeight) &&
    payload <= p.storeCapacityWeight &&
    Number.isFinite(stlFuel) &&
    stlFuel >= 0 &&
    stlFuel <= p.stlFuelCapacity &&
    Number.isFinite(ftlFuel) &&
    ftlFuel >= 0 &&
    ftlFuel <= p.ftlFuelCapacity &&
    ftlFuelWeightValid &&
    p.operatingEmptyMass > 0 &&
    flow !== undefined &&
    flow > 0 &&
    Number.isFinite(acceleration) &&
    acceleration > 0;
  const batchCache: FormulaBatchShipCache | undefined = shipValid
    ? {
        flow,
        fuelSaving: engine?.option === 'STL_ENGINE_FUEL_SAVING',
        power,
        acceleration,
        condMult: flightConditionMultiplier(ship.condition),
        surfaceCache: new Map(),
        circularMinCache: new Map(),
      }
    : undefined;

  type SingleModeOutcome = {
    ok: boolean;
    hours?: number;
    minPossibleHours?: number;
    usedGateway: boolean;
    timeDependent: boolean;
    feasible?: boolean;
    message?: string;
    inputIncomplete?: string[];
  };
  const modeInvariantCache = new Map<string, SingleModeOutcome>();
  const modeBucketCache = new Map<string, SingleModeOutcome>();
  const compiledPairCache = new Map<string, CompiledFastFormulaPairEvaluator | SingleModeOutcome>();

  const getCompiledPair = (
    modeKey: string,
    from: string,
    to: string,
    useGateway: boolean,
  ): CompiledFastFormulaPairEvaluator | SingleModeOutcome => {
    const existing = compiledPairCache.get(modeKey);
    if (existing !== undefined) {
      return existing;
    }
    const paired = pairInputsFromBatch(batch, from, to, useGateway);
    if ('error' in paired) {
      const fail: SingleModeOutcome = {
        ok: false,
        usedGateway: false,
        timeDependent: false,
        message: paired.error,
        inputIncomplete: [paired.error],
      };
      compiledPairCache.set(modeKey, fail);
      return fail;
    }
    const request: FlightRequest = {
      origin: paired.origin,
      destination: paired.destination,
      landing: true,
      payload,
      condition: ship.condition,
      stlFuel,
      ftlFuel,
      fuelUsageFactor: 0.5,
      reactorUsageFactor: defaultReactor,
      preferences: { useGateways: useGateway, ftlPreference: 'LEAST_JUMPS' },
    };
    const [fromEp, toEp] = paired.input.orbit.endpoints;
    const fromSys = fromEp?.systemId;
    const toSys = toEp?.systemId;
    let route: ReturnType<typeof selectFormulaRoute>;
    if (fromSys !== undefined && toSys !== undefined && fromSys === toSys) {
      route = [];
    } else {
      const routeKey = `${fromSys ?? ''}>${toSys ?? ''}:${useGateway ? 1 : 0}`;
      const cachedRoute = routeCache.get(routeKey);
      if (cachedRoute !== undefined) {
        if (cachedRoute instanceof Error) {
          const fail: SingleModeOutcome = {
            ok: false,
            usedGateway: false,
            timeDependent: false,
            message: cachedRoute.message,
            inputIncomplete:
              cachedRoute instanceof FlightInputError ? [cachedRoute.message] : undefined,
          };
          compiledPairCache.set(modeKey, fail);
          return fail;
        }
        route = cachedRoute;
      } else {
        try {
          if (fromSys === undefined || toSys === undefined) {
            throw new FlightInputError('缺少起终点星系');
          }
          const found = useGateway ? gwRouteFinder(fromSys, toSys) : natRouteFinder(fromSys, toSys);
          if (found === undefined) {
            throw new FlightInputError('星图中没有可达航线，请刷新原生星图或检查网关连接');
          }
          route = found;
          routeCache.set(routeKey, route);
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          routeCache.set(routeKey, err);
          const fail: SingleModeOutcome = {
            ok: false,
            usedGateway: false,
            timeDependent: false,
            message: err.message,
            inputIncomplete: err instanceof FlightInputError ? [err.message] : undefined,
          };
          compiledPairCache.set(modeKey, fail);
          return fail;
        }
      }
    }

    // Only share time-invariant data across timestamps; timestamp-dependent caches
    // (instantaneous orbital minimums and departure distances) must not cross atTime() calls.
    const precomputed: FormulaFlightPrecomputed = {
      route,
      starPositions: batch.starPositions,
      vectorCache,
      batchCache,
    };
    try {
      const compiled = compileFastFormulaPairEvaluator(
        request,
        blueprint,
        paired.input,
        selection,
        precomputed,
      );
      compiledPairCache.set(modeKey, compiled);
      return compiled;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let fail: SingleModeOutcome;
      if (selection === 'value' && error instanceof FlightFuelError) {
        fail = !stlKnown
          ? {
              ok: false,
              usedGateway: false,
              timeDependent: false,
              message: '缺少 STL 油箱数据，无法核对出发余油。',
              inputIncomplete: ['STL 油箱数据'],
            }
          : { ok: false, usedGateway: false, timeDependent: false, message };
      } else if (error instanceof FlightInputError) {
        fail = {
          ok: false,
          usedGateway: false,
          timeDependent: false,
          message,
          inputIncomplete: [message],
        };
      } else {
        console.error('[rprun] createFastFormulaHoursEvaluator 计算失败', error);
        fail = {
          ok: false,
          usedGateway: false,
          timeDependent: false,
          message: `公式计算失败：${message}`,
        };
      }
      compiledPairCache.set(modeKey, fail);
      return fail;
    }
  };

  const evalSingleMode = (
    from: string,
    to: string,
    useGateway: boolean,
    atMs: number,
  ): SingleModeOutcome => {
    const modeKey = `${from.trim().toUpperCase()}>${to.trim().toUpperCase()}:${useGateway ? 1 : 0}`;
    const invHit = modeInvariantCache.get(modeKey);
    if (invHit !== undefined) {
      return invHit;
    }
    const compiled = getCompiledPair(modeKey, from, to, useGateway);
    if (!('evaluateAt' in compiled)) {
      modeInvariantCache.set(modeKey, compiled);
      return compiled;
    }
    const bucketKey = compiled.timeDependent
      ? input.exactTiming === true
        ? `${modeKey}|t:${atMs}`
        : `${modeKey}|${Math.floor(atMs / compiled.bucketMs)}`
      : undefined;
    if (bucketKey !== undefined) {
      const bucketHit = modeBucketCache.get(bucketKey);
      if (bucketHit !== undefined) {
        return bucketHit;
      }
    }

    try {
      const res = compiled.evaluateAt(atMs);
      const usedGateway = compiled.usedGateway;
      const insufficientFuel = selection === 'value' && !res.feasible;
      if (insufficientFuel) {
        const unknownTanks = [
          res.stlShortage > 0 && !stlKnown ? 'STL 油箱数据' : undefined,
          res.ftlShortage > 0 && !ftlKnown ? 'FTL 油箱数据' : undefined,
        ].filter((x): x is string => x !== undefined);
        const fail: SingleModeOutcome =
          unknownTanks.length > 0
            ? {
                ok: false,
                usedGateway,
                timeDependent: res.timeDependent,
                message: `缺少${unknownTanks.join('、')}，无法核对出发余油。`,
                inputIncomplete: unknownTanks,
              }
            : {
                ok: false,
                usedGateway,
                timeDependent: res.timeDependent,
                message: `已扫描的档位均油量不足（${[
                  res.stlShortage > 0 ? `STL 缺 ${Math.ceil(res.stlShortage)} u` : undefined,
                  res.ftlShortage > 0 ? `FTL 缺 ${Math.ceil(res.ftlShortage)} u` : undefined,
                ]
                  .filter((x): x is string => x !== undefined)
                  .join('、')}）。`,
              };
        if (!res.timeDependent) {
          modeInvariantCache.set(modeKey, fail);
        } else if (bucketKey !== undefined) {
          modeBucketCache.set(bucketKey, fail);
        }
        return fail;
      }
      const success: SingleModeOutcome = {
        ok: true,
        hours: res.totalHours,
        minPossibleHours: res.minPossibleHours,
        usedGateway,
        timeDependent: res.timeDependent,
        feasible: res.feasible,
      };
      if (!res.timeDependent) {
        modeInvariantCache.set(modeKey, success);
      } else if (bucketKey !== undefined) {
        modeBucketCache.set(bucketKey, success);
      }
      return success;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Preserve compiled time-dependence & lower bound so a transient fuel/phase failure
      // at one departure time does not permanently exclude a time-dependent mode.
      const td = compiled.timeDependent;
      const minPossibleHours = compiled.minPossibleHours;
      const usedGateway = compiled.usedGateway;
      if (error instanceof FlightFuelError) {
        if (selection === 'value' && !stlKnown) {
          return {
            ok: false,
            usedGateway,
            timeDependent: false,
            message: '缺少 STL 油箱数据，无法核对出发余油。',
            inputIncomplete: ['STL 油箱数据'],
          };
        }
        return { ok: false, usedGateway, timeDependent: td, minPossibleHours, message };
      }
      if (error instanceof FlightInputError) {
        return {
          ok: false,
          usedGateway,
          timeDependent: false,
          message,
          inputIncomplete: [message],
        };
      }
      console.error('[rprun] createFastFormulaHoursEvaluator 计算失败', error);
      return {
        ok: false,
        usedGateway,
        timeDependent: td,
        minPossibleHours,
        message: `公式计算失败：${message}`,
      };
    }
  };

  const evaluateShortestLeg = (from: string, to: string, atMs: number): FastLegHoursResult => {
    const fromKey = from.trim().toUpperCase();
    const toKey = to.trim().toUpperCase();
    if (fromKey === toKey) {
      return { ok: true, hours: 0, timeDependent: false };
    }
    const pairKey = `${fromKey}>${toKey}`;
    const invariant = timeInvariantCache.get(pairKey);
    if (invariant !== undefined) {
      return { ok: true, hours: invariant, timeDependent: false };
    }

    if (input.useGateway !== undefined) {
      const single = evalSingleMode(from, to, input.useGateway, atMs);
      if (
        single.ok &&
        single.hours !== undefined &&
        Number.isFinite(single.hours) &&
        single.hours > 0
      ) {
        if (!single.timeDependent) {
          timeInvariantCache.set(pairKey, single.hours);
        }
        return { ok: true, hours: single.hours, timeDependent: single.timeDependent };
      }
      return { ok: false, message: single.message, inputIncomplete: single.inputIncomplete };
    }

    const gw = evalSingleMode(from, to, true, atMs);
    const gwHours =
      gw.ok && gw.hours !== undefined && Number.isFinite(gw.hours) && gw.hours > 0
        ? gw.hours
        : undefined;

    let nat: ReturnType<typeof evalSingleMode> | undefined;
    let natHours: number | undefined;
    if (gwHours === undefined || gw.usedGateway) {
      nat = evalSingleMode(from, to, false, atMs);
      if (nat.ok && nat.hours !== undefined && Number.isFinite(nat.hours) && nat.hours > 0) {
        natHours = nat.hours;
      }
    }

    const gwUsable = gwHours !== undefined && gw.feasible !== false;
    const natUsable = natHours !== undefined && nat?.feasible !== false;
    let bestHours: number | undefined;
    if (gwUsable && natUsable) {
      const gwFeasible = gw.feasible === true;
      const natFeasible = nat?.feasible === true;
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
      // If feasible time-invariant natural FTL already beats the gateway route's irreducible
      // fixed floor, gateway can never win at any orbital phase, so cache the pair permanently.
      const natStrictlyDominatesGw =
        natHours !== undefined &&
        nat !== undefined &&
        nat.feasible === true &&
        !nat.timeDependent &&
        gw.minPossibleHours !== undefined &&
        natHours <= gw.minPossibleHours;
      // Preserve time-dependence even if one mode failed at this timestamp (e.g. tight STL budget),
      // since a time-dependent mode may become feasible and faster at another orbital phase.
      const timeDependent =
        !natStrictlyDominatesGw && (gw.timeDependent || (nat !== undefined && nat.timeDependent));
      if (!timeDependent) {
        timeInvariantCache.set(pairKey, bestHours);
      }
      return { ok: true, hours: bestHours, timeDependent };
    }

    const gwFailed = !gw.ok || gwHours === undefined;
    const natFailed = nat !== undefined && (!nat.ok || natHours === undefined);
    let source = nat ?? gw;
    if (gwFailed && !natFailed) {
      source = gw;
    } else if (natFailed && !gwFailed && nat !== undefined) {
      source = nat;
    }
    const infeasible = gw.feasible === false || nat?.feasible === false;
    return {
      ok: false,
      message:
        source.message ||
        (source === nat ? gw.message : nat?.message) ||
        (infeasible ? '油量不足，无法执行该航线。' : undefined),
      inputIncomplete: source.inputIncomplete ?? gw.inputIncomplete,
    };
  };

  return { ok: true, evaluateShortestLeg };
}
