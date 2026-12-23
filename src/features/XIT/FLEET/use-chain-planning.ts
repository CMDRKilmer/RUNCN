import { computed, ref, watch, onScopeDispose } from 'vue';
import { computeChainPlan } from './chain-plan-core';
import type { ChainPlanningSnapshot } from './chain-plan-core';
import {
  splitChainPlanAcrossShips,
  shipOriginNaturalId,
  shipWarehouseStock,
  buildCombinedCapacity,
  shipChainCapacity,
  chainStopShipmentSizes,
  planTimeBalancedSegments,
  planFastestChainSegments,
  type ChainShipTiming,
} from './chain-allocation';
import {
  estimateChainFlightTimes,
  findOptimalFlightTimeOrder,
  type ChainFlightEstimate,
} from './chain-flight-time';
import { legLoadWeight } from './native-route-plan';
import type { ChainPlannerBase, ChainPlan, ChainWaypointSortMode } from './chain-types';
import type { DispatchShip } from './utils';
import { fitTargetDays, getSuppliesCap } from '@src/features/XIT/FLEET/supplies-cap';
import { shipLabel, formatFlightDuration } from './chain-format';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { blueprintsStore } from '@src/infrastructure/prun-api/data/blueprints';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { starsVersion } from '@src/infrastructure/prun-api/data/stars';
import { routesStore } from '@src/infrastructure/fio/routes';
import { fixed0 } from '@src/utils/format';
import { gameNow, orbitVersion } from '@src/infrastructure/fio/orbit';
import { comparePlanets } from '@src/core/game-lookups';
import { getBaseProducts } from '@src/core/base-products';
import { getBaseStorageAnalysis } from '@src/core/storage-analysis';
import { combinedBaseBill } from '@src/features/XIT/FLEET/utils';
import {
  collectBaseSystems,
  collectChainPlanningSnapshot,
  collectSupplyChainEdges,
  effectiveBurn,
} from './chain-data';
import {
  flightTimeOrderCandidates,
  intraSystemChainPrecedences,
  respectsChainPrecedences,
  topologicalOrder,
} from './chain-waypoint-order';

type FlightOrderSelection = {
  key: string;
  order: string[];
  hours: Record<string, Record<string, number>>;
};

const FLIGHT_TIME_ORDER_DEBOUNCE_MS = 250;

function volatileStockBucket(value: number): number {
  if (!Number.isFinite(value)) {
    return value;
  }
  const step = Math.max(1, Math.floor(Math.abs(value) * 0.02));
  return Math.floor(value / step);
}

function fitsChainPlan(plan: ChainPlan) {
  return !plan.overCapacity && plan.hasUnmetChainDemand !== true;
}

function validateSingleTripTransfers(
  plan: ChainPlan,
  snapshot: ChainPlanningSnapshot | undefined,
): boolean {
  if (
    snapshot === undefined ||
    plan.stops.length === 0 ||
    plan.overCapacity ||
    plan.hasUnmetChainDemand === true
  ) {
    return false;
  }
  const bases = new Map(snapshot.bases.map(base => [base.naturalId, base] as const));
  for (const stop of plan.stops) {
    const base = bases.get(stop.naturalId);
    if (base === undefined) {
      return false;
    }
    for (const [ticker, load] of stop.load) {
      const projected = base.projectedStock[ticker];
      if (projected === undefined) {
        continue;
      }
      const unload = (stop.unloadCx[ticker] ?? 0) + (stop.unloadChain.get(ticker)?.amount ?? 0);
      if (load.amount > Math.floor(projected + unload + 1e-9) + 1e-9) {
        return false;
      }
    }
  }
  return true;
}

function estimateMatchesPlan(est: ChainFlightEstimate, plan: ChainPlan): boolean {
  const count = plan.stops.length;
  if (est.legs.length !== count + 1) {
    return false;
  }
  const origin = plan.originNaturalId.toUpperCase();
  for (let i = 0; i <= count; i++) {
    const leg = est.legs[i]!;
    const expectedFrom = i === 0 ? origin : plan.stops[i - 1]!.naturalId.toUpperCase();
    const expectedTo = i === count ? origin : plan.stops[i]!.naturalId.toUpperCase();
    if (leg.from.toUpperCase() !== expectedFrom || leg.to.toUpperCase() !== expectedTo) {
      return false;
    }
  }
  return true;
}

export function useChainPlanning(input: {
  ships: () => DispatchShip[];
  bases: () => ChainPlannerBase[];
  manualBaseOrder?: () => boolean;
  waypointSortMode?: () => ChainWaypointSortMode;
  flightTimeOrderEnabled?: () => boolean;
  maxSupplyDays?: () => number | undefined;
  buyGap?: () => boolean;
}) {
  const selectedShips = computed(input.ships);
  const selectedBases = computed(input.bases);
  // ── 各段飞行时间预估（FTC 最优燃油计划） ─────────────────────
  // 每艘船一条环线预估（shipId → 逐段时长）。计算在后台进行，
  // 显示在「飞行」列与汇总「飞行时长」行；下游基地用未来预计位置计算。
  // 声明在本节顶部：环线规划（plan）读取预估推导各站到达时刻产出。
  const flightEstimates = ref<Map<string, ChainFlightEstimate>>(new Map());
  const flightTimesLoading = ref(false);
  const usableChainShips = computed(() =>
    selectedShips.value.filter(s => {
      const c = shipChainCapacity(s);
      return c !== undefined && (c.freeWeight > 0 || c.freeVolume > 0);
    }),
  );

  // ── 环线计划（合并容量，单一路线） ───────────────────────────
  const planOrigin = computed(() =>
    selectedShips.value.length > 0 ? shipOriginNaturalId(selectedShips.value[0]!) : '',
  );

  // ── 按飞行时间排序的最优路径（时变动态轨道，异步） ───────────────
  const flightTimeOrder = ref<FlightOrderSelection | undefined>(undefined);
  const flightTimeOrderStatus = ref<'idle' | 'computing' | 'ready' | 'error'>('idle');
  const flightTimeOrderError = ref<string | undefined>(undefined);

  const flightTimeOrderActive = computed(
    () =>
      input.waypointSortMode?.() === 'flight-time' &&
      input.manualBaseOrder?.() !== true &&
      input.flightTimeOrderEnabled?.() !== false &&
      selectedShips.value.length > 0 &&
      selectedBases.value.length > 1 &&
      shipsStore.fetched.value,
  );
  const flightTimeGraphVersion = computed(() =>
    flightTimeOrderActive.value
      ? `${routesStore.version}|${starsVersion.value}|${orbitVersion.value}`
      : '',
  );
  const flightTimeSupplyEdges = computed(() =>
    flightTimeOrderActive.value ? collectSupplyChainEdges(selectedBases.value) : [],
  );
  const flightTimeOrderKey = computed(() => {
    if (!flightTimeOrderActive.value) {
      return '';
    }
    const primary = selectedShips.value[0]!;
    const bpReady = blueprintsStore.getByNaturalId(primary.ship.blueprintNaturalId) !== undefined;
    const edgeDigest = flightTimeSupplyEdges.value.map(e => `${e.from}>${e.to}`).sort();
    const shipDigest = selectedShips.value.map(ship => {
      const cap = shipChainCapacity(ship);
      const stock = shipWarehouseStock(ship);
      return [
        ship.ship.id,
        shipOriginNaturalId(ship),
        ship.ship.blueprintNaturalId,
        Math.round((ship.ship.condition ?? 0) * 1000),
        cap?.freeWeight ?? null,
        cap?.freeVolume ?? null,
        stock === undefined
          ? null
          : Object.entries(stock)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([ticker, amount]) => [ticker, volatileStockBucket(amount)]),
      ];
    });
    const baseDigest = [...selectedBases.value]
      .sort((a, b) => a.naturalId.localeCompare(b.naturalId))
      .map(base => {
        const burn = effectiveBurn(base.siteId);
        const burnDigest =
          burn === undefined
            ? null
            : Object.entries(burn)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([ticker, value]) => [
                  ticker,
                  value.input,
                  value.output,
                  value.workforce,
                  volatileStockBucket(value.inventory),
                  volatileStockBucket(value.daysLeft),
                ]);
        const daysUntilFull = getBaseStorageAnalysis(base.site)?.daysUntilFull;
        return [
          base.naturalId,
          base.config.days,
          base.config.cxBuy,
          base.config.resupply,
          base.config.repair,
          base.config.repAdvance,
          base.config.consumablesOnly,
          base.config.includeConsumables,
          burnDigest,
          [...(getBaseProducts(base.siteId) ?? [])].sort(),
          daysUntilFull === undefined ? null : volatileStockBucket(daysUntilFull),
        ];
      });
    return JSON.stringify([
      primary.ship.id,
      primary.ship.blueprintNaturalId,
      bpReady ? 1 : 0,
      Math.round(primary.ship.condition * 1000),
      planOrigin.value,
      input.maxSupplyDays?.() ?? null,
      shipDigest,
      baseDigest,
      edgeDigest,
      input.buyGap?.() ?? false,
      flightTimeGraphVersion.value,
    ]);
  });

  let flightTimeOrderToken = 0;
  let flightTimeOrderAbort: AbortController | undefined;
  let flightTimeOrderDebounce: ReturnType<typeof setTimeout> | undefined;
  const clearFlightTimeOrderDebounce = () => {
    if (flightTimeOrderDebounce !== undefined) {
      clearTimeout(flightTimeOrderDebounce);
      flightTimeOrderDebounce = undefined;
    }
  };
  function cancelFlightTimeOrder() {
    flightTimeOrderToken++;
    flightTimeOrderAbort?.abort();
    flightTimeOrderAbort = undefined;
  }
  function startFlightTimeOrder(key: string) {
    const primary = selectedShips.value[0];
    const stops = selectedBases.value.map(b => ({ naturalId: b.naturalId }));
    const edges = flightTimeSupplyEdges.value;
    const origin = planOrigin.value;
    const cacheVersion = flightTimeGraphVersion.value;
    if (key === '' || primary === undefined || stops.length < 2 || origin === '') {
      return;
    }
    clearFlightTimeOrderDebounce();
    cancelFlightTimeOrder();
    const token = flightTimeOrderToken;
    flightTimeOrderStatus.value = 'computing';
    flightTimeOrderError.value = undefined;
    const controller = new AbortController();
    flightTimeOrderAbort = controller;
    void (async () => {
      try {
        const startAtMs = gameNow();
        const res = await findOptimalFlightTimeOrder({
          ship: primary.ship,
          origin,
          stops,
          edges,
          baseSystems: collectBaseSystems(selectedBases.value),
          comparePlanets,
          nativeRoute: false,
          startAtMs,
          cacheVersion,
          signal: controller.signal,
        });
        if (token !== flightTimeOrderToken || controller.signal.aborted) {
          return;
        }
        if (res.ok && res.order.length === stops.length) {
          const seed = { key, order: res.order, hours: res.hours };
          const refined = await refineFlightTimeOrder(
            key,
            seed,
            controller.signal,
            token,
            startAtMs,
          );
          if (token !== flightTimeOrderToken || controller.signal.aborted) {
            return;
          }
          if (key !== flightTimeOrderKey.value) {
            return;
          }
          flightTimeOrder.value = refined;
          flightTimeOrderStatus.value = 'ready';
          flightTimeOrderError.value = undefined;
        } else {
          if (key !== flightTimeOrderKey.value) {
            return;
          }
          flightTimeOrder.value = undefined;
          flightTimeOrderStatus.value = 'error';
          flightTimeOrderError.value = res.error ?? '飞行时间估算不完整';
        }
      } catch (e) {
        if (token !== flightTimeOrderToken || key !== flightTimeOrderKey.value) {
          return;
        }
        flightTimeOrder.value = undefined;
        flightTimeOrderStatus.value = 'error';
        flightTimeOrderError.value = e instanceof Error ? e.message : String(e);
      } finally {
        if (token === flightTimeOrderToken) {
          flightTimeOrderAbort = undefined;
        }
      }
    })();
  }
  function scheduleFlightTimeOrder(key: string, debounced: boolean) {
    clearFlightTimeOrderDebounce();
    const launch = () => {
      flightTimeOrderDebounce = undefined;
      if (key !== flightTimeOrderKey.value) {
        return;
      }
      startFlightTimeOrder(key);
    };
    if (debounced) {
      flightTimeOrderDebounce = setTimeout(launch, FLIGHT_TIME_ORDER_DEBOUNCE_MS);
    } else {
      launch();
    }
  }
  function resetFlightTimeOrder() {
    cancelFlightTimeOrder();
    flightTimeOrder.value = undefined;
    flightTimeOrderStatus.value = 'idle';
    flightTimeOrderError.value = undefined;
  }
  watch(
    flightTimeOrderKey,
    (key, oldKey) => {
      clearFlightTimeOrderDebounce();
      if (key === '') {
        resetFlightTimeOrder();
        return;
      }
      const primary = selectedShips.value[0];
      const stops = selectedBases.value.map(b => ({ naturalId: b.naturalId }));
      const origin = planOrigin.value;
      if (primary === undefined || stops.length < 2 || origin === '') {
        resetFlightTimeOrder();
        return;
      }
      cancelFlightTimeOrder();
      flightTimeOrderStatus.value = 'computing';
      flightTimeOrderError.value = undefined;
      scheduleFlightTimeOrder(key, oldKey !== undefined);
    },
    { immediate: true },
  );
  const combinedOriginStock = computed(() => {
    const stock: Record<string, number> = {};
    const seen = new Set<string>();
    for (const ship of usableChainShips.value) {
      const warehouse = ship.warehouseStore;
      if (!warehouse || seen.has(warehouse.id)) {
        continue;
      }
      seen.add(warehouse.id);
      for (const [ticker, amount] of Object.entries(shipWarehouseStock(ship) ?? {})) {
        stock[ticker] = (stock[ticker] ?? 0) + amount;
      }
    }
    return stock;
  });

  function resolveMaxSupplyDays(bases: readonly ChainPlannerBase[]): number | undefined {
    const resupplyBases = bases.filter(base => base.config.resupply);
    if (resupplyBases.length === 0) {
      return undefined;
    }
    const storageCap = Math.max(...resupplyBases.map(base => getSuppliesCap(base.site)));
    const requestedDays = input.maxSupplyDays?.();
    return requestedDays !== undefined && Number.isFinite(requestedDays)
      ? Math.max(0, Math.min(requestedDays, storageCap))
      : storageCap;
  }

  // Narrow cxobStore reactivity to only relevant (exchange, ticker) demand ceilings so
  // unrelated or abundant order books do not restart fitTargetDays / flight estimation.
  const supplyDemandContext = computed(() => {
    const bases = selectedBases.value;
    const ships = usableChainShips.value;
    const buyGap = input.buyGap?.() === true;
    const groupProduced = new Set<string>();
    const ceilings: Record<string, number> = {};
    if (bases.length === 0 || ships.length === 0) {
      return { exchanges: [] as string[], ceilings, groupProduced, buyGap };
    }
    const exchanges = [...new Set(ships.map(ship => ship.exchangeCode))].sort();
    for (const base of bases) {
      const configured = getBaseProducts(base.siteId);
      if (configured === undefined) {
        continue;
      }
      const burn = effectiveBurn(base.siteId);
      if (!burn) {
        continue;
      }
      for (const ticker of configured) {
        const mat = burn[ticker];
        if (mat !== undefined && mat.output > 0) {
          groupProduced.add(ticker);
        }
      }
    }
    const cap = resolveMaxSupplyDays(bases);
    for (const base of bases) {
      if (!base.config.cxBuy) {
        continue;
      }
      const isResupply = base.config.resupply === true;
      const baseCap =
        isResupply && cap !== undefined ? Math.min(cap, getSuppliesCap(base.site)) : undefined;
      if (isResupply && (baseCap === undefined || !Number.isFinite(baseCap))) {
        const burn = effectiveBurn(base.siteId);
        if (burn) {
          for (const [ticker, mat] of Object.entries(burn)) {
            if ((mat.input > 0 || mat.workforce > 0) && (buyGap || !groupProduced.has(ticker))) {
              ceilings[ticker] = Infinity;
            }
          }
        }
        const bill = combinedBaseBill(base.naturalId, base.config, base.site) ?? {};
        for (const [ticker, amount] of Object.entries(bill)) {
          if (Number.isFinite(amount) && amount > 0 && (buyGap || !groupProduced.has(ticker))) {
            ceilings[ticker] = Infinity;
          }
        }
        continue;
      }
      const billConfig = isResupply ? { ...base.config, days: baseCap! } : base.config;
      const bill = combinedBaseBill(base.naturalId, billConfig, base.site) ?? {};
      for (const [ticker, amount] of Object.entries(bill)) {
        if (!(Number.isFinite(amount) && amount > 0)) {
          continue;
        }
        if (!buyGap && groupProduced.has(ticker)) {
          continue;
        }
        if (ceilings[ticker] === Infinity) {
          continue;
        }
        ceilings[ticker] = (ceilings[ticker] ?? 0) + amount;
      }
    }
    return { exchanges, ceilings, groupProduced, buyGap };
  });

  const effectiveMarketSupplyKey = computed(() => {
    const { exchanges, ceilings, groupProduced, buyGap } = supplyDemandContext.value;
    const tickers = Object.keys(ceilings).sort();
    if (exchanges.length === 0 || tickers.length === 0) {
      return '';
    }
    const parts: string[] = [];
    for (const exchange of exchanges) {
      for (const ticker of tickers) {
        const ceiling = Math.ceil(ceilings[ticker]!);
        const trackUnknown = buyGap && groupProduced.has(ticker);
        const raw = cxobStore.getByTicker(`${ticker}.${exchange}`)?.supply;
        let state: string;
        if (raw === undefined || typeof raw !== 'number' || Number.isNaN(raw)) {
          state = 'u';
        } else if (raw === Infinity) {
          state = trackUnknown ? 'a' : 'u';
        } else {
          const floored = Math.max(0, Math.floor(raw));
          if (Number.isFinite(ceiling) && floored >= ceiling) {
            state = trackUnknown ? 'a' : 'u';
          } else {
            state = String(floored);
          }
        }
        parts.push(`${exchange}|${ticker}|${state}`);
      }
    }
    return parts.join(';');
  });

  const effectiveMarketSupply = computed<Record<string, Record<string, number>>>(() => {
    const key = effectiveMarketSupplyKey.value;
    const result: Record<string, Record<string, number>> = {};
    if (key === '') {
      return result;
    }
    for (const entry of key.split(';')) {
      const [exchange, ticker, state] = entry.split('|');
      if (!exchange || !ticker || !state || state === 'u') {
        continue;
      }
      (result[exchange] ??= {})[ticker] = state === 'a' ? Infinity : Number(state);
    }
    return result;
  });

  function splitCandidate(
    plan: ChainPlan,
    bases: ChainPlannerBase[],
    arrivalHours?: Map<string, number>,
    ranges?: string[][],
  ) {
    return splitChainPlanAcrossShips(plan, selectedShips.value, bases, arrivalHours, ranges, {
      includeEmptyPlans: true,
      manualBaseOrder: input.manualBaseOrder?.(),
      waypointSortMode: input.waypointSortMode?.(),
      buyGap: input.buyGap?.(),
      marketSupply: effectiveMarketSupply.value,
    });
  }

  function splitForCapacity(
    plan: ChainPlan,
    bases: ChainPlannerBase[],
    arrivalHours?: Map<string, number>,
  ) {
    const greedy = splitCandidate(plan, bases, arrivalHours);
    const usable = usableChainShips.value;
    if (usable.length < 2 || greedy.every(shipPlan => fitsChainPlan(shipPlan.plan))) {
      return greedy;
    }
    const stopIds = plan.stops.map(stop => stop.naturalId);
    const splitWith = (ranges: string[][]) => splitCandidate(plan, bases, arrivalHours, ranges);
    const assignedTo = (ship: number, start: number, end: number) =>
      usable.map((_, index) => (index === ship ? stopIds.slice(start, end) : []));
    const hasSupplyGap = (parts: typeof greedy) =>
      parts.some(part => part.plan.hasUnmetChainDemand === true);
    if (hasSupplyGap(greedy)) {
      for (const [index] of usable.entries()) {
        const parts = splitWith(assignedTo(index, 0, stopIds.length));
        if (parts.length > 0 && parts.every(part => fitsChainPlan(part.plan))) {
          return parts;
        }
      }
    }
    // Unit travel times let the segment solver test capacity before flight estimates arrive.
    const outbound = plan.stops.map(() => 1);
    const between = outbound.slice(1);
    const capacities = usable.map(ship => shipChainCapacity(ship)!);
    const stopSizes = chainStopShipmentSizes(plan);
    const timings = usable.map(() => ({ outbound, inbound: outbound, between }));
    // Every candidate is re-split before acceptance: subplans clip what does not fit.
    const verified = (ranges: { start: number; end: number }[]) => {
      const parts = splitWith(ranges.map(range => stopIds.slice(range.start, range.end)));
      return parts.length > 0 && parts.every(part => fitsChainPlan(part.plan)) ? parts : undefined;
    };
    const sized = planFastestChainSegments({ timings, capacities, stopSizes });
    if (sized) {
      const parts = verified(sized.ranges);
      if (parts) {
        return parts;
      }
    }

    // Stop sizes count cargo picked up and delivered inside the same segment twice, so they
    // cannot reject a segment on their own. Replan each candidate segment and accept it only
    // when the subplan's peak mandatory load fits (no clipping or unmet chain demand).
    const checked = new Map<string, boolean>();
    const exact = planFastestChainSegments({
      timings,
      capacities,
      canUseSegment: (ship, start, end) => {
        const key = `${ship}:${start}:${end}`;
        const known = checked.get(key);
        if (known !== undefined) {
          return known;
        }
        const parts = splitWith(assignedTo(ship, start, end));
        const fits = parts.length > 0 && parts.every(part => fitsChainPlan(part.plan));
        checked.set(key, fits);
        return fits;
      },
    });
    if (exact) {
      const parts = verified(exact.ranges);
      if (parts) {
        return parts;
      }
    }
    const balanced = planTimeBalancedSegments({
      loopLegHours: usable.map(() => Array<number>(plan.stops.length + 1).fill(1)),
      capacities,
      stopSizes,
    });
    if (balanced) {
      const parts = verified(balanced.ranges);
      if (parts) {
        return parts;
      }
    }
    return greedy;
  }

  // 规划环线（可选传入各站预计到达小时数）：取货量按到达时预计库存计算——
  // 飞行期间基地继续生产，到港时实际可提取量 = 当前库存 + 日均净变化 × 到达前小时数。
  function fitChainRoute(
    arrivalHours?: Map<string, number>,
    orderOverride?: FlightOrderSelection,
    sortModeOverride?: ChainWaypointSortMode,
  ) {
    const bases = selectedBases.value;
    const ships = selectedShips.value;
    if (bases.length === 0 || ships.length === 0) {
      return undefined;
    }
    const capacity = buildCombinedCapacity(ships);
    if (!capacity) {
      return undefined;
    }
    const sortMode = sortModeOverride ?? input.waypointSortMode?.();
    const matchedFlightOrder =
      orderOverride ??
      (sortMode === 'flight-time' &&
      flightTimeOrderKey.value !== '' &&
      flightTimeOrder.value?.key === flightTimeOrderKey.value
        ? flightTimeOrder.value
        : undefined);
    const route = {
      originNaturalId: planOrigin.value,
      capacity,
      manualBaseOrder: input.manualBaseOrder?.(),
      waypointSortMode: sortMode,
      flightTimeOrder: matchedFlightOrder?.order,
      flightTimeCosts: matchedFlightOrder?.hours,
      // The combined plan preserves stops supplied by any origin; subplans check actual stock.
      originStock: combinedOriginStock.value,
      arrivalHoursByNaturalId: arrivalHours,
      buyGap: input.buyGap?.(),
    };
    const planAt = (days?: number) => {
      const fittedBases = bases.map(base =>
        days !== undefined && base.config.resupply
          ? { ...base, config: { ...base.config, days } }
          : base,
      );
      if (capacity.weight <= 0 && capacity.volume <= 0) {
        return { bases: fittedBases, plan: undefined, snapshot: undefined };
      }
      const snapshot = collectChainPlanningSnapshot({ ...route, bases: fittedBases });
      return {
        bases: fittedBases,
        plan: snapshot === undefined ? undefined : computeChainPlan(snapshot, fixed0),
        snapshot,
      };
    };
    const cap = resolveMaxSupplyDays(bases);
    if (cap === undefined) {
      return { ...planAt(), fittedDays: undefined };
    }
    const days = fitTargetDays(cap, target => {
      const candidate = planAt(target);
      if (!candidate.plan || !fitsChainPlan(candidate.plan)) {
        return false;
      }
      // 合并舱容可装下时，分段后仍可能有单艘船超载。
      const parts = splitForCapacity(candidate.plan, candidate.bases, arrivalHours);
      return (
        (candidate.plan.stops.length === 0 || parts.length > 0) &&
        parts.every(shipPlan => fitsChainPlan(shipPlan.plan))
      );
    });
    return { ...planAt(days), fittedDays: days };
  }

  async function scoreFlightOrder(
    order: string[],
    seedHours: Record<string, Record<string, number>>,
    signal: AbortSignal,
    token: number,
    startAtMs: number,
    currentBest?: { maxHours: number; sumHours: number },
  ): Promise<
    | {
        maxHours: number;
        sumHours: number;
        hours: Record<string, Record<string, number>>;
      }
    | undefined
  > {
    if (signal.aborted || token !== flightTimeOrderToken) {
      return undefined;
    }
    const orderSelection: FlightOrderSelection = {
      key: flightTimeOrderKey.value,
      order,
      hours: seedHours,
    };
    const fitted = fitChainRoute(arrivalHoursByNaturalId.value, orderSelection);
    if (fitted === undefined || fitted.plan === undefined || fitted.snapshot === undefined) {
      return undefined;
    }
    const plan = fitted.plan;
    if (
      plan.stops.length === 0 ||
      !fitsChainPlan(plan) ||
      !validateSingleTripTransfers(plan, fitted.snapshot)
    ) {
      return undefined;
    }
    const baseParts = splitForCapacity(plan, fitted.bases);
    const activePartsOf = (parts: ReturnType<typeof splitForCapacity>) =>
      parts.filter(part => part.plan.stops.length > 0);
    const partsFit = (parts: ReturnType<typeof splitForCapacity>) =>
      activePartsOf(parts).length > 0 && parts.every(part => fitsChainPlan(part.plan));
    if (!partsFit(baseParts)) {
      return undefined;
    }
    const planSignature = (parts: ReturnType<typeof splitForCapacity>) =>
      JSON.stringify(
        activePartsOf(parts).map(part => {
          const stops = part.plan.stops.map(stop => stop.naturalId);
          const legCount = stops.length + 1;
          const payloads = Array.from({ length: legCount }, (_, index) =>
            legLoadWeight(part.plan, index + 1, legCount),
          );
          return [part.ship.ship.id, stops, payloads];
        }),
      );
    const measureParts = async (
      parts: ReturnType<typeof splitForCapacity>,
      maxShipHours?: number,
    ) => {
      const estimates: ChainFlightEstimate[] = [];
      const arrivalHours = new Map<string, number>();
      let maxHours = 0;
      let sumHours = 0;
      // 每个分船独立估时与剪枝：阈值按单船最大航时传入，不跨船累加。
      for (const part of activePartsOf(parts)) {
        if (signal.aborted || token !== flightTimeOrderToken) {
          return undefined;
        }
        const stops = part.plan.stops.map(stop => ({
          naturalId: stop.naturalId,
          planetName: stop.planetName,
        }));
        const legCount = stops.length + 1;
        const est = await estimateChainFlightTimes({
          ship: part.ship.ship,
          origin: part.plan.originNaturalId,
          stops,
          legPayloads: Array.from({ length: legCount }, (_, index) =>
            legLoadWeight(part.plan, index + 1, legCount),
          ),
          autoGateway: true,
          startAtMs,
          signal,
          ...(maxShipHours === undefined ? {} : { abortAfterHours: maxShipHours }),
        });
        if (
          signal.aborted ||
          token !== flightTimeOrderToken ||
          !est.ok ||
          !Number.isFinite(est.totalHours) ||
          est.totalHours <= 0 ||
          (maxShipHours !== undefined && est.totalHours > maxShipHours + 1e-9)
        ) {
          return undefined;
        }
        estimates.push(est);
        maxHours = Math.max(maxHours, est.totalHours);
        sumHours += est.totalHours;
        const departBase = est.legs[0]?.departAtMs ?? startAtMs;
        for (let index = 0; index < part.plan.stops.length; index++) {
          const leg = est.legs[index];
          if (leg === undefined || !leg.ok) {
            continue;
          }
          const hours = (leg.arriveAtMs - departBase) / 3600000;
          if (!(Number.isFinite(hours) && hours > 0)) {
            continue;
          }
          const id = part.plan.stops[index]!.naturalId;
          const existing = arrivalHours.get(id);
          if (existing === undefined || hours < existing) {
            arrivalHours.set(id, hours);
          }
        }
      }
      return { estimates, arrivalHours, maxHours, sumHours };
    };

    let currentParts = baseParts;
    let currentEstimate = await measureParts(
      baseParts,
      currentBest === undefined ? undefined : currentBest.maxHours,
    );
    if (currentEstimate === undefined) {
      return undefined;
    }
    let currentSnapshot: ChainPlanningSnapshot | undefined = fitted.snapshot;
    for (let round = 0; round < 2; round++) {
      if (signal.aborted || token !== flightTimeOrderToken) {
        return undefined;
      }
      if (currentEstimate.arrivalHours.size === 0) {
        break;
      }
      const arrivalFitted = fitChainRoute(currentEstimate.arrivalHours, orderSelection);
      if (
        arrivalFitted === undefined ||
        arrivalFitted.plan === undefined ||
        arrivalFitted.snapshot === undefined ||
        arrivalFitted.plan.stops.length === 0 ||
        !fitsChainPlan(arrivalFitted.plan) ||
        !validateSingleTripTransfers(arrivalFitted.plan, arrivalFitted.snapshot)
      ) {
        return undefined;
      }
      const arrivalParts = splitForCapacity(
        arrivalFitted.plan,
        arrivalFitted.bases,
        currentEstimate.arrivalHours,
      );
      if (
        !partsFit(arrivalParts) ||
        !arrivalParts.every(part => validateSingleTripTransfers(part.plan, arrivalFitted.snapshot))
      ) {
        return undefined;
      }
      currentSnapshot = arrivalFitted.snapshot;
      if (planSignature(arrivalParts) === planSignature(currentParts)) {
        currentParts = arrivalParts;
        break;
      }
      const measured = await measureParts(
        arrivalParts,
        currentBest === undefined ? undefined : currentBest.maxHours,
      );
      if (measured === undefined) {
        return undefined;
      }
      currentParts = arrivalParts;
      currentEstimate = measured;
    }
    if (!currentParts.every(part => validateSingleTripTransfers(part.plan, currentSnapshot))) {
      return undefined;
    }
    if (currentBest !== undefined) {
      if (currentEstimate.maxHours > currentBest.maxHours + 1e-9) {
        return undefined;
      }
      if (
        Math.abs(currentEstimate.maxHours - currentBest.maxHours) <= 1e-9 &&
        currentEstimate.sumHours >= currentBest.sumHours - 1e-9
      ) {
        return undefined;
      }
    }
    const hours: Record<string, Record<string, number>> = {};
    for (const [from, row] of Object.entries(seedHours)) {
      const target: Record<string, number> = (hours[from.toUpperCase()] ??= {});
      for (const [to, value] of Object.entries(row)) {
        if (Number.isFinite(value)) {
          target[to.toUpperCase()] = value;
        }
      }
    }
    for (const est of currentEstimate.estimates) {
      for (const leg of est.legs) {
        if (
          !leg.ok ||
          !Number.isFinite(leg.hours) ||
          leg.hours <= 0 ||
          typeof leg.from !== 'string' ||
          typeof leg.to !== 'string'
        ) {
          continue;
        }
        const row: Record<string, number> = (hours[leg.from.toUpperCase()] ??= {});
        row[leg.to.toUpperCase()] = leg.hours;
      }
    }
    return {
      maxHours: currentEstimate.maxHours,
      sumHours: currentEstimate.sumHours,
      hours,
    };
  }

  async function refineFlightTimeOrder(
    key: string,
    seed: FlightOrderSelection,
    signal: AbortSignal,
    token: number,
    startAtMs: number,
  ): Promise<FlightOrderSelection> {
    if (!flightTimeOrderActive.value) {
      return seed;
    }
    const allIds = selectedBases.value.map(base => base.naturalId);
    const chainOrder = topologicalOrder(allIds, flightTimeSupplyEdges.value, comparePlanets).order;
    const distanceOrder =
      fitChainRoute(arrivalHoursByNaturalId.value, undefined, 'distance')?.plan?.stops.map(
        stop => stop.naturalId,
      ) ?? chainOrder;
    const precedences = intraSystemChainPrecedences(
      allIds,
      collectBaseSystems(selectedBases.value),
      flightTimeSupplyEdges.value,
      comparePlanets,
    );
    const candidates = flightTimeOrderCandidates(allIds, seed.order, distanceOrder, 8, [
      chainOrder,
    ]).filter(order => respectsChainPrecedences(order, precedences));
    if (candidates.length === 0) {
      candidates.push(topologicalOrder(allIds, precedences, comparePlanets).order);
    }
    let best:
      | {
          order: string[];
          maxHours: number;
          sumHours: number;
          hours: Record<string, Record<string, number>>;
        }
      | undefined;
    for (const order of candidates) {
      if (signal.aborted || token !== flightTimeOrderToken) {
        return seed;
      }
      let score:
        | {
            maxHours: number;
            sumHours: number;
            hours: Record<string, Record<string, number>>;
          }
        | undefined;
      try {
        score = await scoreFlightOrder(order, seed.hours, signal, token, startAtMs, best);
      } catch (e) {
        console.warn('[XIT/FLEET] flight-time candidate estimate failed', e);
        score = undefined;
      }
      if (score === undefined) {
        continue;
      }
      if (
        best === undefined ||
        score.maxHours < best.maxHours - 1e-9 ||
        (Math.abs(score.maxHours - best.maxHours) <= 1e-9 && score.sumHours < best.sumHours - 1e-9)
      ) {
        best = { order, ...score };
      }
    }
    if (best === undefined) {
      return seed;
    }
    return { key, order: best.order, hours: best.hours };
  }

  // 基础规划（未含到达时刻产出）：决定站点顺序，供飞行预估与「站→船」映射。
  const fittedBaseRoute = computed(() => fitChainRoute());
  const basePlan = computed(() => fittedBaseRoute.value?.plan);

  // ── 多船时间均衡分段（优先按速度分配） ───────────────────────
  // 并行出动时整条环线完成一轮补给的总耗时 = 最慢那艘船的闭环时长（瓶颈船）。
  // 按每艘船的出发站与各段端点估时，分段顺序沿用 basePlan 的拓扑序。
  interface TimeAlloc {
    // 与 usableChainShips 对齐：每艘船分配的连续站点 naturalId（空数组 = 不参与）。
    ranges: string[][];
    shipIds: string[];
    // 与 usableChainShips 对齐：每艘船预计闭环时长（小时，前缀和近似，用于瓶颈展示）。
    loopHours: number[];
    // 分配对应的合并环线站点序列（校验当前 plan 是否仍适用）。
    stopIds: string[];
    // 容量诊断：瓶颈站无法转给相邻非空段船的提示（真实吨位/体积）。
    notes?: string[];
  }
  const timeAlloc = ref<TimeAlloc | undefined>(undefined);
  const allocStatus = ref<'idle' | 'computing' | 'ready'>('idle');

  const allocStopKey = computed(() =>
    (basePlan.value?.stops ?? []).map(s => s.naturalId).join('>'),
  );
  const timingKey = computed(() =>
    JSON.stringify([
      allocStopKey.value,
      usableChainShips.value.map(s => [
        s.ship.id,
        shipOriginNaturalId(s),
        s.ship.blueprintNaturalId,
        s.ship.condition,
      ]),
    ]),
  );
  const allocationCapacityKey = computed(() =>
    JSON.stringify([
      usableChainShips.value.map(shipChainCapacity),
      basePlan.value ? chainStopShipmentSizes(basePlan.value) : [],
    ]),
  );

  async function estimateAllocationTimings(
    key: string,
    ships: DispatchShip[],
    stops: { naturalId: string; planetName: string }[],
  ): Promise<ChainShipTiming[]> {
    const startAtMs = gameNow();
    const timings: ChainShipTiming[] = [];
    for (const ship of ships) {
      const est = await estimateChainFlightTimes({
        ship: ship.ship,
        origin: shipOriginNaturalId(ship),
        stops,
        startAtMs,
        includeEndpointHours: true,
        autoGateway: true,
      });
      if (timingCache?.key !== key) {
        break;
      }
      timings.push({
        outbound: est.endpointHours?.outbound ?? [],
        inbound: est.endpointHours?.inbound ?? [],
        between: est.legs.slice(1, -1).map(leg => (leg.ok ? leg.hours : undefined)),
      });
    }
    return timings;
  }

  let timingCache: { key: string; timings: Promise<ChainShipTiming[]> } | undefined;
  let allocToken = 0;
  async function computeTimeAlloc() {
    const token = ++allocToken;
    if (flightTimeOrderStatus.value === 'computing') {
      allocStatus.value = 'idle';
      return;
    }
    const p = basePlan.value;
    const ships = usableChainShips.value;
    if (!p || p.stops.length === 0 || ships.length < 2 || !shipsStore.fetched.value) {
      timeAlloc.value = undefined;
      allocStatus.value = 'idle';
      timingCache = undefined;
      return;
    }
    allocStatus.value = 'computing';
    // 清掉旧分配：配置/船集变化后的重算期间不再套用旧切法（旧 ranges 可能
    // 与新船集/站点不匹配），退回舱容贪心做中间态，就绪后自动切到时间均衡。
    timeAlloc.value = undefined;
    const stopIds = p.stops.map(s => s.naturalId);
    const stops = p.stops.map(s => ({ naturalId: s.naturalId, planetName: s.planetName }));
    try {
      const capacities = ships.map(s => {
        const c = shipChainCapacity(s)!;
        return { freeWeight: c.freeWeight, freeVolume: c.freeVolume };
      });
      const key = timingKey.value;
      if (timingCache?.key !== key) {
        timingCache = { key, timings: estimateAllocationTimings(key, ships, stops) };
      }
      const timings = await timingCache.timings;
      if (token !== allocToken) {
        return;
      }
      const alloc = planFastestChainSegments({
        timings,
        capacities,
        stopSizes: chainStopShipmentSizes(p),
      });
      if (!alloc) {
        timeAlloc.value = undefined;
        allocStatus.value = 'idle';
        return;
      }
      // 容量诊断：瓶颈船（最慢段）相邻的非空段船若因剩余舱容装不下边界站而无法
      // 接手分担，用真实吨位/体积说明——解释为何瓶颈无法被摊薄（常见是大宗到货
      // 的单站体积超过小/中船的剩余体积，如整站 > 1000m³）。仅当确实装不下才提示，
      // 能装下而未转移属时间最优，不误报。
      const notes: string[] = [];
      {
        const sizes = chainStopShipmentSizes(p);
        const n = stopIds.length;
        let maxIdx = 0;
        for (let j = 1; j < alloc.hours.length; j++) {
          if (alloc.hours[j]! > alloc.hours[maxIdx]!) {
            maxIdx = j;
          }
        }
        const sumRange = (from: number, to: number) => {
          let w = 0;
          let v = 0;
          for (let k = from; k < to; k++) {
            w += sizes[k]!.weight;
            v += sizes[k]!.volume;
          }
          return { w, v };
        };
        const tryTransfer = (neighborIdx: number, stopIdx: number) => {
          if (neighborIdx < 0 || neighborIdx >= ships.length || stopIdx < 0 || stopIdx >= n) {
            return;
          }
          const cap = capacities[neighborIdx]!;
          const own = sumRange(alloc.ranges[neighborIdx]!.start, alloc.ranges[neighborIdx]!.end);
          const extra = sizes[stopIdx]!;
          const freeW = cap.freeWeight - own.w;
          const freeV = cap.freeVolume - own.v;
          if (extra.weight <= freeW && extra.volume <= freeV) {
            return; // 能装下：DP 未转移是时间最优，不误报。
          }
          notes.push(
            `${shipLabel(ships[neighborIdx]!)} 接不下 ${p.stops[stopIdx]!.planetName}（该站约 ` +
              `${fixed0(extra.weight)}t/${fixed0(extra.volume)}m³，其剩余约 ` +
              `${fixed0(Math.max(0, freeW))}t/${fixed0(Math.max(0, freeV))}m³），` +
              `该站只能留在瓶颈船 ${shipLabel(ships[maxIdx]!)}（约 ${formatFlightDuration(
                alloc.hours[maxIdx]! * 3600000,
              )}）。`,
          );
        };
        const bottleneck = alloc.ranges[maxIdx]!;
        const left = alloc.ranges.findIndex(r => r.start < r.end && r.end === bottleneck.start);
        const right = alloc.ranges.findIndex(r => r.start < r.end && r.start === bottleneck.end);
        tryTransfer(left, bottleneck.start);
        tryTransfer(right, bottleneck.end - 1);
      }
      timeAlloc.value = {
        ranges: alloc.ranges.map(r => stopIds.slice(r.start, r.end)),
        loopHours: alloc.hours,
        stopIds,
        shipIds: ships.map(x => x.ship.id),
        notes,
      };
      allocStatus.value = 'ready';
    } catch (e) {
      console.warn('[XIT/FLEET] time-balanced alloc failed', e);
      if (token === allocToken) {
        timingCache = undefined;
        timeAlloc.value = undefined;
        allocStatus.value = 'idle';
      }
    }
  }

  watch(
    [timingKey, allocationCapacityKey, () => shipsStore.fetched.value, flightTimeOrderStatus],
    () => {
      void computeTimeAlloc();
    },
    { immediate: true },
  );

  // 当前 plan 对应的时间均衡分段（站点序列匹配才有效；否则退回舱容贪心）。
  function allocFor(plan: ChainPlan | undefined): string[][] | undefined {
    const ta = timeAlloc.value;
    if (
      !ta ||
      !plan ||
      plan.stops.length !== ta.stopIds.length ||
      ta.shipIds.join() !== usableChainShips.value.map(x => x.ship.id).join()
    ) {
      return undefined;
    }
    for (let i = 0; i < plan.stops.length; i++) {
      if (plan.stops[i]!.naturalId !== ta.stopIds[i]) {
        return undefined;
      }
    }
    return ta.ranges;
  }

  // ── 多船分配结果 ─────────────────────────────────────────────
  // 并行分段：每艘船跑航线的连续一段，同时出动。有时间均衡结果时按它切段
  //（总耗时 ≈ 最慢船的闭环时长），否则退回按舱容贪心切段（旧行为）。
  // baseShipPlans 不含到达时刻产出（飞行预估依赖它，避免循环依赖）。
  function splitFittedRoute(
    fitted: ReturnType<typeof fitChainRoute>,
    arrivalHours?: Map<string, number>,
  ) {
    if (!fitted?.plan) {
      return [];
    }
    const { plan, bases } = fitted;
    const allocation = allocFor(plan);
    if (allocation) {
      const balanced = splitCandidate(plan, bases, arrivalHours, allocation);
      if (balanced.every(shipPlan => fitsChainPlan(shipPlan.plan))) {
        return balanced.filter(shipPlan => shipPlan.plan.stops.length > 0);
      }
    }
    return splitForCapacity(plan, bases, arrivalHours).filter(
      shipPlan => shipPlan.plan.stops.length > 0,
    );
  }

  const baseShipPlans = computed(() => splitFittedRoute(fittedBaseRoute.value));

  // 各站预计到达时刻（相对规划时刻的小时数）：由飞行预估（异步）推导。
  // 预估就绪前为空 Map（取货按当前库存规划）；每站取服务该船的环线预估
  // 到达时刻（多船分段时各船并行出动、分别到站）。
  const arrivalHoursByNaturalId = computed(() => {
    const map = new Map<string, number>();
    for (const sp of baseShipPlans.value) {
      const est = flightEstimates.value.get(sp.ship.ship.id);
      if (!est) {
        continue;
      }
      // 预估不完整（含判缺段）⇒ 整船不提供到达时刻，退回基础规划（= 未就绪时同一路径）。
      // 判缺段不推进累计时长，其后各段的 arriveAtMs 都按「缺的那段 0 小时」算、系统偏早；
      // 而缺段自身那一站，下面的 !leg.ok 只剔除它自己（其余站点的偏早时刻仍会被当成真值）。
      // 偏早的时刻传下去 = 到港产出/消耗被算成更早到货。宁可不算到港产出，也不传偏早值。
      if (!est.ok || !estimateMatchesPlan(est, sp.plan)) {
        continue;
      }
      const startAtMs = est.legs[0]?.departAtMs ?? gameNow();
      for (let i = 0; i < sp.plan.stops.length; i++) {
        const stop = sp.plan.stops[i]!;
        const leg = est.legs.at(i);
        if (leg === undefined || !leg.ok) {
          continue;
        }
        const hours = (leg.arriveAtMs - startAtMs) / 3600000;
        if (hours <= 0) {
          continue;
        }
        const existing = map.get(stop.naturalId);
        if (existing === undefined || hours < existing) {
          map.set(stop.naturalId, hours);
        }
      }
    }
    return map;
  });

  // 主规划：含到达时刻预计产出（取货量更贴近到港时实际可提取量）。
  // 飞行预估就绪后自动重算；未就绪时复用基础规划结果（避免重复计算）。
  const fittedRoute = computed(() => {
    const hours = arrivalHoursByNaturalId.value;
    return hours.size === 0 ? fittedBaseRoute.value : fitChainRoute(hours);
  });
  const plan = computed(() => fittedRoute.value?.plan);
  const fittedSupplyDays = computed(() => fittedRoute.value?.fittedDays);

  const loading = computed(
    () =>
      selectedBases.value.length > 0 && selectedShips.value.length > 0 && plan.value === undefined,
  );

  // 过滤提示必须读取主规划：过滤站点不会进入按船拆分后的子规划。
  const filteredStopNotices = computed(() => plan.value?.filteredStops ?? []);

  // 主多船分配结果（用于展示与执行）。
  // 传到达时刻产出映射，使分段子计划的取货量也按到港时预计库存计算。
  const shipPlans = computed(() =>
    splitFittedRoute(fittedRoute.value, arrivalHoursByNaturalId.value),
  );

  // 未参与分配的船（无货舱，或船多于站点数）。
  const unusedShipCount = computed(() =>
    selectedShips.value.length > 0 ? selectedShips.value.length - shipPlans.value.length : 0,
  );

  // 时间均衡状态横幅：计算中提示 + 就绪后各船预计闭环时长与瓶颈船。
  const allocBanner = computed<{ kind: 'info' | 'ok'; text: string } | undefined>(() => {
    if (allocStatus.value === 'computing') {
      return { kind: 'info', text: '正在按飞行时长均衡分配船只（预估各船环线时长）…' };
    }
    const ta = timeAlloc.value;
    if (!ta || ta.loopHours.length < 2) {
      return undefined;
    }
    const used = usableChainShips.value;
    const allocation = allocFor(plan.value);
    if (
      !allocation ||
      !allocation.every((stops, index) => {
        const shipPlan = shipPlans.value.find(p => p.ship.ship.id === used[index]!.ship.id);
        const plannedStops = shipPlan?.plan.stops ?? [];
        return (
          plannedStops.length === stops.length &&
          plannedStops.every((stop, i) => stop.naturalId === stops[i])
        );
      })
    ) {
      return undefined;
    }
    // 该船当前分配段的精确实测（飞行预估 watch 对已定段的闭环实测）：
    // 与 ta.ranges[j] 匹配（首段目标 = 段首站、段数一致）才采用，保证横幅
    // 与下方各船卡片的「飞行时长」同口径；分配刚切换、精确实测未就绪时
    // 回退到 DP 估算（ta.loopHours）。
    const preciseHoursOf = (j: number): number | undefined => {
      const stops = ta.ranges[j]!;
      if (stops.length === 0) {
        return undefined;
      }
      const est = flightEstimates.value.get(used[j]!.ship.id);
      if (
        est !== undefined &&
        est.ok &&
        est.legs.length === stops.length + 1 &&
        (est.legs[0]?.to ?? '').toUpperCase() === stops[0]!.toUpperCase()
      ) {
        return est.totalHours;
      }
      return undefined;
    };
    // 仅统计实际承担站段的船（空段 = 不参与，不列出）。
    const parts: string[] = [];
    let maxIdx = -1;
    let maxHours = 0;
    for (let j = 0; j < used.length; j++) {
      if (ta.ranges[j]!.length === 0) {
        continue;
      }
      const hours = preciseHoursOf(j) ?? ta.loopHours[j] ?? 0;
      if (hours <= 0) {
        continue;
      }
      parts.push(`${shipLabel(used[j]!)}：${formatFlightDuration(hours * 3600000)}`);
      if (hours > maxHours) {
        maxHours = hours;
        maxIdx = j;
      }
    }
    if (maxIdx < 0) {
      return undefined;
    }
    return {
      kind: 'ok',
      text: `时间均衡分段：${parts.join(' ／ ')}。整条环线首轮约 ${formatFlightDuration(
        maxHours * 3600000,
      )} 完成（瓶颈：${shipLabel(used[maxIdx]!)}）。`,
    };
  });

  // 环线计划变化时逐段估算飞行时间（FTC 最优燃油计划，下游基地用未来位置）。
  // 预估基于 baseShipPlans（不含到达时刻产出），避免最终适配结果反向触发估时。
  let flightTimeToken = 0;
  let lastFlightTimePlanSignature = '';
  function registerFlightTimeWatch() {
    watch(
      [baseShipPlans, () => shipsStore.fetched.value, flightTimeOrderStatus],
      async ([plans, shipsFetched, orderStatus]) => {
        // 等待飞行时间排序完成再估时，避免在临时回退顺序上多算一轮。
        if (orderStatus === 'computing') {
          flightTimeToken++;
          lastFlightTimePlanSignature = '';
          flightTimesLoading.value = false;
          return;
        }
        // 船数据未就绪时跳过（估算需读取飞船实时质量/加速度与蓝图）。
        if (!shipsFetched) {
          flightTimeToken++;
          lastFlightTimePlanSignature = '';
          flightTimesLoading.value = false;
          return;
        }
        const entries = new Map<
          string,
          {
            ship: PrunApi.Ship;
            origin: string;
            stops: { naturalId: string; planetName: string }[];
            legPayloads?: (number | undefined)[];
          }
        >();
        for (const sp of plans) {
          if (sp.plan.stops === undefined) {
            continue;
          }
          const stops = sp.plan.stops.map(s => ({
            naturalId: s.naturalId,
            planetName: s.planetName,
          }));
          // 每段离站载重与航段一一对应（含归航段）：新公式的时长取决于出发质量，
          // 不传载重会按规划时的空船质量算，装载后的航段被显著低估。
          const legCount = stops.length + 1;
          entries.set(sp.ship.ship.id, {
            ship: sp.ship.ship,
            origin: sp.plan.originNaturalId,
            stops,
            legPayloads: Array.from({ length: legCount }, (_, index) =>
              legLoadWeight(sp.plan, index + 1, legCount),
            ),
          });
        }
        if (entries.size === 0) {
          flightTimeToken++;
          lastFlightTimePlanSignature = '';
          flightTimesLoading.value = false;
          return;
        }
        const planSignature = JSON.stringify(
          [...entries.entries()].map(([shipId, info]) => [
            shipId,
            info.origin,
            info.ship.blueprintNaturalId,
            Math.round((info.ship.condition ?? 0) * 1000),
            info.stops.map(s => s.naturalId),
            info.legPayloads ?? [],
          ]),
        );
        if (planSignature === lastFlightTimePlanSignature) {
          return;
        }
        lastFlightTimePlanSignature = planSignature;
        const token = ++flightTimeToken;
        flightTimesLoading.value = true;
        const estimates = new Map<string, ChainFlightEstimate>(flightEstimates.value);
        const startAtMs = gameNow();
        try {
          let allOk = true;
          for (const [shipId, info] of entries) {
            const est = await estimateChainFlightTimes({ ...info, startAtMs, autoGateway: true });
            if (token !== flightTimeToken) {
              return; // 计划已变化，丢弃过期结果。
            }
            if (!est.ok) {
              allOk = false;
            }
            estimates.set(shipId, est);
          }
          if (token !== flightTimeToken) {
            return;
          }
          // 仅在全部船只估时成功时保留签名复用，避免失败估时在输入恢复后被永久跳过。
          if (!allOk) {
            lastFlightTimePlanSignature = '';
          }
          flightEstimates.value = estimates;
        } catch (e) {
          console.warn('[XIT/FLEET] flightTime estimate failed', e);
          if (token === flightTimeToken) {
            lastFlightTimePlanSignature = '';
            const cleaned = new Map(flightEstimates.value);
            for (const shipId of entries.keys()) {
              cleaned.delete(shipId);
            }
            flightEstimates.value = cleaned;
          }
        } finally {
          if (token === flightTimeToken) {
            flightTimesLoading.value = false;
          }
        }
      },
      { immediate: true },
    );
  }

  registerFlightTimeWatch();
  onScopeDispose(() => {
    allocToken++;
    timingCache = undefined;
    flightTimeToken++;
    lastFlightTimePlanSignature = '';
    flightTimeOrderToken++;
    clearFlightTimeOrderDebounce();
    flightTimeOrderAbort?.abort();
    flightTimeOrderAbort = undefined;
  });
  return {
    flightEstimates,
    flightTimesLoading,
    flightTimeOrderStatus,
    flightTimeOrderError,
    allocStatus,
    timeAlloc,
    shipPlans,
    basePlan,
    fittedSupplyDays,
    loading,
    unusedShipCount,
    allocBanner,
    filteredStopNotices,
  };
}
