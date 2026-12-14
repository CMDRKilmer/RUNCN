import { findBalanceOption, pickBestValueOption } from '@src/core/flight/fuel-options';
import {
  FlightFuelError,
  FlightInputError,
  gatewayRouteAvailable,
  predictFormulaFlight,
  selectFormulaRoute,
  type FlightBlueprint,
  type FlightInputs,
  type FlightRequest,
  type FormulaFlight,
  type FormulaFlightPrecomputed,
} from '@src/infrastructure/fio/flight-formula';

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
