// 原生 RT 循环执行的单船规划（XIT FLEET）。与多船时间均衡的 use-chain-planning 分离：
// 配货天数按整趟飞行时长向上取整。跨到另一档时用新货量重新估时。
import { ref, watch, onScopeDispose } from 'vue';
import {
  collectBaseSystems,
  collectChainPlanningSnapshot,
  collectSupplyChainEdges,
  loopBurnBill,
} from './chain-data';
import { computeChainPlan, type ChainPlanningSnapshot } from './chain-plan-core';
import {
  estimateChainFlightTimes,
  findOptimalFlightTimeOrder,
  type ChainFlightEstimate,
  type ChainFlightTimeInput,
  type OptimalFlightTimeOrderInput,
  type OptimalFlightTimeOrderResult,
} from './chain-flight-time';
import { legLoadWeight } from './native-route-plan';
import {
  cycleNetAmount,
  loopEligibility,
  loopSupplyDays,
  MIN_LOOP_SUPPLY_DAYS,
} from './native-route-loop';
import { shipChainCapacity, shipOriginNaturalId } from './chain-allocation';
import {
  flightTimeOrderCandidates,
  intraSystemChainPrecedences,
  orderWaypointsByDistance,
  orderWaypointsByFlightTime,
  respectsChainPrecedences,
  topologicalOrder,
} from './chain-waypoint-order';
import type {
  ChainPlannerBase,
  ChainPlan,
  ChainCapacity,
  ChainWaypointSortMode,
} from './chain-types';
import type { DispatchShip } from './utils';
import { gameNow, orbitVersion } from '@src/infrastructure/fio/orbit';
import { routesStore } from '@src/infrastructure/fio/routes';
import { starsStore, starsVersion } from '@src/infrastructure/prun-api/data/stars';
import { blueprintsStore } from '@src/infrastructure/prun-api/data/blueprints';
import { comparePlanets } from '@src/core/game-lookups';
import { fixed0, fixed02 } from '@src/utils/format';

export interface LoopPlanInput {
  ship: PrunApi.Ship;
  origin: string;
  bases: ChainPlannerBase[];
  manualBaseOrder?: boolean;
  waypointSortMode?: ChainWaypointSortMode;
  capacity: ChainCapacity;
  signal?: AbortSignal;
}

export interface LoopPlanResult {
  ok: boolean;
  reasons: string[];
  plan?: ChainPlan;
  supplyDays?: number;
  cycleHours?: number;
  previousTiming?: { supplyDays: number; flightHours: number };
  estimate?: ChainFlightEstimate;
}

const MAX_ESTIMATES = 8;

function validateLoopTransfers(plan: ChainPlan, snapshot: ChainPlanningSnapshot) {
  const reasons: string[] = [];
  if (plan.stops.length === 0) {
    reasons.push('本轮没有可执行的基地装卸。');
  }
  const stops = new Map(plan.stops.map(stop => [stop.naturalId, stop]));
  const missingDimensions = new Set<string>();
  for (const base of snapshot.bases) {
    const stop = stops.get(base.naturalId);
    for (const [ticker, rate] of Object.entries(base.burn)) {
      const unload = (stop?.unloadCx[ticker] ?? 0) + (stop?.unloadChain.get(ticker)?.amount ?? 0);
      const load = stop?.load.get(ticker)?.amount ?? 0;
      const shortfall = cycleNetAmount(rate, base.days) + load - unload;
      if (shortfall > 1e-8) {
        reasons.push(
          `「${base.planetName || base.naturalId}」${ticker} 每轮缺 ${fixed02(shortfall)}。`,
        );
      }
      if ((unload > 0 || load > 0) && snapshot.materials[ticker] === undefined) {
        missingDimensions.add(ticker);
      }
    }
  }
  if (missingDimensions.size > 0) {
    reasons.push(`缺少物料重量或体积：${[...missingDimensions].join('、')}。`);
  }
  if (plan.hasUnmetChainDemand === true && reasons.length === 0) {
    reasons.push('必需的链上输送超过飞船剩余舱容。');
  }
  return reasons;
}

export async function computeLoopPlan(
  input: LoopPlanInput,
  estimate: (i: ChainFlightTimeInput) => Promise<ChainFlightEstimate> = estimateChainFlightTimes,
  solveFlightOrder: (
    i: OptimalFlightTimeOrderInput,
  ) => Promise<OptimalFlightTimeOrderResult> = findOptimalFlightTimeOrder,
): Promise<LoopPlanResult> {
  const pre = loopEligibility({
    shipCount: 1,
    baseCount: input.bases.length,
    distinctDestinations: new Set([input.origin, ...input.bases.map(b => b.naturalId)]).size,
    estimateOk: true,
  });
  if (!pre.ok) {
    return { ok: false, reasons: pre.reasons };
  }
  const startAtMs = gameNow();
  const ship = { ...input.ship };
  const baseSystems = collectBaseSystems(input.bases);
  const supplyEdges = collectSupplyChainEdges(input.bases, true);
  let flightTimeOrder: string[] | undefined;
  let flightTimeCosts: Record<string, Record<string, number>> | undefined;
  if (
    !input.manualBaseOrder &&
    input.waypointSortMode === 'flight-time' &&
    input.bases.length > 1
  ) {
    // Native RT loop estimation & execution always use useGateways: true, so lock sorting to
    // the same routing mode for consistent stop order, cycle duration, and executed waypoints.
    const solved = await solveFlightOrder({
      ship,
      origin: input.origin,
      stops: input.bases.map(b => ({ naturalId: b.naturalId })),
      edges: supplyEdges,
      baseSystems,
      comparePlanets,
      startAtMs,
      nativeRoute: true,
      useGateway: true,
      cacheVersion: `${routesStore.version}|${starsVersion.value}|${orbitVersion.value}`,
      signal: input.signal,
    });
    if (!solved.ok || solved.order.length !== input.bases.length) {
      return {
        ok: false,
        reasons: [
          '无法估算最短飞行时间路径。',
          ...(solved.error !== undefined ? [solved.error] : []),
        ],
      };
    }
    flightTimeOrder = solved.order;
    flightTimeCosts = solved.hours;
  }
  const snapshot = collectChainPlanningSnapshot({
    originNaturalId: input.origin,
    capacity: input.capacity,
    bases: input.bases,
    manualBaseOrder: input.manualBaseOrder,
    waypointSortMode: input.waypointSortMode,
    flightTimeOrder,
    flightTimeCosts,
    loop: true,
  });
  if (snapshot === undefined) {
    return { ok: false, reasons: ['缺少基地生产或消耗数据。'] };
  }
  let days = MIN_LOOP_SUPPLY_DAYS;
  const triedStates = new Set<string>();
  const resolvedActiveOrders = new Map<
    string,
    { order: string[]; hours: Record<string, Record<string, number>> }
  >();
  let previousTiming: LoopPlanResult['previousTiming'];
  let preserveActiveOrder = false;
  let iterations = 0;
  let verifiedFallback:
    | { plan: ChainPlan; estimate: ChainFlightEstimate; days: number; cycleHours: number }
    | undefined;
  const fallbackResult = (): LoopPlanResult => ({
    ok: true,
    reasons: [],
    plan: verifiedFallback!.plan,
    supplyDays: verifiedFallback!.days,
    cycleHours: verifiedFallback!.cycleHours,
    estimate: verifiedFallback!.estimate,
  });
  const mergeFlightTimeCosts = (
    base: Record<string, Record<string, number>> | undefined,
    estimate: ChainFlightEstimate | undefined,
  ): Record<string, Record<string, number>> | undefined => {
    if (estimate === undefined) {
      return base;
    }
    const next: Record<string, Record<string, number>> = {};
    if (base !== undefined) {
      for (const [from, row] of Object.entries(base)) {
        const target: Record<string, number> = (next[from.toUpperCase()] ??= {});
        for (const [to, value] of Object.entries(row)) {
          if (Number.isFinite(value)) {
            target[to.toUpperCase()] = value;
          }
        }
      }
    }
    for (const leg of estimate.legs) {
      if (
        !leg.ok ||
        !Number.isFinite(leg.hours) ||
        leg.hours <= 0 ||
        typeof leg.from !== 'string' ||
        typeof leg.to !== 'string'
      ) {
        continue;
      }
      const row: Record<string, number> = (next[leg.from.toUpperCase()] ??= {});
      row[leg.to.toUpperCase()] = leg.hours;
    }
    return Object.keys(next).length > 0 ? next : base;
  };
  while (iterations < MAX_ESTIMATES) {
    if (input.signal?.aborted) {
      return { ok: false, reasons: ['已取消估算'] };
    }
    const stateKey = `${days}|${flightTimeOrder?.join('>') ?? ''}|${preserveActiveOrder ? 1 : 0}`;
    if (triedStates.has(stateKey)) {
      break;
    }
    triedStates.add(stateKey);
    iterations++;
    const cargoSnapshot = {
      ...snapshot,
      bases: snapshot.bases.map(base => ({ ...base, days, bill: loopBurnBill(base.burn, days) })),
      flightTimeOrder,
      flightTimeCosts,
    };
    let plan = computeChainPlan(cargoSnapshot, fixed0);
    if (plan === undefined) {
      if (verifiedFallback !== undefined) {
        return fallbackResult();
      }
      return { ok: false, reasons: ['无法生成环线计划。'] };
    }
    // If no-op stops were filtered out in flight-time mode, re-solve the time-dependent order
    // over only the remaining active stops so dropped bases do not skew departure timestamps.
    if (
      !preserveActiveOrder &&
      !input.manualBaseOrder &&
      input.waypointSortMode === 'flight-time' &&
      (plan.filteredStops?.length ?? 0) > 0 &&
      plan.stops.length > 1
    ) {
      const activeIdSet = new Set(plan.stops.map(s => s.naturalId));
      const activeKey = [...activeIdSet].sort().join('|');
      let reordered = resolvedActiveOrders.get(activeKey);
      if (reordered === undefined) {
        const activeBases = input.bases.filter(b => activeIdSet.has(b.naturalId));
        const res = await solveFlightOrder({
          ship,
          baseSystems: collectBaseSystems(activeBases),
          origin: input.origin,
          stops: activeBases.map(b => ({ naturalId: b.naturalId })),
          edges: collectSupplyChainEdges(activeBases, true),
          comparePlanets,
          startAtMs,
          nativeRoute: true,
          useGateway: true,
          cacheVersion: `${routesStore.version}|${starsVersion.value}|${orbitVersion.value}`,
          signal: input.signal,
        });
        if (res.ok && res.order.length === activeBases.length) {
          reordered = { order: res.order, hours: res.hours };
          resolvedActiveOrders.set(activeKey, reordered);
        }
      }
      if (reordered !== undefined) {
        const droppedIdSet = new Set((plan.filteredStops ?? []).map(s => s.naturalId));
        const activeConsumers = new Map<string, string[]>();
        for (const [ticker, ids] of cargoSnapshot.consumers) {
          const kept = ids.filter(id => !droppedIdSet.has(id));
          if (kept.length > 0) {
            activeConsumers.set(ticker, kept);
          }
        }
        const refinedPlan = computeChainPlan(
          {
            ...cargoSnapshot,
            bases: cargoSnapshot.bases.filter(b => activeIdSet.has(b.naturalId)),
            consumers: activeConsumers,
            planetRanks: Object.fromEntries(
              Object.entries(cargoSnapshot.planetRanks).filter(([id]) => activeIdSet.has(id)),
            ),
            baseSystems:
              cargoSnapshot.baseSystems === undefined
                ? undefined
                : Object.fromEntries(
                    Object.entries(cargoSnapshot.baseSystems).filter(([id]) => activeIdSet.has(id)),
                  ),
            flightTimeOrder: reordered.order,
            flightTimeCosts: reordered.hours,
          },
          fixed0,
        );
        if (refinedPlan !== undefined) {
          const mergedFiltered = [...(plan.filteredStops ?? [])];
          const seenFiltered = new Set(mergedFiltered.map(x => x.naturalId));
          for (const extra of refinedPlan.filteredStops ?? []) {
            if (!seenFiltered.has(extra.naturalId)) {
              mergedFiltered.push(extra);
              seenFiltered.add(extra.naturalId);
            }
          }
          refinedPlan.filteredStops = mergedFiltered;
          refinedPlan.fullLoadUsableDays = plan.fullLoadUsableDays;
          plan = refinedPlan;
        }
      }
    }
    if (plan.overCapacity) {
      if (verifiedFallback !== undefined) {
        return fallbackResult();
      }
      return {
        ok: false,
        reasons: [`按 ${days} 天配货的必需补给超过飞船剩余舱容。`],
        plan,
        supplyDays: days,
        previousTiming,
      };
    }
    // 试配货量取整为零时，先估算途经所选基地的空舱路线。
    const hasCargoStops = plan.stops.length > 0;
    const plannedStops = hasCargoStops
      ? plan.stops
      : snapshot.bases.filter(base => base.naturalId !== input.origin);
    const stops = plannedStops.map(({ naturalId, planetName }) => ({ naturalId, planetName }));
    if (!hasCargoStops) {
      if (
        !snapshot.manualBaseOrder &&
        snapshot.waypointSortMode === 'flight-time' &&
        cargoSnapshot.flightTimeOrder !== undefined &&
        cargoSnapshot.flightTimeOrder.length > 0
      ) {
        const pos = new Map(cargoSnapshot.flightTimeOrder.map((id, i) => [id, i] as const));
        stops.sort(
          (a, b) => (pos.get(a.naturalId) ?? stops.length) - (pos.get(b.naturalId) ?? stops.length),
        );
      } else if (
        !snapshot.manualBaseOrder &&
        snapshot.waypointSortMode === 'flight-time' &&
        cargoSnapshot.flightTimeCosts !== undefined &&
        Object.keys(cargoSnapshot.flightTimeCosts).length > 0
      ) {
        const ordered = orderWaypointsByFlightTime({
          ids: stops.map(x => x.naturalId),
          originNaturalId: input.origin,
          legHours: cargoSnapshot.flightTimeCosts,
          edges: supplyEdges,
          baseSystems: snapshot.baseSystems ?? baseSystems,
          comparePlanets: (a, b) => snapshot.planetRanks[a]! - snapshot.planetRanks[b]!,
        });
        const pos = new Map(ordered.map((id, i) => [id, i] as const));
        stops.sort(
          (a, b) => (pos.get(a.naturalId) ?? stops.length) - (pos.get(b.naturalId) ?? stops.length),
        );
      } else if (!snapshot.manualBaseOrder && snapshot.waypointSortMode === 'distance') {
        const ordered = orderWaypointsByDistance({
          ids: stops.map(x => x.naturalId),
          originNaturalId: snapshot.originNaturalId,
          originSystem: snapshot.originSystem,
          baseSystems: snapshot.baseSystems ?? {},
          routeCosts: snapshot.routeCosts ?? {},
          bodyPositions: snapshot.bodyPositions,
          edges: [],
          comparePlanets: (a, b) => snapshot.planetRanks[a]! - snapshot.planetRanks[b]!,
        });
        const pos = new Map(ordered.map((id, i) => [id, i] as const));
        stops.sort(
          (a, b) => (pos.get(a.naturalId) ?? stops.length) - (pos.get(b.naturalId) ?? stops.length),
        );
      } else {
        stops.sort(
          (a, b) => snapshot.planetRanks[a.naturalId]! - snapshot.planetRanks[b.naturalId]!,
        );
      }
    }
    const legCount = stops.length + 1;
    if (input.signal?.aborted) {
      return { ok: false, reasons: ['已取消估算'] };
    }
    const est = await estimate({
      ship,
      origin: input.origin,
      stops,
      legPayloads: Array.from({ length: legCount }, (_, index) =>
        hasCargoStops ? legLoadWeight(plan, index + 1, legCount) : 0,
      ),
      startAtMs,
      refuelAtOrigin: true,
      nativeRoute: true,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (input.signal?.aborted) {
      return { ok: false, reasons: ['已取消估算'] };
    }
    if (!est.ok || !Number.isFinite(est.totalHours) || est.totalHours <= 0) {
      if (verifiedFallback !== undefined) {
        return fallbackResult();
      }
      const failures = est.legs
        .filter(leg => !leg.ok)
        .map(leg => `${leg.from} → ${leg.to}：${leg.missingInputs?.join('；') ?? leg.error}`);
      return {
        ok: false,
        reasons: ['飞行估时不完整，无法确定配货天数。', ...failures],
        plan,
        estimate: est,
        supplyDays: days,
      };
    }
    const nextDays = loopSupplyDays(est.totalHours);
    if (nextDays === days) {
      if (validateLoopTransfers(plan, cargoSnapshot).length === 0) {
        verifiedFallback = { plan, estimate: est, days, cycleHours: est.totalHours };
      }
      let bestPlan = plan;
      let bestEstimate = est;
      let bestOrder = [
        ...plan.stops.map(stop => stop.naturalId),
        ...input.bases
          .map(base => base.naturalId)
          .filter(id => !plan.stops.some(stop => stop.naturalId === id)),
      ];
      let bestCosts = flightTimeCosts ?? snapshot.flightTimeCosts;
      let candidateAdopted = false;
      if (
        !input.manualBaseOrder &&
        input.waypointSortMode === 'flight-time' &&
        plan.stops.length > 1
      ) {
        const allIds = input.bases.map(base => base.naturalId);
        const distanceOrder = orderWaypointsByDistance({
          ids: allIds,
          originNaturalId: snapshot.originNaturalId,
          originSystem: snapshot.originSystem,
          baseSystems: snapshot.baseSystems ?? {},
          routeCosts: snapshot.routeCosts ?? {},
          bodyPositions: snapshot.bodyPositions,
          edges: [],
          comparePlanets: (a, b) => snapshot.planetRanks[a]! - snapshot.planetRanks[b]!,
        });
        const chainOrder = topologicalOrder(allIds, supplyEdges, comparePlanets).order;
        const precedences = intraSystemChainPrecedences(
          allIds,
          baseSystems,
          supplyEdges,
          comparePlanets,
        );
        const candidates = flightTimeOrderCandidates(allIds, bestOrder, distanceOrder, 12, [
          chainOrder,
        ]).filter(order => respectsChainPrecedences(order, precedences));
        if (candidates.length === 0) {
          candidates.push(topologicalOrder(allIds, precedences, comparePlanets).order);
        }
        for (const candidateOrder of candidates) {
          if (input.signal?.aborted) {
            return { ok: false, reasons: ['已取消估算'] };
          }
          if (candidateOrder.every((id, index) => id === bestOrder[index])) {
            continue;
          }
          const candidateSnapshot = { ...cargoSnapshot, flightTimeOrder: candidateOrder };
          const candidatePlan = computeChainPlan(candidateSnapshot, fixed0);
          if (
            candidatePlan === undefined ||
            candidatePlan.overCapacity ||
            candidatePlan.stops.length === 0 ||
            validateLoopTransfers(candidatePlan, candidateSnapshot).length > 0
          ) {
            continue;
          }
          const candidateStops = candidatePlan.stops.map(({ naturalId, planetName }) => ({
            naturalId,
            planetName,
          }));
          const candidateLegCount = candidateStops.length + 1;
          let candidateEstimate: ChainFlightEstimate;
          try {
            candidateEstimate = await estimate({
              ship,
              origin: input.origin,
              stops: candidateStops,
              legPayloads: Array.from({ length: candidateLegCount }, (_, index) =>
                legLoadWeight(candidatePlan, index + 1, candidateLegCount),
              ),
              startAtMs,
              refuelAtOrigin: true,
              nativeRoute: true,
              abortAfterHours: bestEstimate.totalHours,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
            });
          } catch (e) {
            console.warn('[XIT/FLEET] loop candidate estimate failed', e);
            continue;
          }
          if (input.signal?.aborted) {
            return { ok: false, reasons: ['已取消估算'] };
          }
          if (
            candidateEstimate.ok &&
            Number.isFinite(candidateEstimate.totalHours) &&
            candidateEstimate.totalHours > 0 &&
            candidateEstimate.totalHours < bestEstimate.totalHours
          ) {
            bestPlan = candidatePlan;
            bestEstimate = candidateEstimate;
            bestOrder = candidateOrder;
            bestCosts = mergeFlightTimeCosts(flightTimeCosts, candidateEstimate);
            candidateAdopted = true;
          }
        }
      }
      const bestDays = loopSupplyDays(bestEstimate.totalHours);
      if (bestDays !== days) {
        previousTiming = { supplyDays: days, flightHours: bestEstimate.totalHours };
        days = bestDays;
        if (candidateAdopted) {
          flightTimeOrder = bestOrder;
          flightTimeCosts = bestCosts;
          preserveActiveOrder = true;
        }
        continue;
      }
      let validatedSnapshot = cargoSnapshot;
      if (candidateAdopted) {
        const candidateSnapshot = {
          ...cargoSnapshot,
          flightTimeOrder: bestOrder,
          flightTimeCosts: bestCosts,
        };
        const refreshed = computeChainPlan(candidateSnapshot, fixed0);
        let refreshedEstimate: ChainFlightEstimate | undefined;
        if (
          refreshed !== undefined &&
          !refreshed.overCapacity &&
          refreshed.stops.length > 0 &&
          validateLoopTransfers(refreshed, candidateSnapshot).length === 0
        ) {
          const refreshedStops = refreshed.stops.map(({ naturalId, planetName }) => ({
            naturalId,
            planetName,
          }));
          const refreshedLegCount = refreshedStops.length + 1;
          try {
            const recalculated = await estimate({
              ship,
              origin: input.origin,
              stops: refreshedStops,
              legPayloads: Array.from({ length: refreshedLegCount }, (_, index) =>
                legLoadWeight(refreshed, index + 1, refreshedLegCount),
              ),
              startAtMs,
              refuelAtOrigin: true,
              nativeRoute: true,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
            });
            if (input.signal?.aborted) {
              return { ok: false, reasons: ['已取消估算'] };
            }
            if (
              recalculated.ok &&
              Number.isFinite(recalculated.totalHours) &&
              recalculated.totalHours > 0 &&
              loopSupplyDays(recalculated.totalHours) === days &&
              recalculated.totalHours < est.totalHours
            ) {
              refreshedEstimate = recalculated;
            }
          } catch (e) {
            console.warn('[XIT/FLEET] loop refreshed estimate failed', e);
          }
        }
        if (refreshed !== undefined && refreshedEstimate !== undefined) {
          flightTimeOrder = bestOrder;
          flightTimeCosts = bestCosts;
          bestPlan = refreshed;
          bestEstimate = refreshedEstimate;
          validatedSnapshot = candidateSnapshot;
        } else {
          bestPlan = plan;
          bestEstimate = est;
        }
      }
      const reasons = validateLoopTransfers(bestPlan, validatedSnapshot);
      if (reasons.length > 0 && verifiedFallback !== undefined) {
        return fallbackResult();
      }
      return {
        ok: reasons.length === 0,
        reasons,
        plan: bestPlan,
        supplyDays: days,
        cycleHours: bestEstimate.totalHours,
        estimate: bestEstimate,
      };
    }
    previousTiming = { supplyDays: days, flightHours: est.totalHours };
    days = nextDays;
  }
  if (verifiedFallback !== undefined) {
    return fallbackResult();
  }
  return { ok: false, reasons: ['配货天数与装载后的预计飞行时长未收敛。'] };
}

export function useChainLoopPlanning(input: {
  ship: () => DispatchShip | undefined;
  bases: () => ChainPlannerBase[];
  manualBaseOrder?: () => boolean;
  waypointSortMode?: () => ChainWaypointSortMode;
  enabled: () => boolean;
}) {
  const result = ref<LoopPlanResult | undefined>(undefined);
  const computing = ref(false);
  // 循环为什么没结果（资格/缺载重/估时抛错）：界面横幅要能说清楚，不能留空条。
  const error = ref<string>();
  let token = 0;
  let abortController: AbortController | undefined;
  async function recompute() {
    const current = ++token;
    abortController?.abort();
    abortController = undefined;
    const ship = input.ship();
    const bases = input.bases();
    if (!input.enabled() || ship === undefined || bases.length === 0) {
      error.value = undefined;
      result.value = undefined;
      computing.value = false;
      return;
    }
    const capacity = shipChainCapacity(ship);
    if (capacity === undefined) {
      error.value = '该船缺少载重数据，无法估算循环周期。';
      result.value = undefined;
      computing.value = false;
      return;
    }
    const controller = new AbortController();
    abortController = controller;
    error.value = undefined;
    computing.value = true;
    try {
      const next = await computeLoopPlan({
        ship: ship.ship,
        origin: shipOriginNaturalId(ship),
        bases,
        manualBaseOrder: input.manualBaseOrder?.(),
        waypointSortMode: input.waypointSortMode?.(),
        capacity,
        signal: controller.signal,
      });
      if (current === token) {
        result.value = next;
      }
    } catch (e) {
      console.warn('[XIT/FLEET] loop plan failed', e);
      if (current === token) {
        error.value = `循环估算失败：${e instanceof Error ? e.message : String(e)}`;
        result.value = undefined;
      }
    } finally {
      if (current === token) {
        computing.value = false;
      }
    }
  }
  watch(
    [
      () => input.enabled(),
      () => input.ship()?.ship,
      () => input.ship()?.ship.condition,
      () => input.ship()?.cargoStore,
      () => input.ship()?.exchangeCode,
      () => input.bases(),
      () => input.manualBaseOrder?.(),
      () => input.waypointSortMode?.(),
      () => {
        const mode = input.waypointSortMode?.();
        return mode === 'distance' || mode === 'flight-time'
          ? `${starsStore.all.value?.length ?? 0}|${starsVersion.value}|${orbitVersion.value}`
          : undefined;
      },
      () => {
        const mode = input.waypointSortMode?.();
        return mode === 'distance' || mode === 'flight-time' ? routesStore.version : undefined;
      },
      () => {
        if (input.waypointSortMode?.() !== 'flight-time') {
          return undefined;
        }
        const bp = input.ship()?.ship.blueprintNaturalId;
        return bp ? blueprintsStore.getByNaturalId(bp) !== undefined : false;
      },
    ],
    () => void recompute(),
    { immediate: true },
  );
  onScopeDispose(() => {
    token++;
    abortController?.abort();
    abortController = undefined;
  });
  return { result, computing, error, recompute };
}
