import {
  findBalanceOption,
  MARGINAL_RETENTION,
  pickBestValueOption,
} from '@src/core/flight/fuel-options';
import {
  compileFastFlightPair,
  FlightFuelError,
  FlightInputError,
  gatewayRouteAvailable,
  predictFormulaFlight,
  selectFormulaRoute,
  type FastFtlPoint,
  type FastStlPoint,
  type FlightBlueprint,
  type FlightInputs,
  type FlightRequest,
  type FormulaFlight,
  type FormulaFlightPrecomputed,
  type FormulaSegment,
} from '@src/infrastructure/fio/flight-formula';

export function clampReactorUsage(
  current: number | undefined,
  minReactorUsage: number | undefined,
): number | undefined {
  if (minReactorUsage === undefined || !Number.isFinite(minReactorUsage)) {
    return current;
  }
  const floor = Math.min(1, Math.max(0, minReactorUsage));
  if (current === undefined || !Number.isFinite(current)) {
    return Math.min(1, Math.max(0.5, floor));
  }
  return Math.min(1, Math.max(floor, current));
}

export function segmentReactorUsage(
  option: Pick<FormulaOption, 'reactor' | 'reactorRelevant'>,
  segment: Pick<FormulaSegment, 'type' | 'ftlFuel'>,
): number | undefined {
  if (!option.reactorRelevant) {
    return undefined;
  }
  // DEPARTURE duration is STL-only; mark it only when the first jump charges >= 1 u FTL fuel.
  return segment.type === 'JUMP' || segment.type === 'CHARGE' || segment.ftlFuel > 0
    ? option.reactor
    : undefined;
}

export interface FormulaPrices {
  stl?: number;
  ftl?: number;
  time: number;
}

export interface FormulaOption extends FormulaFlight {
  fuel: number;
  reactor: number;
  totalHours: number;
  fuelCost?: number;
  totalCost?: number;
}

export type FormulaSelection = 'balance' | 'value';

const COARSE_FUEL_GRID = Array.from({ length: 20 }, (_, i) => (i + 1) / 20);
const FINE_FUEL_GRID = Array.from({ length: 96 }, (_, i) => (i + 5) / 100);
const REACTOR_STEP_SCALE = 1000;

function optionKey(fuel: number, reactor: number) {
  return `${Math.round(fuel * 100)}:${Math.round(reactor * 1_000_000)}`;
}

function coarseReactorGrid(minimum: number) {
  return [...new Set([minimum, ...COARSE_FUEL_GRID.filter(x => x > minimum)])];
}

function fineReactorWindow(minimum: number, center: number, radius = 0.05) {
  const low = Math.max(minimum, center - radius);
  const high = Math.min(1, center + radius);
  const values = new Set<number>();
  if (low <= minimum + 1e-9) {
    values.add(minimum);
  }
  const start = Math.ceil(low * REACTOR_STEP_SCALE - 1e-9);
  const end = Math.floor(high * REACTOR_STEP_SCALE + 1e-9);
  for (let i = start; i <= end; i++) {
    const r = i / REACTOR_STEP_SCALE;
    if (r >= minimum && r <= 1) {
      values.add(r);
    }
  }
  values.add(Math.min(1, Math.max(minimum, center)));
  return [...values].sort((a, b) => a - b);
}

export function calculateFormulaOptions(
  request: FlightRequest,
  blueprint: FlightBlueprint,
  input: FlightInputs,
  timeMs: number,
  prices: FormulaPrices,
  optimize: boolean,
  selection: FormulaSelection = 'balance',
) {
  if (
    [prices.stl, prices.ftl, prices.time].some(
      x => x !== undefined && (!Number.isFinite(x) || x < 0),
    )
  ) {
    throw new Error('燃料单价与时间价值须为非负数');
  }
  const route = selectFormulaRoute(request, blueprint, input);
  const precomputed: FormulaFlightPrecomputed = {
    route,
    starPositions: new Map(input.stars.map(x => [x.naturalId, x.position])),
    gatewayAvailable:
      request.preferences.useGateways &&
      !route.some(x => x.gate !== undefined) &&
      input.gatewayConnections.length > 0
        ? gatewayRouteAvailable(request, blueprint, input)
        : undefined,
    minimumCache: new Map(),
    vectorCache: new Map(),
    departureDistanceCache: new Map(),
  };
  const natural = route.some(x => x.gate === undefined);
  const minimum = blueprint.performance.minReactorUsage;
  const evaluated = new Map<string, FormulaOption>();
  let fuelError: FlightFuelError | undefined;

  const evaluate = (fuel: number, reactor: number): FormulaOption | undefined => {
    const key = optionKey(fuel, reactor);
    const cached = evaluated.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let flight: FormulaFlight;
    try {
      flight = predictFormulaFlight(
        { ...request, fuelUsageFactor: fuel, reactorUsageFactor: reactor },
        blueprint,
        input,
        timeMs,
        precomputed,
      );
    } catch (error) {
      if (selection !== 'value' || !(error instanceof FlightFuelError)) {
        throw error;
      }
      fuelError ??= error;
      return undefined;
    }
    const totalHours = flight.seconds / 3600;
    const priced =
      (flight.stlFuel === 0 || prices.stl !== undefined) &&
      (flight.ftlFuel === 0 || prices.ftl !== undefined);
    const fuelCost = priced
      ? flight.stlFuel * (prices.stl ?? 0) + flight.ftlFuel * (prices.ftl ?? 0)
      : undefined;
    const option: FormulaOption = {
      ...flight,
      fuel,
      reactor,
      totalHours,
      fuelCost,
      totalCost: fuelCost === undefined ? undefined : fuelCost + totalHours * prices.time,
    };
    evaluated.set(key, option);
    return option;
  };

  const selectBest = (pool: FormulaOption[]) => {
    const feasible = pool.filter(x => x.feasible);
    const candidates = feasible.length > 0 ? feasible : pool;
    const costBased = prices.time > 0 && candidates.every(x => x.totalCost !== undefined);
    const bestValue = selection === 'value' ? pickBestValueOption(feasible) : undefined;
    const best =
      bestValue ??
      (costBased
        ? candidates.reduce((a, b) => (b.totalCost! < a.totalCost! ? b : a))
        : findBalanceOption(candidates));
    return {
      best,
      costBased: bestValue === undefined && costBased,
      feasibleCount: feasible.length,
    };
  };

  const evaluateGrid = (fuels: readonly number[], reactors: readonly number[]) => {
    const list: FormulaOption[] = [];
    for (const fuel of fuels) {
      for (const reactor of reactors) {
        const option = evaluate(fuel, reactor);
        if (option !== undefined) {
          list.push(option);
        }
      }
    }
    return list;
  };

  // Binary search the highest feasible 1‰ reactor when FTL fuel caps reactor below 1.
  const findMaxFeasibleReactor = () => {
    const atMin = evaluate(0.05, minimum);
    const atMax = evaluate(0.05, 1);
    if (
      atMin === undefined ||
      atMax === undefined ||
      atMin.ftlShortage > 0 ||
      atMax.ftlShortage === 0
    ) {
      return undefined;
    }
    let low = Math.ceil(minimum * REACTOR_STEP_SCALE);
    let high = REACTOR_STEP_SCALE;
    let bestFeasible = minimum;
    while (low <= high) {
      const mid = low + Math.floor((high - low) / 2);
      const r = mid / REACTOR_STEP_SCALE;
      const opt = evaluate(0.05, r);
      if (opt !== undefined && opt.ftlShortage === 0) {
        bestFeasible = r;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return bestFeasible;
  };

  // Binary search the highest feasible 1% fuel when STL fuel caps fuel below 1.
  const findMaxFeasibleFuel = (reactor: number) => {
    const atMin = evaluate(0.05, reactor);
    const atMax = evaluate(1, reactor);
    if (
      atMin === undefined ||
      atMax === undefined ||
      atMin.stlShortage > 0 ||
      atMax.stlShortage === 0
    ) {
      return undefined;
    }
    let low = 5;
    let high = 100;
    let bestFeasible = 0.05;
    while (low <= high) {
      const mid = low + Math.floor((high - low) / 2);
      const f = mid / 100;
      const opt = evaluate(f, reactor);
      if (opt !== undefined && opt.stlShortage === 0) {
        bestFeasible = f;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return bestFeasible;
  };

  let options: FormulaOption[];
  let picked: ReturnType<typeof selectBest>;

  if (!optimize) {
    options = evaluateGrid([request.fuelUsageFactor], [request.reactorUsageFactor]);
    picked = selectBest(options);
  } else if (selection === 'value') {
    // RT can only store integer percentages. Search the settings the server will actually receive.
    const percent = Math.max(1, Math.round(minimum * 100));
    const min = (percent / 100 < minimum ? percent + 1 : percent) / 100;
    const reactors = !natural
      ? [request.reactorUsageFactor]
      : [...new Set([min, ...COARSE_FUEL_GRID.filter(x => x > min)])];
    options = evaluateGrid(COARSE_FUEL_GRID, reactors);
    picked = selectBest(options);
  } else if (!natural) {
    // Single reactor: full 1% fuel scan (96 points).
    options = evaluateGrid(FINE_FUEL_GRID, [request.reactorUsageFactor]);
    picked = selectBest(options);
  } else {
    // Natural FTL: coarse 5% x 5% scan (+ feasibility boundaries), then refine to 1% fuel / 1‰ reactor.
    const coarseReactors = coarseReactorGrid(minimum);
    const maxReactor = findMaxFeasibleReactor();
    if (maxReactor !== undefined && !coarseReactors.includes(maxReactor)) {
      coarseReactors.push(maxReactor);
      coarseReactors.sort((a, b) => a - b);
    }
    const coarseFuels = [...COARSE_FUEL_GRID];
    const maxFuel = findMaxFeasibleFuel(minimum);
    if (maxFuel !== undefined && !coarseFuels.includes(maxFuel)) {
      coarseFuels.push(maxFuel);
      coarseFuels.sort((a, b) => a - b);
    }
    const coarseOptions = evaluateGrid(coarseFuels, coarseReactors);
    let currentBest = selectBest(coarseOptions).best;

    if (currentBest !== undefined) {
      const visited = new Set<string>([optionKey(currentBest.fuel, currentBest.reactor)]);
      for (let pass = 0; pass < 3; pass++) {
        evaluateGrid(FINE_FUEL_GRID, [currentBest.reactor]);
        const afterFuel = selectBest([...evaluated.values()]).best;
        if (afterFuel === undefined) {
          break;
        }
        evaluateGrid([afterFuel.fuel], fineReactorWindow(minimum, afterFuel.reactor));
        const afterReactor = selectBest([...evaluated.values()]).best;
        if (afterReactor === undefined) {
          break;
        }
        const nextKey = optionKey(afterReactor.fuel, afterReactor.reactor);
        currentBest = afterReactor;
        if (visited.has(nextKey)) {
          break;
        }
        visited.add(nextKey);
      }
    }

    const completedReactors = new Set<number>();
    let finalPick = selectBest([...evaluated.values()]);
    // Ensure the winning reactor has a complete 1% fuel curve, re-selecting if new points win.
    while (finalPick.best !== undefined && !completedReactors.has(finalPick.best.reactor)) {
      const reactor = finalPick.best.reactor;
      completedReactors.add(reactor);
      evaluateGrid(FINE_FUEL_GRID, [reactor]);
      finalPick = selectBest([...evaluated.values()]);
    }
    const bestReactor = finalPick.best?.reactor;
    const keptReactors = new Set(coarseReactors);
    if (bestReactor !== undefined) {
      keptReactors.add(bestReactor);
    }
    options = [...evaluated.values()]
      .filter(
        x =>
          keptReactors.has(x.reactor) &&
          (x.reactor === bestReactor || coarseFuels.includes(x.fuel)),
      )
      .sort((a, b) => (a.fuel !== b.fuel ? a.fuel - b.fuel : a.reactor - b.reactor));
    picked = selectBest(options);
  }

  if (picked.best === undefined) {
    throw fuelError ?? new FlightInputError('当前输入没有可计算方案');
  }
  return {
    best: picked.best,
    options,
    costBased: picked.costBased,
    feasibleCount: picked.feasibleCount,
    timeMs,
    request,
    prices,
  };
}

export type FormulaOptions = ReturnType<typeof calculateFormulaOptions>;

export interface FastFormulaHoursResult {
  totalHours: number;
  feasible: boolean;
  route: ReturnType<typeof selectFormulaRoute>;
  hasNatural: boolean;
  timeDependent: boolean;
  minPossibleHours: number;
  fuel: number;
  reactor: number;
  stlShortage: number;
  ftlShortage: number;
}

const SEPARABLE_TIE_EPS = 1e-9;

function pickStlExtreme(points: readonly FastStlPoint[], byTime: boolean): FastStlPoint {
  let best = points[0]!;
  for (let i = 1; i < points.length; i++) {
    const cur = points[i]!;
    if (byTime) {
      if (
        cur.stlSeconds < best.stlSeconds ||
        (cur.stlSeconds === best.stlSeconds &&
          (cur.stlFuel < best.stlFuel || (cur.stlFuel === best.stlFuel && cur.fuel < best.fuel)))
      ) {
        best = cur;
      }
    } else if (
      cur.stlFuel < best.stlFuel ||
      (cur.stlFuel === best.stlFuel &&
        (cur.stlSeconds < best.stlSeconds ||
          (cur.stlSeconds === best.stlSeconds && cur.fuel < best.fuel)))
    ) {
      best = cur;
    }
  }
  return best;
}

function pickFtlExtreme(points: readonly FastFtlPoint[], byTime: boolean): FastFtlPoint {
  let best = points[0]!;
  for (let i = 1; i < points.length; i++) {
    const cur = points[i]!;
    if (byTime) {
      if (
        cur.ftlSeconds < best.ftlSeconds ||
        (cur.ftlSeconds === best.ftlSeconds &&
          (cur.ftlFuel < best.ftlFuel ||
            (cur.ftlFuel === best.ftlFuel && cur.reactor < best.reactor)))
      ) {
        best = cur;
      }
    } else if (
      cur.ftlFuel < best.ftlFuel ||
      (cur.ftlFuel === best.ftlFuel &&
        (cur.ftlSeconds < best.ftlSeconds ||
          (cur.ftlSeconds === best.ftlSeconds && cur.reactor < best.reactor)))
    ) {
      best = cur;
    }
  }
  return best;
}

// Allocation-free equivalent of pickSeriesValue on an already fuel-sorted 1D STL array.
function pickFastSeriesValue(points: readonly FastStlPoint[]): FastStlPoint {
  const first = points[0]!;
  let minF = first.stlFuel;
  let maxF = first.stlFuel;
  for (let i = 1; i < points.length; i++) {
    const f = points[i]!.stlFuel;
    if (f < minF) {
      minF = f;
    }
    if (f > maxF) {
      maxF = f;
    }
  }
  if (!(maxF - minF > SEPARABLE_TIE_EPS)) {
    return pickStlExtreme(points, true);
  }
  let best = first;
  let firstRate: number | undefined;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    const deltaFuel = cur.fuel - prev.fuel;
    const deltaHours = (prev.stlSeconds - cur.stlSeconds) / 3600;
    if (!(deltaFuel > 0)) {
      continue;
    }
    const rate = deltaHours / deltaFuel;
    if (firstRate === undefined) {
      if (!(rate > 0)) {
        const fast = pickStlExtreme(points, true);
        const cheap = pickStlExtreme(points, false);
        const tSpan = (cheap.stlSeconds - fast.stlSeconds) / 3600;
        const fSpan = fast.stlFuel - cheap.stlFuel;
        if (!(tSpan > SEPARABLE_TIE_EPS) || !(fSpan > SEPARABLE_TIE_EPS)) {
          return cheap;
        }
        let knee = cheap;
        let bestScore = Infinity;
        for (let j = 0; j < points.length; j++) {
          const p = points[j]!;
          const score = p.stlSeconds / 3600 / tSpan + p.stlFuel / fSpan;
          if (score < bestScore - SEPARABLE_TIE_EPS) {
            bestScore = score;
            knee = p;
          }
        }
        return knee;
      }
      firstRate = rate;
      best = cur;
      continue;
    }
    if (!(rate > 0) || rate < firstRate * MARGINAL_RETENTION) {
      break;
    }
    best = cur;
  }
  return best;
}

export interface CompiledFastFormulaPairEvaluator {
  route: ReturnType<typeof selectFormulaRoute>;
  hasNatural: boolean;
  usedGateway: boolean;
  timeDependent: boolean;
  minPossibleHours: number;
  bucketMs: number;
  evaluateAt: (timeMs: number) => FastFormulaHoursResult;
}

// Compiles a directed pair once (route blocks, FTL tradeoff curve, adaptive orbital bucket)
// so repeated time-dependent evaluations only re-solve moving orbital STL transfers.
export function compileFastFormulaPairEvaluator(
  request: FlightRequest,
  blueprint: FlightBlueprint,
  input: FlightInputs,
  selection: FormulaSelection = 'balance',
  precomputed?: FormulaFlightPrecomputed,
): CompiledFastFormulaPairEvaluator {
  const pair = compileFastFlightPair(request, blueprint, input, precomputed);
  const minimum = pair.minReactor;

  // Precompute time-invariant FTL curve & extremes once for the pair.
  let valueBestFtl: FastFtlPoint | undefined;
  let valueFtlShortage = 0;
  let valueFtlFallbackReactor = request.reactorUsageFactor;
  let balanceFtlPool: FastFtlPoint[] = [];
  let balanceRequireFtlFeas = false;
  let balanceFtlFast: FastFtlPoint | undefined;
  let balanceFtlCheap: FastFtlPoint | undefined;

  if (pair.hasNatural) {
    if (selection === 'value') {
      const percent = Math.max(1, Math.round(minimum * 100));
      const minR = (percent / 100 < minimum ? percent + 1 : percent) / 100;
      const feasibleFtl: FastFtlPoint[] = [];
      let firstFtl: FastFtlPoint | undefined;
      const checkReactor = (r: number) => {
        const p = pair.evalFtl(r);
        firstFtl ??= p;
        if (p.feasible) {
          feasibleFtl.push(p);
        }
      };
      checkReactor(minR);
      for (let i = 0; i < COARSE_FUEL_GRID.length; i++) {
        const r = COARSE_FUEL_GRID[i]!;
        if (r > minR) {
          checkReactor(r);
        }
      }
      if (feasibleFtl.length === 0) {
        valueFtlFallbackReactor = firstFtl!.reactor;
        valueFtlShortage = Math.max(0, firstFtl!.ftlFuel - request.ftlFuel);
      } else if (feasibleFtl.length === 1) {
        valueBestFtl = feasibleFtl[0]!;
      } else {
        const ftlFast = pickFtlExtreme(feasibleFtl, true);
        const ftlCheap = pickFtlExtreme(feasibleFtl, false);
        const tSpan = (ftlCheap.ftlSeconds - ftlFast.ftlSeconds) / 3600;
        const fSpan = ftlFast.ftlFuel - ftlCheap.ftlFuel;
        if (tSpan > SEPARABLE_TIE_EPS && fSpan > SEPARABLE_TIE_EPS) {
          let best = feasibleFtl[0]!;
          let bestScore = Infinity;
          for (let i = 0; i < feasibleFtl.length; i++) {
            const p = feasibleFtl[i]!;
            const score = p.ftlSeconds / 3600 / tSpan + p.ftlFuel / fSpan;
            if (
              score < bestScore - SEPARABLE_TIE_EPS ||
              (Math.abs(score - bestScore) <= SEPARABLE_TIE_EPS &&
                (p.ftlFuel < best.ftlFuel ||
                  (p.ftlFuel === best.ftlFuel && p.reactor < best.reactor)))
            ) {
              bestScore = score;
              best = p;
            }
          }
          valueBestFtl = best;
        } else {
          valueBestFtl = ftlCheap;
        }
      }
    } else {
      const allFtl: FastFtlPoint[] = [];
      const feasibleFtl: FastFtlPoint[] = [];
      const addFtl = (r: number) => {
        const p = pair.evalFtl(r);
        allFtl.push(p);
        if (p.feasible) {
          feasibleFtl.push(p);
        }
        return p;
      };
      const atMinFtl = addFtl(minimum);
      for (let i = 0; i < COARSE_FUEL_GRID.length; i++) {
        const r = COARSE_FUEL_GRID[i]!;
        if (r > minimum) {
          addFtl(r);
        }
      }
      const atMaxFtl = allFtl[allFtl.length - 1]!;
      if (atMinFtl.feasible && !atMaxFtl.feasible) {
        let low = Math.ceil(minimum * REACTOR_STEP_SCALE);
        let high = REACTOR_STEP_SCALE;
        let maxFeasPt: FastFtlPoint | undefined;
        while (low <= high) {
          const mid = low + ((high - low) >> 1);
          const pt = pair.evalFtl(mid / REACTOR_STEP_SCALE);
          if (pt.feasible) {
            maxFeasPt = pt;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }
        if (maxFeasPt !== undefined) {
          allFtl.push(maxFeasPt);
          feasibleFtl.push(maxFeasPt);
        }
      }
      balanceRequireFtlFeas = feasibleFtl.length > 0;
      balanceFtlPool = balanceRequireFtlFeas ? feasibleFtl : allFtl;
      balanceFtlFast = pickFtlExtreme(balanceFtlPool, true);
      balanceFtlCheap = pickFtlExtreme(balanceFtlPool, false);
    }
  }

  const evaluateAt = (timeMs: number): FastFormulaHoursResult => {
    const model = pair.atTime(timeMs);

    if (selection === 'value') {
      const allStl: FastStlPoint[] = [];
      const feasibleStl: FastStlPoint[] = [];
      for (let i = 0; i < COARSE_FUEL_GRID.length; i++) {
        const pt = model.evalStl(COARSE_FUEL_GRID[i]!);
        if (pt !== undefined) {
          allStl.push(pt);
          if (pt.feasible) {
            feasibleStl.push(pt);
          }
        }
      }
      if (feasibleStl.length === 0) {
        const fallback = allStl[0];
        const stlShortage =
          fallback !== undefined ? Math.max(0, fallback.stlFuel - request.stlFuel) : 1;
        return {
          totalHours: 0,
          feasible: false,
          route: pair.route,
          hasNatural: pair.hasNatural,
          timeDependent: pair.timeDependent,
          minPossibleHours: pair.minPossibleHours,
          fuel: fallback?.fuel ?? request.fuelUsageFactor,
          reactor: request.reactorUsageFactor,
          stlShortage,
          ftlShortage: 0,
        };
      }
      const bestStl = pickFastSeriesValue(feasibleStl);
      if (!pair.hasNatural) {
        const seconds = model.exactSecondsAt(bestStl.fuel, request.reactorUsageFactor);
        return {
          totalHours: seconds / 3600,
          feasible: true,
          route: pair.route,
          hasNatural: false,
          timeDependent: pair.timeDependent,
          minPossibleHours: pair.minPossibleHours,
          fuel: bestStl.fuel,
          reactor: request.reactorUsageFactor,
          stlShortage: 0,
          ftlShortage: 0,
        };
      }
      if (valueBestFtl === undefined) {
        return {
          totalHours: 0,
          feasible: false,
          route: pair.route,
          hasNatural: true,
          timeDependent: pair.timeDependent,
          minPossibleHours: pair.minPossibleHours,
          fuel: bestStl.fuel,
          reactor: valueFtlFallbackReactor,
          stlShortage: 0,
          ftlShortage: valueFtlShortage,
        };
      }
      const seconds = model.exactSecondsAt(bestStl.fuel, valueBestFtl.reactor);
      return {
        totalHours: seconds / 3600,
        feasible: true,
        route: pair.route,
        hasNatural: true,
        timeDependent: pair.timeDependent,
        minPossibleHours: pair.minPossibleHours,
        fuel: bestStl.fuel,
        reactor: valueBestFtl.reactor,
        stlShortage: 0,
        ftlShortage: 0,
      };
    }

    // selection === 'balance'
    const coarseStl: FastStlPoint[] = [];
    const feasibleCoarseStl: FastStlPoint[] = [];
    for (let i = 0; i < COARSE_FUEL_GRID.length; i++) {
      const pt = model.evalStl(COARSE_FUEL_GRID[i]!);
      if (pt !== undefined) {
        coarseStl.push(pt);
        if (pt.feasible) {
          feasibleCoarseStl.push(pt);
        }
      }
    }
    if (coarseStl.length === 0) {
      throw new FlightFuelError('当前输入没有可计算方案');
    }
    const firstStl = coarseStl[0]!;
    const lastStl = coarseStl[coarseStl.length - 1]!;
    if (firstStl.feasible && !lastStl.feasible) {
      let low = 5;
      let high = 100;
      let maxFeasPt: FastStlPoint | undefined;
      while (low <= high) {
        const mid = low + ((high - low) >> 1);
        const pt = model.evalStl(mid / 100);
        if (pt !== undefined && pt.feasible) {
          maxFeasPt = pt;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      if (maxFeasPt !== undefined) {
        coarseStl.push(maxFeasPt);
        feasibleCoarseStl.push(maxFeasPt);
      }
    }
    const requireStlFeas = feasibleCoarseStl.length > 0;
    const stlPool = requireStlFeas ? feasibleCoarseStl : coarseStl;
    let stlFast = pickStlExtreme(stlPool, true);
    const stlCheap = pickStlExtreme(stlPool, false);

    const fastPct = Math.round(stlFast.fuel * 100);
    if (fastPct > 5) {
      for (let pct = fastPct - 1; pct >= Math.max(5, fastPct - 4); pct--) {
        const pt = model.evalStl(pct / 100);
        if (pt === undefined || (requireStlFeas && !pt.feasible)) {
          continue;
        }
        if (
          pt.stlSeconds < stlFast.stlSeconds ||
          (pt.stlSeconds === stlFast.stlSeconds && pt.stlFuel < stlFast.stlFuel)
        ) {
          stlFast = pt;
        } else {
          break;
        }
      }
    }

    const pickBestStlWithSpan = (tSpan: number, fSpan: number): FastStlPoint => {
      let best = stlCheap;
      let bestScore = Infinity;
      for (let i = 0; i < stlPool.length; i++) {
        const p = stlPool[i]!;
        const score = p.stlSeconds / 3600 / tSpan + p.stlFuel / fSpan;
        if (
          score < bestScore - SEPARABLE_TIE_EPS ||
          (Math.abs(score - bestScore) <= SEPARABLE_TIE_EPS &&
            (p.stlFuel < best.stlFuel || (p.stlFuel === best.stlFuel && p.fuel < best.fuel)))
        ) {
          bestScore = score;
          best = p;
        }
      }
      const centerPct = Math.round(best.fuel * 100);
      const loPct = Math.max(5, centerPct - 4);
      const hiPct = Math.min(100, centerPct + 4);
      for (let pct = loPct; pct <= hiPct; pct++) {
        if (pct % 5 === 0) {
          continue;
        }
        const p = model.evalStl(pct / 100);
        if (p === undefined || (requireStlFeas && !p.feasible)) {
          continue;
        }
        const score = p.stlSeconds / 3600 / tSpan + p.stlFuel / fSpan;
        if (
          score < bestScore - SEPARABLE_TIE_EPS ||
          (Math.abs(score - bestScore) <= SEPARABLE_TIE_EPS &&
            (p.stlFuel < best.stlFuel || (p.stlFuel === best.stlFuel && p.fuel < best.fuel)))
        ) {
          bestScore = score;
          best = p;
        }
      }
      return best;
    };

    if (!pair.hasNatural) {
      const tSpan = (stlCheap.stlSeconds - stlFast.stlSeconds) / 3600;
      const fSpan = stlFast.stlFuel - stlCheap.stlFuel;
      const best =
        tSpan > SEPARABLE_TIE_EPS && fSpan > SEPARABLE_TIE_EPS
          ? pickBestStlWithSpan(tSpan, fSpan)
          : stlCheap;
      const seconds = model.exactSecondsAt(best.fuel, request.reactorUsageFactor);
      return {
        totalHours: seconds / 3600,
        feasible: best.feasible,
        route: pair.route,
        hasNatural: false,
        timeDependent: pair.timeDependent,
        minPossibleHours: pair.minPossibleHours,
        fuel: best.fuel,
        reactor: request.reactorUsageFactor,
        stlShortage: Math.max(0, best.stlFuel - request.stlFuel),
        ftlShortage: 0,
      };
    }

    const ftlFast = balanceFtlFast!;
    const ftlCheap = balanceFtlCheap!;
    const tSpan =
      (stlCheap.stlSeconds - stlFast.stlSeconds + ftlCheap.ftlSeconds - ftlFast.ftlSeconds) / 3600;
    const fSpan = stlFast.stlFuel - stlCheap.stlFuel + (ftlFast.ftlFuel - ftlCheap.ftlFuel);

    let bestStl = stlCheap;
    let bestFtl = ftlCheap;
    if (tSpan > SEPARABLE_TIE_EPS && fSpan > SEPARABLE_TIE_EPS) {
      bestStl = pickBestStlWithSpan(tSpan, fSpan);
      let bestFtlScore = Infinity;
      for (let i = 0; i < balanceFtlPool.length; i++) {
        const p = balanceFtlPool[i]!;
        const score = p.ftlSeconds / 3600 / tSpan + p.ftlFuel / fSpan;
        if (
          score < bestFtlScore - SEPARABLE_TIE_EPS ||
          (Math.abs(score - bestFtlScore) <= SEPARABLE_TIE_EPS &&
            (p.ftlFuel < bestFtl.ftlFuel ||
              (p.ftlFuel === bestFtl.ftlFuel && p.reactor < bestFtl.reactor)))
        ) {
          bestFtlScore = score;
          bestFtl = p;
        }
      }
      const tryReactor = (r: number) => {
        if (r < minimum || r > 1) {
          return;
        }
        const p = pair.evalFtl(r);
        if (balanceRequireFtlFeas && !p.feasible) {
          return;
        }
        const score = p.ftlSeconds / 3600 / tSpan + p.ftlFuel / fSpan;
        if (
          score < bestFtlScore - SEPARABLE_TIE_EPS ||
          (Math.abs(score - bestFtlScore) <= SEPARABLE_TIE_EPS &&
            (p.ftlFuel < bestFtl.ftlFuel ||
              (p.ftlFuel === bestFtl.ftlFuel && p.reactor < bestFtl.reactor)))
        ) {
          bestFtlScore = score;
          bestFtl = p;
        }
      };
      const coarseR = bestFtl.reactor;
      const pctLo = Math.max(Math.ceil(minimum * 100), Math.round((coarseR - 0.05) * 100));
      const pctHi = Math.min(100, Math.round((coarseR + 0.05) * 100));
      for (let pct = pctLo; pct <= pctHi; pct++) {
        if (pct % 5 !== 0) {
          tryReactor(pct / 100);
        }
      }
      const midR = bestFtl.reactor;
      const permLo = Math.max(
        Math.ceil(minimum * REACTOR_STEP_SCALE),
        Math.round((midR - 0.01) * REACTOR_STEP_SCALE),
      );
      const permHi = Math.min(REACTOR_STEP_SCALE, Math.round((midR + 0.01) * REACTOR_STEP_SCALE));
      for (let perm = permLo; perm <= permHi; perm++) {
        tryReactor(perm / REACTOR_STEP_SCALE);
      }
    }

    const seconds = model.exactSecondsAt(bestStl.fuel, bestFtl.reactor);
    return {
      totalHours: seconds / 3600,
      feasible: bestStl.feasible && bestFtl.feasible,
      route: pair.route,
      hasNatural: true,
      timeDependent: pair.timeDependent,
      minPossibleHours: pair.minPossibleHours,
      fuel: bestStl.fuel,
      reactor: bestFtl.reactor,
      stlShortage: Math.max(0, bestStl.stlFuel - request.stlFuel),
      ftlShortage: Math.max(0, bestFtl.ftlFuel - request.ftlFuel),
    };
  };

  return {
    route: pair.route,
    hasNatural: pair.hasNatural,
    usedGateway: pair.usedGateway,
    timeDependent: pair.timeDependent,
    minPossibleHours: pair.minPossibleHours,
    bucketMs: pair.bucketMs,
    evaluateAt,
  };
}

// Fast analytical equivalent of calculateFormulaOptions(..., prices.time === 0) for route
// duration ranking. Uses a 2-anchor orbital measurement + coarse-to-fine separable 1D search.
export function estimateFastFormulaFlightHours(
  request: FlightRequest,
  blueprint: FlightBlueprint,
  input: FlightInputs,
  timeMs: number,
  selection: FormulaSelection = 'balance',
  precomputed?: FormulaFlightPrecomputed,
): FastFormulaHoursResult {
  return compileFastFormulaPairEvaluator(
    request,
    blueprint,
    input,
    selection,
    precomputed,
  ).evaluateAt(timeMs);
}
