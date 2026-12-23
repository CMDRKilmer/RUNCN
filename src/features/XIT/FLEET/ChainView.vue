<script setup lang="ts">
import { useId } from 'vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import BaseAlias from '@src/components/BaseAlias.vue';
import Tooltip from '@src/components/Tooltip.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import { getResupplyDays } from '@src/core/burn';
import FleetTabs, { type FleetTabItem } from './FleetTabs.vue';
import { useChainPlanning } from './use-chain-planning';
import { useChainLoopPlanning } from './use-chain-loop-planning';
import {
  shipLabel,
  formatFlightDuration,
  estimateMarketBillCost,
  purchaseBillOrderBookKeys,
  type MarketBillCost,
} from './chain-format';
import type { ShipChainPlan } from './chain-allocation';
import type {
  ChainPlannerBase,
  ChainPlan,
  ChainStopPlan,
  ChainWaypointSortMode,
} from './chain-types';
import {
  chainShipFirstRefill,
  chainShipFuelCaps,
  type ChainFlightEstimate,
  type ChainFlightLeg,
} from './chain-flight-time';
import { billTotals, type DispatchShip } from '@src/features/XIT/FLEET/utils';
import { matWeightVolume } from './chain-data';
import { getBaseGroups } from '@src/core/base-groups';
import { useTileState } from '@src/store/user-data-tiles';

import { showConfirmationOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { buildNativeWaypoints, withOriginRefuels, type NativeWaypoint } from './native-route-plan';
import {
  nativeRouteRecords,
  recordNativeRoute,
  removeNativeRoute,
  type NativeRouteRecord,
} from './native-route-registry';
import {
  checkNativeRoute,
  hasPendingRouteRequest,
  planNativeRouteCargoUpdate,
  socketAssignRoute,
  socketDeleteRoute,
  socketGetRoutes,
  updateNativeRouteCargo,
  type NativeRouteCargoChange,
  type RouteData,
  type RouteWritePlan,
} from './native-route-socket';
import { readRouteExecutions } from './native-route-rte';
import type { RouteStatus } from './native-route-rte';
import {
  gameRouteRecord,
  matchRunningRoutes,
  recordsToRemoveAfterDelete,
  routeProgressText,
  routeReturnArrowState,
  routeStopStates,
  withoutRouteDefinition,
  type RouteStopState,
} from './native-route-game';
import { gameRouteDefinitions, gameRunningRoutes, liveNativeRoutes } from './native-route-live';
import type { NativeRouteLoopSnapshot } from './native-route-generation';
import type { NativeRouteGenerationController } from './use-native-route-generation';
import { stagedDispatch } from './staged';
import {
  nativeRoutePurchasePackage,
  billShortfall,
  nativeRouteOriginBill,
  nativeRouteUsableDays,
  cxShortfallPackage,
  readOriginStock,
} from './native-route-purchase';
import {
  loopRecurringBill,
  loopStockingBill,
  loopStockingRounds,
  loopSustain,
  fuelPerRound,
  sustainRounds,
} from './native-route-loop';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';
import { fixed0, fixed02 } from '@src/utils/format';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import { gameNow } from '@src/infrastructure/fio/orbit';
import { vDraggable } from 'vue-draggable-plus';
import { grip } from '@src/components/grip';
import GripChar from '@src/components/grip/GripChar.vue';

const { ships, bases, routeGeneration, toolbarTarget, requestedGroup } = defineProps<{
  ships: DispatchShip[];
  bases: ChainPlannerBase[];
  routeGeneration: NativeRouteGenerationController;
  toolbarTarget?: HTMLElement | null;
  requestedGroup?: string;
}>();

const emit = defineEmits<{
  consumeRequestedGroup: [];
  openBsn: [];
}>();

const pendingGeneration = computed(() => routeGeneration.active.value);

// ── 状态 ─────────────────────────────────────────────────────
// 选中的产业链分组（「基地配置」页签录入的供应链分组名）。
const chainGroup = useTileState<string | undefined>('chainGroup', undefined);
const configOpen = useTileState<boolean>('chainConfigOpen', true);
// 分配到本环线的船只（单选，沿用数组存储以兼容旧配置）。
const chainShipIds = useTileState<string[] | undefined>('chainShipIds', undefined);
// 分组内勾选参与的基地：undefined = 默认全选。
const chainBaseIds = useTileState<string[] | undefined>('chainBaseIds', undefined);
const manualWaypointIds = useTileState<string[] | undefined>('chainWaypointOrder', undefined);
const waypointSortMode = useTileState<ChainWaypointSortMode>('chainWaypointSortMode', 'chain');
function setWaypointSortMode(mode: ChainWaypointSortMode) {
  waypointSortMode.value = mode;
  manualWaypointIds.value = undefined;
}
// 循环模式（原生 RT Loop，v1 仅单船）：开启后按飞行周期重算运量，生成时打开游戏 Loop。
const chainLoopMode = useTileState<boolean>('chainLoopMode', false);
const allowPartialCargo = useTileState<boolean>('chainAllowPartialCargo', false);
// 允许从 CX 采购组内产出、但未被上游产量或空间站库存补足的缺口。
const buyGap = useTileState<boolean>('chainBuyGap', false);
// 单趟补给天数上限：undefined 沿用全局 BURN 补给天数；null 表示清空（自动按舱容与仓储上限适配）。
const savedChainSupplyDays = useTileState<number | null | undefined>('chainSupplyDays', undefined);
const chainSupplyDays = computed<number | undefined>({
  get: () => {
    if (savedChainSupplyDays.value === null) {
      return undefined;
    }
    if (savedChainSupplyDays.value !== undefined) {
      return savedChainSupplyDays.value;
    }
    const fallback = getResupplyDays() ?? 10;
    return Number.isFinite(fallback) && fallback >= 0 ? fallback : 10;
  },
  set: value => {
    if (value === undefined || !Number.isFinite(value)) {
      savedChainSupplyDays.value = null;
      return;
    }
    savedChainSupplyDays.value = Math.max(0, value);
  },
});

// 换分组时重置基地勾选（新分组默认全选）。
watch(chainGroup, () => {
  chainBaseIds.value = undefined;
  manualWaypointIds.value = undefined;
});

// ── 分组 ─────────────────────────────────────────────────────
const allGroups = computed(() => {
  const map = new Map<string, string>();
  for (const base of bases) {
    for (const g of getBaseGroups(base.siteId) ?? []) {
      const key = g.toLowerCase();
      if (!map.has(key)) {
        map.set(key, g);
      }
    }
  }
  return [...map.values()].sort((a, b) => a.localeCompare(b));
});

const groupSelect = computed({
  get: () => chainGroup.value ?? '',
  set: (v: string) => {
    chainGroup.value = v === '' ? undefined : v;
  },
});

const groupBases = computed(() => {
  const g = chainGroup.value;
  if (g === undefined) {
    return [];
  }
  const key = g.toLowerCase();
  return bases.filter(x =>
    (getBaseGroups(x.siteId) ?? []).some(name => name.toLowerCase() === key),
  );
});

// 分组内勾选参与环线的基地。
const selectedBaseIds = computed(() => {
  if (chainBaseIds.value === undefined) {
    return groupBases.value.map(x => x.naturalId);
  }
  const present = new Set(groupBases.value.map(x => x.naturalId));
  return chainBaseIds.value.filter(id => present.has(id));
});

const selectedBases = computed(() => {
  const selected = groupBases.value.filter(x => selectedBaseIds.value.includes(x.naturalId));
  const order = manualWaypointIds.value;
  if (order === undefined) {
    return selected;
  }
  const positions = new Map(order.map((id, index) => [id, index]));
  return selected.sort(
    (a, b) =>
      (positions.get(a.naturalId) ?? order.length) - (positions.get(b.naturalId) ?? order.length),
  );
});

function setBaseSelected(id: string, selected: boolean) {
  const current = selectedBaseIds.value;
  if (selected) {
    chainBaseIds.value = current.includes(id) ? current : [...current, id];
  } else {
    chainBaseIds.value = current.filter(x => x !== id);
  }
}

function selectAllBases() {
  chainBaseIds.value = groupBases.value.map(x => x.naturalId);
}

function clearAllBases() {
  chainBaseIds.value = [];
}

const groupOptions = computed(() => [
  { label: '选择产业链分组…', value: '' },
  ...allGroups.value.map(g => ({ label: g, value: g })),
]);

// ── 船只 ─────────────────────────────────────────────────────
const eligibleShips = computed(() =>
  ships
    .filter(x => x.warehouseStore && x.cargoStore)
    .sort((a, b) => shipLabel(a).localeCompare(shipLabel(b))),
);

const selectedShip = computed(() => {
  const id = chainShipIds.value?.[0];
  if (id === undefined) {
    return undefined;
  }
  return eligibleShips.value.find(x => x.ship.id === id);
});

const selectedShips = computed(() => (selectedShip.value ? [selectedShip.value] : []));

function selectShip(id: string) {
  chainShipIds.value = selectedShip.value?.ship.id === id ? [] : [id];
}

function clearSelectedShip() {
  chainShipIds.value = [];
}

const {
  basePlan,
  fittedSupplyDays,
  flightEstimates,
  flightTimesLoading,
  flightTimeOrderStatus,
  flightTimeOrderError,
  timeAlloc,
  shipPlans,
  loading,
  unusedShipCount,
  allocBanner,
  filteredStopNotices,
} = useChainPlanning({
  ships: () => selectedShips.value,
  bases: () => selectedBases.value,
  manualBaseOrder: () => manualWaypointIds.value !== undefined,
  waypointSortMode: () => waypointSortMode.value,
  flightTimeOrderEnabled: () => !(chainLoopMode.value && selectedShips.value.length === 1),
  maxSupplyDays: () => chainSupplyDays.value,
  buyGap: () => !chainLoopMode.value && buyGap.value,
});

const cappedSupplyDaysText = computed(() => {
  const requested = chainSupplyDays.value;
  const fitted = fittedSupplyDays.value;
  if (requested === undefined || fitted === undefined || !Number.isFinite(fitted)) {
    return '';
  }
  return fitted < requested - 1e-6 ? `实配 ${fixed02(fitted)} 天` : '';
});

const supplyDaysTooltip = computed(() => {
  const fitted = fittedSupplyDays.value;
  const fittedText =
    fitted !== undefined && Number.isFinite(fitted) ? `，当前实配 ${fixed02(fitted)} 天` : '';
  if (chainSupplyDays.value === undefined) {
    return `单趟补给天数：自动按飞船剩余舱容与基地仓储上限适配最大天数${fittedText}。`;
  }
  return `单趟补给天数上限（受飞船剩余舱容与基地仓储上限影响${fittedText}；清空恢复自动适配）。`;
});

// ── 循环模式（单船）─────────────────────────────────────
const loopShip = computed(() => selectedShip.value);
const {
  result: loopPlan,
  computing: loopComputing,
  error: loopError,
} = useChainLoopPlanning({
  ship: () => loopShip.value,
  bases: () => selectedBases.value,
  manualBaseOrder: () => manualWaypointIds.value !== undefined,
  waypointSortMode: () => waypointSortMode.value,
  enabled: () => chainLoopMode.value && loopShip.value !== undefined,
});
const waypointBases = computed({
  get: () => {
    const selected = selectedBases.value;
    if (manualWaypointIds.value !== undefined) {
      return selected;
    }
    const plan = chainLoopMode.value ? loopPlan.value?.plan : basePlan.value;
    const positions = new Map(plan?.stops.map((stop, index) => [stop.naturalId, index]));
    return [...selected].sort(
      (a, b) =>
        (positions.get(a.naturalId) ?? selected.length) -
        (positions.get(b.naturalId) ?? selected.length),
    );
  },
  set: (bases: ChainPlannerBase[]) => {
    manualWaypointIds.value = bases.map(base => base.naturalId);
  },
});
const waypointDragBinding = [waypointBases, grip.draggable];

// 循环计划可用：开关开 + 单船 + 估时成功且有计划。规划表与生成向导据此切到循环口径。
const loopActive = computed(
  () =>
    chainLoopMode.value &&
    loopShip.value !== undefined &&
    loopPlan.value?.ok === true &&
    loopPlan.value.plan !== undefined,
);
const loopCycleText = computed(() => {
  const hours = loopPlan.value?.cycleHours;
  return hours === undefined ? '' : formatFlightDuration(hours * 3600000);
});
// 满载可用天数（满载加权分摊展示口径：总舱容 ÷ Σ净日耗）。
const loopSupplyText = computed(() => {
  const days = loopPlan.value?.plan?.fullLoadUsableDays;
  return days === undefined ? '' : `${days.toFixed(1)} 天`;
});
const loopStartup = computed(() => {
  const ship = loopShip.value;
  const result = loopPlan.value;
  if (!loopActive.value || loopComputing.value || !ship || !result?.plan || !result.estimate) {
    return undefined;
  }
  const plan = result.plan;
  const fuel = fuelPerRound(result.estimate.legs, chainShipFuelCaps(ship.ship));
  const returned = plan.loopOriginReturn ?? {};
  const bill = loopStockingBill(
    plan.cxBill,
    returned,
    fuel,
    chainShipFirstRefill(ship.ship, fuel),
    1,
  );
  const stock = readOriginStock(plan.originNaturalId);
  const shortfall = billShortfall(bill, stock);
  const manualShortfall = billShortfall(returned, stock);
  const marketLimits: Record<string, number> = {};
  for (const [ticker, amount] of Object.entries(shortfall)) {
    const supply = cxobStore.getByTicker(`${ticker}.${ship.exchangeCode}`)?.supply;
    const needed = amount - (manualShortfall[ticker] ?? 0);
    if (supply !== undefined && supply < needed) {
      marketLimits[ticker] = needed - supply;
    }
  }
  return { shortfall, marketLimits, returned };
});

const routeNotice = ref<string>();
const routeCheck = shallowRef<{ controller: AbortController; shipId: string }>();
const routeCheckIssues = ref<string[]>([]);
const nativeRouteCandidate = computed(() => {
  if (selectedShips.value.length !== 1) {
    return undefined;
  }
  if (chainLoopMode.value) {
    const ship = loopShip.value;
    const plan = loopPlan.value?.plan;
    return loopActive.value && !loopComputing.value && ship && plan ? { ship, plan } : undefined;
  }
  return !loading.value &&
    flightTimeOrderStatus.value !== 'computing' &&
    shipPlans.value.length === 1
    ? shipPlans.value[0]
    : undefined;
});

const nativeRouteDraft = computed(() => {
  const candidate = nativeRouteCandidate.value;
  if (candidate === undefined) {
    return undefined;
  }
  const cargo = candidate.ship.cargoStore;
  const emptyCargo =
    cargo !== undefined &&
    cargo.items.length === 0 &&
    cargo.weightLoad === 0 &&
    cargo.volumeLoad === 0;
  try {
    return {
      waypoints: buildNativeWaypoints(
        candidate.plan,
        emptyCargo,
        chainLoopMode.value,
        allowPartialCargo.value,
      ),
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
});

function plannedUnloadAll(plan: ChainPlan, index: number) {
  return (
    nativeRouteCandidate.value?.plan === plan &&
    nativeRouteDraft.value?.waypoints?.[index]?.steps.some(step => step.kind === 'unload-all') ===
      true
  );
}

const unloadAllTooltip = '卸下到站时舱内全部物料，分配前请确认没有计划外物料。';

watch([nativeRouteDraft, chainGroup], () => {
  routeCheckIssues.value = [];
});
onBeforeUnmount(() => routeCheck.value?.controller.abort());

function captureLoopSnapshot(
  candidate: ShipChainPlan,
  waypointCount: number,
): NativeRouteLoopSnapshot {
  const estimate = loopPlan.value?.estimate;
  if (estimate === undefined || estimate.legs.length !== waypointCount) {
    throw new Error('循环估时与航点不匹配。');
  }
  const legs = estimate.legs.map(leg => {
    if (leg.settings === undefined) {
      throw new Error(`${leg.from} → ${leg.to} 缺少循环飞行档位。`);
    }
    return leg.settings;
  });
  return {
    cycleHours: estimate.totalHours,
    fuel: fuelPerRound(estimate.legs, chainShipFuelCaps(candidate.ship.ship)),
    // 档位按目的地存储，归航段对应第 0 个航点。
    legs: [legs.at(-1)!, ...legs.slice(0, -1)],
  };
}

async function generateNativeRoute() {
  const candidate = nativeRouteCandidate.value;
  if (
    candidate === undefined ||
    pendingGeneration.value !== undefined ||
    routeCheck.value !== undefined ||
    cargoUpdating.value ||
    chainTab.value !== 'plan'
  ) {
    return;
  }
  const group = chainGroup.value;
  const check = new AbortController();
  routeCheck.value = { controller: check, shipId: candidate.ship.ship.id };
  routeCheckIssues.value = [];
  cargoUpdatePreview.value = undefined;
  routeNotice.value = undefined;
  try {
    const loop = chainLoopMode.value;
    const draft = nativeRouteDraft.value;
    if (draft?.waypoints === undefined) {
      throw new Error(draft?.error ?? '缺少原生 RT 规划。');
    }
    const waypoints = draft.waypoints;
    const loopSnapshot = loop ? captureLoopSnapshot(candidate, waypoints.length) : undefined;
    const checkedRoute = await checkNativeRoute(waypoints, check.signal);
    if (check.signal.aborted) {
      return;
    }
    if (nativeRouteDraft.value !== draft || chainGroup.value !== group) {
      routeCheckIssues.value = ['规划已更新，请核对后重新生成。'];
      return;
    }
    if (checkedRoute.issues.length > 0) {
      routeCheckIssues.value = checkedRoute.issues;
      return;
    }
    routeGeneration.start({
      candidate,
      initialWaypoints: waypoints,
      checkedRoute,
      chainName: group ?? '',
      loopPlan: loopSnapshot,
    });
    await focusPendingRoute();
  } catch (err) {
    if (!check.signal.aborted) {
      routeCheckIssues.value = [err instanceof Error ? err.message : String(err)];
    }
  } finally {
    routeCheck.value = undefined;
  }
}

interface CargoUpdateOption {
  record: NativeRouteRecord;
  changes: NativeRouteCargoChange[];
}

interface CargoUpdatePreview {
  companyId: string;
  draftWaypoints: NativeWaypoint[];
  plan: RouteWritePlan;
  snapshot: NativeRouteLoopSnapshot;
  returned: ChainPlan['loopOriginReturn'];
  options: CargoUpdateOption[];
}

const cargoUpdatePreview = shallowRef<CargoUpdatePreview>();
const cargoUpdateRouteId = ref<string>();
const cargoUpdating = ref(false);
const cargoUpdateChoice = computed(() =>
  cargoUpdatePreview.value?.options.find(
    option => option.record.routeId === cargoUpdateRouteId.value,
  ),
);
const cargoUpdateOptions = computed(() =>
  (cargoUpdatePreview.value?.options ?? []).map(({ record }) => ({
    value: record.routeId,
    label: `${record.name}（${record.naturalId}）`,
  })),
);
watch([nativeRouteDraft, chainGroup], () => (cargoUpdatePreview.value = undefined));

function routeIsUnassigned(route: RouteData) {
  return (
    shipsStore.all.value?.every(
      ship =>
        ship.assignedRoute !== undefined &&
        !sameNaturalId(ship.assignedRoute ?? undefined, route.id) &&
        !sameNaturalId(ship.assignedRoute ?? undefined, route.naturalId),
    ) === true
  );
}

async function previewCargoUpdate() {
  const candidate = nativeRouteCandidate.value;
  const draftWaypoints = nativeRouteDraft.value?.waypoints;
  const companyId = userDataStore.companyId;
  const group = chainGroup.value?.trim();
  if (
    !chainLoopMode.value ||
    !candidate ||
    !draftWaypoints ||
    !companyId ||
    pendingGeneration.value !== undefined ||
    assigningRouteId.value !== undefined ||
    routeCheck.value !== undefined ||
    cargoUpdating.value
  ) {
    return;
  }
  const check = new AbortController();
  routeCheck.value = { controller: check, shipId: candidate.ship.ship.id };
  routeCheckIssues.value = [];
  cargoUpdatePreview.value = undefined;
  routeNotice.value = undefined;
  try {
    const snapshot = captureLoopSnapshot(candidate, draftWaypoints.length);
    const waypoints = withOriginRefuels(draftWaypoints);
    const checkedRoute = await checkNativeRoute(waypoints, check.signal);
    if (checkedRoute.issues.length > 0) {
      routeCheckIssues.value = checkedRoute.issues;
      return;
    }
    const routes = await socketGetRoutes();
    check.signal.throwIfAborted();
    if (
      nativeRouteDraft.value?.waypoints !== draftWaypoints ||
      userDataStore.companyId !== companyId
    ) {
      throw new Error('规划已更新，请重新预览配货。');
    }
    const plan = { waypoints, legs: snapshot.legs, checkedRoute };
    const options: CargoUpdateOption[] = [];
    for (const route of routes) {
      const record = nativeRouteRecords.value[route.id];
      if (
        record?.loop !== true ||
        record.shipId !== candidate.ship.ship.id ||
        record.chainName !== group ||
        !routeIsUnassigned(route)
      ) {
        continue;
      }
      const changes = planNativeRouteCargoUpdate(route, plan);
      if (changes !== undefined && (changes.length > 0 || record.fuelPerRound === undefined)) {
        options.push({ record, changes });
      }
    }
    if (options.length === 0) {
      routeNotice.value =
        '没有可更新的循环 RT。航线须未分配，航点、步骤和档位须与规划一致，且货量有差异。';
      return;
    }
    cargoUpdateRouteId.value = options[0]!.record.routeId;
    cargoUpdatePreview.value = {
      companyId,
      draftWaypoints,
      plan,
      snapshot,
      returned: candidate.plan.loopOriginReturn,
      options,
    };
  } catch (err) {
    if (!check.signal.aborted) {
      routeCheckIssues.value = [err instanceof Error ? err.message : String(err)];
    }
  } finally {
    routeCheck.value = undefined;
  }
}

async function applyCargoUpdate() {
  const preview = cargoUpdatePreview.value;
  const choice = cargoUpdateChoice.value;
  if (
    !preview ||
    !choice ||
    cargoUpdating.value ||
    assigningRouteId.value !== undefined ||
    routeCheck.value ||
    pendingGeneration.value !== undefined
  ) {
    return;
  }
  const { record, changes } = choice;
  cargoUpdating.value = true;
  cargoUpdatePreview.value = undefined;
  routeNotice.value = `正在更新 ${record.naturalId} 的配货…`;
  try {
    const route = await updateNativeRouteCargo(
      record.routeId,
      preview.plan,
      changes,
      route =>
        userDataStore.companyId === preview.companyId &&
        assigningRouteId.value === undefined &&
        routeIsUnassigned(route),
      () => {
        if (nativeRouteDraft.value?.waypoints !== preview.draftWaypoints) {
          throw new Error('规划已更新，请重新预览配货。');
        }
        // 逐条写入可能中途失败，旧的耗油、周期和周转货快照此时不再适用。
        recordNativeRoute({
          ...record,
          cycleHours: undefined,
          fuelPerRound: undefined,
          loopOriginReturn: undefined,
          waypoints: record.waypoints.map(waypoint => ({ ...waypoint, flightHours: undefined })),
        });
      },
    );
    if (userDataStore.companyId !== preview.companyId) {
      return;
    }
    if (changes.length === 0 && nativeRouteDraft.value?.waypoints !== preview.draftWaypoints) {
      throw new Error('规划已更新，请重新预览配货。');
    }
    recordNativeRoute({
      ...record,
      repeats: route.repeats,
      cycleHours: preview.snapshot.cycleHours,
      fuelPerRound: preview.snapshot.fuel,
      loopOriginReturn: preview.returned,
      waypoints: gameRouteRecord(route, record.shipId).waypoints.map((waypoint, index) => ({
        ...waypoint,
        location: preview.plan.waypoints[index]!.location,
        flightHours: preview.snapshot.legs[index]?.hours,
      })),
    });
    routeNotice.value =
      changes.length === 0
        ? `已同步 ${record.naturalId} 的配货快照。`
        : `已更新 ${record.naturalId} 的 ${changes.length} 项配货。`;
  } catch (err) {
    routeNotice.value = `更新配货中断。${err instanceof Error ? err.message : String(err)}`;
  } finally {
    cargoUpdating.value = false;
  }
}

interface NativeRouteView {
  record: NativeRouteRecord;
  ship: PrunApi.Ship | undefined;
  loads: NativeRouteLoad[];
  capacity: { weight: number; volume: number };
  // 有船按游戏里的分配在跑（`ship.assignedRoute` / RTE 命中）。
  running: boolean;
  // 游戏侧 Loop 开关（服务端 repeats 为准）：运行中卡片标「循环」。
  repeats: boolean;
  cxBurnCode: string | undefined;
  // 循环航线（本地标记或服务端 repeats 开）：显示周期/支撑轮数，运行中也可补货。
  isLoop: boolean;
  // 生成时快照的飞行周期文本（预计）；非循环或无快照为空。
  cycleText: string;
  // 满载可用天数文本（满载加权分摊：总舱容 ÷ ΣBURN 净日耗）；非循环或无数据为空。
  supplyText: string;
  // 出发地库存可支撑轮数文本（∞ = 无消耗）。
  sustainText: string;
  // RTE 阻塞/等待状态（待实采校准）：blocked / waiting / undefined。
  status: RouteStatus | undefined;
  // 卡片告警（船况、循环停止、库存不足、阻塞）。
  alerts: string[];
  // 循环补货包：按 1 轮 roundBill 扣出发地库存的缺口（运行中也可用）。
  replenish: UserData.ActionPackageData | undefined;
  // 未运行时的备货采购包：出发地装载清单扣掉仓库现有库存。
  purchase: UserData.ActionPackageData | undefined;
}

// 循环卡片的运行态信息：周期、支撑轮数、补货缺口与告警。燃料只认记录里的每轮快照，
// 没有快照（游戏手建的循环航线）就不给支撑轮数，见 loopSustain。
function loopCardInfo(
  record: NativeRouteRecord,
  ship: PrunApi.Ship | undefined,
  running: boolean,
  status: RouteStatus | undefined,
) {
  const isLoop = record.loop === true || record.repeats === true;
  const alerts: string[] = [];
  if (ship !== undefined && ship.condition < 0.8) {
    alerts.push(`船况 ${Math.round(ship.condition * 100)}%（低于 80%，建议维修后再跑）。`);
  }
  if (record.repeats === true && !running) {
    alerts.push('循环已开但无船执行：可能 PRO 失效或已解除分配，请续费后重新分配。');
  }
  // 状态文案是从手册候选词推的（未实采）：只对循环航线报，别外溢到单趟卡片。
  if (isLoop) {
    if (status === 'blocked') {
      alerts.push('阻塞：步骤缺料或目标仓库无空间；飞行段阻塞需解除分配后重新分配。');
    } else if (status === 'waiting') {
      alerts.push('等待中：上游产出或仓库空间不足。');
    }
  }
  // 非循环卡片不展示周期/支撑轮数/补货，跳过仓库与账单读取。
  if (!isLoop) {
    return {
      isLoop,
      cycleText: '',
      supplyText: '',
      sustainText: '—',
      alerts,
      replenish: undefined,
    };
  }
  const cycleText =
    record.cycleHours === undefined ? '' : formatFlightDuration(record.cycleHours * 3600000);
  // 满载可用（满载加权分摊展示口径）：船总舱容 ÷ Σ航点基地净日耗；BURN 未加载显示 —。
  const cargoCapacity = nativeRouteCapacity(ship);
  const supplyDays =
    cargoCapacity.weight > 0 ? nativeRouteUsableDays(record.waypoints, cargoCapacity) : undefined;
  const supplyText = supplyDays === undefined ? '' : `${supplyDays.toFixed(1)} 天`;
  const origin = record.waypoints[0]?.location.trim() ?? '';
  // 燃料只认生成时快照（见 loopSustain）：游戏里手建的循环航线没快照时不给支撑轮数，
  // 补货包也只按物料算，避免拿罐容量当整圈油耗去误报「不足 1 轮」。
  const cargo = nativeRouteOriginBill(record);
  const stock = readOriginStock(origin);
  const fuel = record.fuelPerRound;
  const returned = record.loopOriginReturn;
  let { bill, sustain } = loopSustain(cargo, fuel, stock);
  if (returned !== undefined && fuel !== undefined) {
    const recurring = loopRecurringBill(cargo, returned, fuel);
    if (running) {
      bill = recurring;
      sustain = sustainRounds(recurring, stock);
    } else {
      const firstRefill = ship === undefined ? fuel : chainShipFirstRefill(ship, fuel);
      bill = loopStockingBill(cargo, returned, fuel, firstRefill, 1);
      sustain = loopStockingRounds(bill, recurring, stock);
      for (const [ticker, amount] of Object.entries(returned)) {
        const missing = amount - (stock[ticker] ?? 0);
        if (missing > 0) {
          alerts.push(`首轮需在出发地备好周转货 ${ticker} ×${missing}。`);
        }
      }
    }
  }
  const sustainText = sustain === undefined ? '—' : sustain === Infinity ? '∞' : String(sustain);
  if (sustain !== undefined && sustain < 1) {
    alerts.push(running ? '出发地外部补给不足 1 轮。' : '出发地库存不足 1 轮，请补货后再分配。');
  }
  const exchangeCode = origin === '' ? undefined : exchangesStore.getByNaturalId(origin)?.code;
  const replenishBill = { ...bill };
  if (exchangeCode !== undefined) {
    for (const ticker of ['SF', 'FF']) {
      if ((replenishBill[ticker] ?? 0) <= 0) {
        continue;
      }
      const book = cxobStore.getByTicker(`${ticker}.${exchangeCode}`);
      if (book !== undefined && book.sellingOrders.length === 0) {
        delete replenishBill[ticker];
        alerts.push(`${ticker} 在该交易所没有卖单，请手动准备燃料。`);
      }
    }
  }
  return {
    isLoop,
    cycleText,
    supplyText,
    sustainText,
    alerts,
    replenish: cxShortfallPackage(origin, replenishBill, running ? undefined : returned),
  };
}

// 同一条航线可能同时被两艘船执行：key 必须带上船，否则 Vue 会报重复 key。
function nativeRouteRowKey(entry: NativeRouteView) {
  return `${entry.record.routeId}|${entry.ship?.id ?? entry.record.shipId}`;
}

function nativeRouteCardKey(entry: NativeRouteView) {
  const id = entry.record.naturalId.trim().toUpperCase() || entry.record.routeId;
  return `${id}|${entry.ship?.id ?? entry.record.shipId}`;
}

const nativeRoutes = computed<NativeRouteView[]>(() => {
  const dedup = pendingGeneration.value?.createdRoute ?? pendingGeneration.value?.partialRoute;
  return liveNativeRoutes.value
    .filter(
      row =>
        dedup === undefined ||
        (row.record.routeId !== dedup.id && !sameNaturalId(row.record.naturalId, dedup.naturalId)),
    )
    .map(row => {
      const ship = shipsStore.getById(row.shipId);
      const repeats = row.record.repeats === true;
      const loopInfo = loopCardInfo(row.record, ship, row.running, row.status);
      const extraWarnings = routeGeneration.routeWarnings.value[row.record.routeId] ?? [];
      return {
        record: row.record,
        ship,
        loads: nativeRouteLoads(row.record),
        capacity: nativeRouteCapacity(ship),
        running: row.running,
        repeats,
        cxBurnCode:
          row.running && repeats
            ? exchangesStore.getByNaturalId(row.record.waypoints[0]?.location.trim())?.code
            : undefined,
        status: row.status,
        ...loopInfo,
        alerts: [...extraWarnings, ...loopInfo.alerts],
        purchase: row.running ? undefined : nativeRoutePurchasePackage(row.record),
      };
    });
});

interface PendingRouteView {
  key: string;
  record: NativeRouteRecord;
  loads: NativeRouteLoad[];
  capacity: { weight: number; volume: number };
  repeats: boolean;
}

const pendingRouteView = computed<PendingRouteView | undefined>(() => {
  const pending = pendingGeneration.value;
  if (pending === undefined) {
    return undefined;
  }
  const known = pending.createdRoute ?? pending.partialRoute;
  const record: NativeRouteRecord = {
    routeId: known?.id ?? pending.key,
    naturalId: known?.naturalId ?? '',
    name: pending.name,
    shipId: pending.ship.id,
    shipLabel: pending.shipLabel,
    chainName: pending.chainName,
    createdAt: 0,
    loop: pending.loop ? true : undefined,
    cycleHours: pending.cycleHours,
    repeats: pending.loop,
    waypoints: pending.waypoints,
  };
  return {
    key: pending.key,
    record,
    loads: nativeRouteLoads(record),
    capacity: nativeRouteCapacity(pending.ship),
    repeats: pending.loop,
  };
});

type RunningTabItem =
  { kind: 'route'; key: string; entry: NativeRouteView } | { kind: 'pending'; key: string };

const runningTabItems = computed<RunningTabItem[]>(() => {
  const running: RunningTabItem[] = [];
  const unassigned: RunningTabItem[] = [];
  for (const entry of nativeRoutes.value) {
    const item: RunningTabItem = {
      kind: 'route',
      key: nativeRouteRowKey(entry),
      entry,
    };
    if (entry.running) {
      running.push(item);
    } else {
      unassigned.push(item);
    }
  }
  const pending = pendingGeneration.value;
  if (pending !== undefined) {
    unassigned.unshift({ kind: 'pending', key: pending.key });
  }
  return [...running, ...unassigned];
});

const assigningRouteId = ref<string>();
const enablingLoopRouteId = ref<string>();

function assignShipDisabledReason(entry: NativeRouteView): string | undefined {
  if (cargoUpdating.value) {
    return '正在更新配货，请稍后再分配';
  }
  if (assigningRouteId.value !== undefined) {
    return assigningRouteId.value === entry.record.routeId ? '正在分配船只…' : '正在分配其他航线…';
  }
  const ship = entry.ship;
  if (ship === undefined) {
    return '未关联船只，请到原生 RT 手动分配';
  }
  if (entry.record.loop === true && !entry.repeats) {
    return '循环尚未开启，请先开启循环后再分配船只';
  }
  const assigned = typeof ship.assignedRoute === 'string' ? ship.assignedRoute.trim() : '';
  if (assigned !== '') {
    if (assigned === entry.record.routeId || sameNaturalId(assigned, entry.record.naturalId)) {
      return '该船已分配到此航线';
    }
    return '该船已分配其他航线';
  }
  if (typeof ship.flightId === 'string' && ship.flightId.trim() !== '') {
    return '飞船正在航行中，无法分配';
  }
  return undefined;
}

function shipCargoBill(ship: PrunApi.Ship): Record<string, number> {
  const cargo = storagesStore.getById(ship.idShipStore);
  const bill: Record<string, number> = {};
  for (const item of cargo?.items ?? []) {
    const ticker = item.quantity?.material?.ticker;
    const amount = item.quantity?.amount ?? 0;
    if (ticker !== undefined && amount > 0) {
      bill[ticker] = (bill[ticker] ?? 0) + amount;
    }
  }
  return bill;
}

function routeHasUnloadAll(record: NativeRouteRecord) {
  return record.waypoints.some(waypoint => waypoint.steps.some(step => step.kind === 'unload-all'));
}

function onAssignRouteShipClick(e: Event, entry: NativeRouteView) {
  const ship = entry.ship;
  if (ship === undefined || entry.running || assignShipDisabledReason(entry) !== undefined) {
    return;
  }
  if (routeHasUnloadAll(entry.record)) {
    const cargoText = formatMaterials(shipCargoBill(ship));
    if (cargoText !== '') {
      showConfirmationOverlay(e, () => void assignRouteShip(entry), {
        message: `飞船货舱当前仍有物料（${cargoText}），该航线含「卸载全部」步骤会一并卸下，确认继续分配？`,
        confirmLabel: '继续分配',
      });
      return;
    }
  }
  void assignRouteShip(entry);
}

async function assignRouteShip(entry: NativeRouteView) {
  const shipId = entry.ship?.id;
  const targetRouteKey = entry.record.routeId;
  const targetNaturalId = entry.record.naturalId;
  if (
    shipId === undefined ||
    entry.running ||
    assigningRouteId.value !== undefined ||
    assignShipDisabledReason(entry) !== undefined
  ) {
    return;
  }
  assigningRouteId.value = targetRouteKey;
  routeNotice.value = undefined;
  try {
    const routeId = await resolveServerRouteId(entry.record);
    await socketAssignRoute(shipId, routeId, () => {
      if (cargoUpdating.value) {
        throw new Error('正在更新配货，已取消分配。');
      }
      const latestEntry = nativeRoutes.value.find(
        x =>
          x.record.routeId === routeId ||
          x.record.routeId === targetRouteKey ||
          sameNaturalId(x.record.naturalId, targetNaturalId),
      );
      if (latestEntry === undefined) {
        throw new Error('航线已不存在，已取消分配。');
      }
      if (latestEntry.running) {
        throw new Error('航线已有船只运行，无需重复分配。');
      }
      const latestShip = shipsStore.getById(shipId);
      if (latestShip === undefined) {
        throw new Error('飞船状态不可用，已取消分配。');
      }
      if (latestEntry.record.loop === true && !latestEntry.repeats) {
        throw new Error('循环尚未开启，请先开启循环后再分配船只。');
      }
      const assigned =
        typeof latestShip.assignedRoute === 'string' ? latestShip.assignedRoute.trim() : '';
      if (assigned !== '') {
        if (
          assigned === routeId ||
          assigned === targetRouteKey ||
          sameNaturalId(assigned, targetNaturalId)
        ) {
          throw new Error('飞船已分配到此航线，无需重复分配。');
        }
        throw new Error('飞船已分配其他航线，已取消分配。');
      }
      if (typeof latestShip.flightId === 'string' && latestShip.flightId.trim() !== '') {
        throw new Error('飞船正在航行中，已取消分配。');
      }
    });
    const latestShip = shipsStore.getById(shipId);
    routeNotice.value = `已将 ${latestShip?.name || latestShip?.registration || entry.record.shipLabel} 分配到 ${entry.record.naturalId}。`;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    routeNotice.value = `分配船只失败：${reason}`;
  } finally {
    assigningRouteId.value = undefined;
  }
}

async function retryRouteLoop(entry: NativeRouteView) {
  if (enablingLoopRouteId.value !== undefined) {
    return;
  }
  enablingLoopRouteId.value = entry.record.routeId;
  routeNotice.value = undefined;
  try {
    const routeId = await resolveServerRouteId(entry.record);
    await routeGeneration.retryEnableLoop(routeId);
    routeNotice.value = `已开启 ${entry.record.naturalId} 的循环执行。`;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    routeNotice.value = `开启循环失败：${reason}`;
  } finally {
    enablingLoopRouteId.value = undefined;
  }
}

function openPendingNativeRoute() {
  const naturalId =
    pendingGeneration.value?.createdRoute?.naturalId ??
    pendingGeneration.value?.partialRoute?.naturalId;
  void showBuffer(naturalId === undefined ? 'RT' : `RT ${naturalId}`);
}

// 未运行的航线：先备齐出发地物料，再去原生 RT 分配船只（分配即开始执行）。
function openRoutePurchase(entry: NativeRouteView) {
  if (entry.purchase === undefined) {
    return;
  }
  stagedDispatch.value = { pkg: entry.purchase };
  void showBuffer('XIT FLEETACT');
}

// 循环航线补货：船离港后出发地仓库空出，按 1 轮缺口补下一轮（运行中也可用）。
function openRouteReplenish(entry: NativeRouteView) {
  if (entry.replenish === undefined) {
    return;
  }
  stagedDispatch.value = { pkg: entry.replenish };
  void showBuffer('XIT FLEETACT');
}

// 用游戏里的真实航线列表校准本地记录：游戏里已经没有的航线（在游戏 UI 里删掉、没写成、
// 早期版本残留）直接丢弃，不再出现在「运行中」。船的分配优先用 `ship.assignedRoute`
// （随船下发），RTE 行只补充旧版游戏缺失该字段时的执行状态。
// 写航线期间不发请求——socket 响应没有 actionId，只能靠 FIFO 顺序匹配，
// 插一条就会让向导的对位错乱；被延后的这次校准（触发它的那次打开/点击）稍后自动补做，
// 不必再点一次页签。
let refreshingGameRoutes = false;
let gameRouteRetry: ReturnType<typeof setTimeout> | undefined;
// 航线增删的序号：刷新期间删掉航线后，旧快照会把已删除的航线写回列表，序号不一致就重拉。
let routeMutationSeq = 0;
function scheduleGameRouteRetry() {
  if (gameRouteRetry !== undefined) {
    return;
  }
  gameRouteRetry = setTimeout(() => {
    gameRouteRetry = undefined;
    void refreshGameRoutes();
  }, 1000);
}
onScopeDispose(() => {
  if (gameRouteRetry !== undefined) {
    clearTimeout(gameRouteRetry);
  }
});
async function refreshGameRoutes() {
  if (refreshingGameRoutes) {
    return;
  }
  if (hasPendingRouteRequest()) {
    scheduleGameRouteRetry();
    return;
  }
  refreshingGameRoutes = true;
  const companyId = userDataStore.companyId;
  try {
    // 响应反映的是发起请求那一刻的航线列表：期间向导可能刚建完一条航线（不在快照里，
    // 不能判定「已删除」），也可能刚删掉一条（不能把快照里的旧定义写回去）。
    for (let attempt = 0; attempt < 3; attempt++) {
      const seq = routeMutationSeq;
      const known = new Set(Object.keys(nativeRouteRecords.value));
      // 先拉航线、再开 RTE：RTE 窗口自己可能发 socket 请求，和航线请求混在一起会
      // 打乱按 FIFO 对位的响应匹配。
      const routes = await socketGetRoutes();
      if (userDataStore.companyId !== companyId) {
        return;
      }
      // 等待期间删过航线：这份快照已经过期，重拉一次；仍未稳定就放弃发布。
      if (seq !== routeMutationSeq) {
        continue;
      }
      for (const record of Object.values(nativeRouteRecords.value)) {
        const server = routes.find(
          x => x.id === record.routeId || sameNaturalId(x.naturalId, record.naturalId),
        );
        if (server === undefined) {
          if (!known.has(record.routeId)) {
            continue;
          }
          removeNativeRoute(record.routeId);
          continue;
        }
        // 界面路径创建时只有 RT 号：校准后换成服务端哈希 id，删除与配对都用它。
        if (server.id !== record.routeId) {
          removeNativeRoute(record.routeId);
          recordNativeRoute({ ...record, routeId: server.id });
          continue;
        }
      }
      // 定义先发布：航线卡片不必等 RTE 窗口读完执行状态。
      gameRouteDefinitions.value = routes;
      // 只有「运行中」页需要执行状态；计划页不做这次窗口操作。
      if (chainTab.value !== 'running') {
        break;
      }
      const executions = await readRouteExecutions();
      if (userDataStore.companyId !== companyId) {
        return;
      }
      // 读执行状态期间删过航线：这份执行状态对不上已发布的列表，重拉一份。
      if (seq !== routeMutationSeq) {
        continue;
      }
      gameRunningRoutes.value =
        executions === undefined ? undefined : matchRunningRoutes(routes, executions);
      break;
    }
  } catch {
    // socket 未就绪或超时：保留上一次结果，按本地记录继续显示，不打断面板。
  } finally {
    refreshingGameRoutes = false;
  }
}

function openNativeRoute(record: NativeRouteRecord) {
  void showBuffer(`RT ${record.naturalId}`);
}

function sameNaturalId(a: string | undefined, b: string | undefined) {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    a.trim().toUpperCase() === b.trim().toUpperCase()
  );
}

// 界面路径创建的记录没有服务端哈希 id：用游戏航线列表按 RT 号反查。
async function resolveServerRouteId(record: NativeRouteRecord) {
  try {
    const routes = await socketGetRoutes();
    return (
      routes.find(x => x.id === record.routeId || sameNaturalId(x.naturalId, record.naturalId))
        ?.id ?? record.routeId
    );
  } catch {
    return record.routeId;
  }
}

function onDeleteNativeRouteClick(e: Event, record: NativeRouteRecord) {
  const name = record.name.trim();
  const label = name === '' ? record.naturalId : `${name}（${record.naturalId}）`;
  showConfirmationOverlay(e, () => void deleteNativeRoute(record), {
    message: `删除原生 RT ${label}？游戏里的航线会一起删除。`,
    confirmLabel: '删除',
  });
}

async function deleteNativeRoute(record: NativeRouteRecord) {
  try {
    // 界面路径创建的记录只有 RT 号：先换成服务端 id，否则删除会打错对象。
    const routeId = await resolveServerRouteId(record);
    await socketDeleteRoute(routeId);
    // 删除发生在刷新等待期间时，让进行中的那次刷新丢掉旧快照、重新拉取。
    routeMutationSeq++;
    // 只清被删的那条航线：同一艘船 + 同一产业链可以有多条航线（历史记录也合法存在），
    // 删掉其中一条不代表别的航线被删或作废。
    for (const id of recordsToRemoveAfterDelete(
      nativeRouteRecords.value,
      record.routeId,
      record.naturalId,
    )) {
      removeNativeRoute(id);
      routeGeneration.clearRouteWarnings(id);
    }
    // 游戏 UI 手动创建的航线没有本地记录：直接把它从缓存的航线定义与执行列表里摘掉，
    // 不必等下一次校准（否则列表会一直显示这张已删除的卡）。
    gameRouteDefinitions.value = withoutRouteDefinition(
      gameRouteDefinitions.value ?? [],
      record.routeId,
      record.naturalId,
    );
    const running = gameRunningRoutes.value;
    if (running !== undefined) {
      gameRunningRoutes.value = {
        ...running,
        entries: running.entries.filter(
          x => x.route.id !== record.routeId && !sameNaturalId(x.route.naturalId, record.naturalId),
        ),
      };
    }
    routeNotice.value = `已删除原生 RT ${record.naturalId}。`;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    routeNotice.value =
      `删除原生 RT ${record.naturalId} 失败：${reason}` +
      '（游戏里仍有船只在使用该航线时无法删除，先解除分配再试。）';
  }
}

// 原生 RT 的逐段载重：按航点顺序累计（每站先卸后装），返程末行自然归零。
interface NativeRouteLoad {
  onArrival: { weight: number; volume: number };
  onDeparture: { weight: number; volume: number };
  // 按容量装卸后，离站载重未知。全舱卸载会将其重置为零。
  uncertain?: boolean;
  uncertainChange?: boolean;
}

function nativeRouteLoads(record: NativeRouteRecord): NativeRouteLoad[] {
  const state = { weight: 0, volume: 0 };
  const loads: NativeRouteLoad[] = [];
  let uncertain = false;
  for (const [index, waypoint] of record.waypoints.entries()) {
    const onArrival = { ...state };
    const uncertainOnArrival = uncertain;
    for (const step of waypoint.steps) {
      if (step.kind === 'refuel') {
        continue;
      }
      if (step.kind === 'unload-all') {
        state.weight = 0;
        state.volume = 0;
        uncertain = false;
        continue;
      }
      if (index === 0 && step.kind === 'unload' && step.minimum === 0) {
        continue;
      }
      if (step.capacity || step.minimum === 0) {
        uncertain = true;
        continue;
      }
      const wv = matWeightVolume(step.ticker, step.amount);
      const sign = step.kind === 'load' ? 1 : -1;
      state.weight += sign * wv.weight;
      state.volume += sign * wv.volume;
    }
    loads.push({
      onArrival,
      onDeparture: { ...state },
      uncertain: uncertain || undefined,
      uncertainChange: uncertainOnArrival || undefined,
    });
  }
  return loads;
}

function nativeRouteCapacity(ship: PrunApi.Ship | undefined) {
  const cargo = ship === undefined ? undefined : storagesStore.getById(ship.idShipStore);
  return { weight: cargo?.weightCapacity ?? 0, volume: cargo?.volumeCapacity ?? 0 };
}

function formatLoadChange(load: NativeRouteLoad) {
  const dw = load.onDeparture.weight - load.onArrival.weight;
  const dv = load.onDeparture.volume - load.onArrival.volume;
  const sign = (n: number) => (n > 0 ? `+${fixed0(n)}` : fixed0(n));
  const arrow = dw > 0 || dv > 0 ? '↑' : dw < 0 || dv < 0 ? '↓' : '·';
  return `${arrow} ${sign(dw)}t／${sign(dv)}m³`;
}

function nativeRouteStepMaterials(
  record: NativeRouteRecord,
  index: number,
  kind: 'load' | 'unload',
) {
  const bills: Record<string, number> = {};
  const variableAmounts: string[] = [];
  for (const step of record.waypoints[index]?.steps ?? []) {
    if (step.kind === 'unload-all' && kind === 'unload') {
      variableAmounts.push('全部物料');
    }
    if (step.kind !== kind) {
      continue;
    }
    if (step.capacity || step.minimum === 0) {
      const quantity = step.capacity ? (kind === 'load' ? '满' : '全部') : `≤${step.amount}`;
      variableAmounts.push(`${step.ticker}×${quantity}`);
      continue;
    }
    bills[step.ticker] = (bills[step.ticker] ?? 0) + step.amount;
  }
  return [...(formatMaterials(bills) ? [formatMaterials(bills)] : []), ...variableAmounts].join(
    '、',
  );
}

function nativeRouteRefuelText(record: NativeRouteRecord, index: number) {
  return (record.waypoints[index]?.steps ?? [])
    .filter(step => step.kind === 'refuel')
    .map(step => step.tank)
    .join('、');
}

function isNativeRouteEnd(entry: { record: NativeRouteRecord; repeats: boolean }, index: number) {
  return index === 0 || nativeRouteNextLeg(entry, index) === undefined;
}

// 第 index 行描述的是「从这一站飞到下一站」：档位存在下一站上（航点档位 = 飞到该航点的设置）。
function nativeRouteNextLeg(entry: { record: NativeRouteRecord; repeats: boolean }, index: number) {
  const points = entry.record.waypoints;
  return points[index + 1] ?? (hasNativeReturnLeg(entry) ? points[0] : undefined);
}

function hasNativeReturnLeg(entry: { record: NativeRouteRecord; repeats: boolean }) {
  const points = entry.record.waypoints;
  return (
    entry.repeats &&
    points.length > 1 &&
    !sameNaturalId(points[0]?.location, points.at(-1)?.location)
  );
}
function stopMarker(state: RouteStopState) {
  switch (state) {
    case 'done':
      return '✓';
    case 'arrived':
      return '●';
    case 'transit':
      return '✈';
    default:
      return '○';
  }
}

function markClassKey(state: RouteStopState): string {
  switch (state) {
    case 'done':
      return 'markDone';
    case 'arrived':
      return 'markArrived';
    case 'transit':
      return 'markTransit';
    default:
      return 'markPending';
  }
}

const loopPreview = computed<ShipChainPlan | undefined>(() => {
  const ship = loopShip.value;
  const plan = loopPlan.value?.plan;
  return chainLoopMode.value && !loopComputing.value && ship && plan ? { ship, plan } : undefined;
});

function isLoopPreview(plan: ChainPlan) {
  return loopPreview.value?.plan === plan;
}

const planTables = computed<ShipChainPlan[]>(() => {
  const preview = loopPreview.value;
  return chainLoopMode.value ? (preview === undefined ? [] : [preview]) : shipPlans.value;
});

const planFlightTimesLoading = computed(() =>
  chainLoopMode.value ? loopComputing.value : flightTimesLoading.value,
);
const planFlightEstimates = computed(() => {
  const estimates = new Map<string, ChainFlightEstimate>();
  for (const { ship, plan } of planTables.value) {
    const shipId = ship.ship.id;
    const estimate = isLoopPreview(plan)
      ? loopPlan.value?.estimate
      : flightEstimates.value.get(shipId);
    if (
      estimate?.legs.length === plan.stops.length + 1 &&
      sameNaturalId(estimate.legs[0]?.from, plan.originNaturalId) &&
      sameNaturalId(estimate.legs.at(-1)?.to, plan.originNaturalId) &&
      plan.stops.every((stop, i) => sameNaturalId(estimate.legs[i]?.to, stop.naturalId))
    ) {
      estimates.set(shipId, estimate);
    }
  }
  return estimates;
});

const chainTab = useTileState<'plan' | 'running'>('chainTab', 'plan');
const content = useTemplateRef<HTMLDivElement>('content');
const focusedRoute = ref<string>();
// 生成完成后若航线列表尚未刷新出目标，暂存待聚焦标识并在列表更新时补展开。
const pendingFocusRoute = ref<{ routeId?: string; naturalId: string }>();
// 运行中卡片默认全部折叠；仅用户主动展开或刚生成跳转的目标航线展开。
const expandedRoutes = ref(new Set<string>());
const chainTabs = computed<FleetTabItem<'plan' | 'running'>[]>(() => [
  { id: 'plan', label: '规划中', badge: planTables.value.length },
  { id: 'running', label: '运行中', badge: runningTabItems.value.length },
]);

function isRouteExpanded(key: string) {
  return expandedRoutes.value.has(key);
}

function toggleRouteExpanded(key: string) {
  pendingFocusRoute.value = undefined;
  const next = new Set(expandedRoutes.value);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  expandedRoutes.value = next;
}

function toggleAllRunningExpanded() {
  pendingFocusRoute.value = undefined;
  const keys = runningTabItems.value.flatMap(item => {
    if (item.kind !== 'pending') {
      return [nativeRouteCardKey(item.entry)];
    }
    return pendingGeneration.value !== undefined ? [pendingGeneration.value.key] : [];
  });
  const anyCollapsed = keys.some(k => !expandedRoutes.value.has(k));
  expandedRoutes.value = anyCollapsed ? new Set(keys) : new Set();
}

const subTabIdPrefix = useId();
let explicitGroupJump = false;

watch(
  () => requestedGroup,
  group => {
    if (!group) {
      return;
    }
    explicitGroupJump = true;
    const key = group.toLowerCase();
    chainGroup.value = allGroups.value.find(g => g.toLowerCase() === key) ?? group;
    selectChainTab('plan');
    emit('consumeRequestedGroup');
  },
  { immediate: true },
);

// 「运行中」页里原生 RT 也占一张卡：点页签时用游戏里的航线列表校准本地记录。
// 面板打开时就停在这页也自动校准一次——服务端通信玩家点击规则里批准的例外。
function selectChainTab(tab: 'plan' | 'running') {
  chainTab.value = tab;
  if (tab === 'running') {
    void refreshGameRoutes();
  }
}

async function scrollToFocusedRoute() {
  await nextTick();
  content.value?.querySelector('[data-focused-route]')?.scrollIntoView({ block: 'nearest' });
}

function tryApplyPendingFocus() {
  const pending = pendingFocusRoute.value;
  if (pending === undefined) {
    return false;
  }
  const target = nativeRoutes.value.find(
    x =>
      (pending.routeId !== undefined && x.record.routeId === pending.routeId) ||
      sameNaturalId(x.record.naturalId, pending.naturalId),
  );
  if (target === undefined) {
    return false;
  }
  pendingFocusRoute.value = undefined;
  focusedRoute.value = target.record.naturalId || target.record.routeId;
  expandedRoutes.value = new Set([nativeRouteCardKey(target)]);
  void scrollToFocusedRoute();
  return true;
}

async function focusPendingRoute() {
  const pending = pendingGeneration.value;
  if (pending === undefined) {
    return;
  }
  pendingFocusRoute.value = undefined;
  focusedRoute.value = pending.key;
  expandedRoutes.value = new Set([pending.key]);
  selectChainTab('running');
  await scrollToFocusedRoute();
}

async function focusNativeRoute(naturalId: string, routeId?: string) {
  focusedRoute.value = naturalId;
  pendingFocusRoute.value = { routeId, naturalId };
  selectChainTab('running');
  await nextTick();
  tryApplyPendingFocus();
}

watch(nativeRoutes, () => {
  tryApplyPendingFocus();
});

watch(
  () => routeGeneration.completed.value,
  () => {
    const done = routeGeneration.takeUnhandledCompleted();
    if (done === undefined) {
      return;
    }
    void focusNativeRoute(done.naturalId, done.routeId);
  },
);
// 记录变化（向导新增、删除按钮）后跟游戏列表校准；校准失败就退回本地记录显示。
watch(
  () => Object.keys(nativeRouteRecords.value).sort().join(','),
  () => void refreshGameRoutes(),
);
// 打开面板/切回环线视图时自动校准一次：游戏里新建的航线不必先点页签。
onMounted(() => {
  if (!explicitGroupJump) {
    const done = routeGeneration.takeUnhandledCompleted();
    if (done !== undefined) {
      void focusNativeRoute(done.naturalId, done.routeId);
    } else if (pendingGeneration.value !== undefined) {
      focusedRoute.value = pendingGeneration.value.key;
      expandedRoutes.value = new Set([pendingGeneration.value.key]);
    }
  }
  explicitGroupJump = false;
  if (chainTab.value === 'running') {
    void refreshGameRoutes();
  }
});

// ── 展示格式化 ───────────────────────────────────────────────
// 采购金额：按对应市场实时盘口卖单（cxobStore）逐档估算有货部分，缺口记入 marketLimits。
// 全部无盘口数据或无有效卖单时 cost 为 undefined（显示 --）。
function billCost(record: Record<string, number>, exchangeCode: string): MarketBillCost {
  return estimateMarketBillCost(record, exchangeCode, (ticker, code) =>
    cxobStore.getByTicker(`${ticker}.${code}`),
  );
}

const ORDER_BOOK_TIMEOUT_MS = 5000;
const ORDER_BOOK_CONCURRENCY = 6;
const ORDER_BOOK_RETRY_COOLDOWN_MS = 30_000;
const inFlightOrderBookKeys = new Set<string>();
const activeOrderBookKeys = shallowRef(new Set<string>());
const failedOrderBookKeys = shallowRef(new Map<string, number>());
let orderBookQueue: string[] = [];
let activeOrderBookWorkers = 0;
let orderBookDisposed = false;

const planOrderBookKeys = computed(() => {
  const map = new Map<string, string[]>();
  for (const sp of planTables.value) {
    const keys = purchaseBillOrderBookKeys(sp.plan.purchaseBill, sp.ship.exchangeCode);
    if (keys.length > 0) {
      map.set(sp.ship.ship.id, keys);
    }
  }
  return map;
});

const requiredOrderBookKeys = computed(() => {
  const keys = new Set<string>();
  for (const list of planOrderBookKeys.value.values()) {
    for (const key of list) {
      keys.add(key);
    }
  }
  return [...keys].sort();
});

const requiredOrderBookKeySet = computed(() => new Set(requiredOrderBookKeys.value));

function syncActiveOrderBookKeys() {
  activeOrderBookKeys.value = new Set([...orderBookQueue, ...inFlightOrderBookKeys]);
}

function setOrderBookFailed(key: string, failedAt?: number) {
  const next = new Map(failedOrderBookKeys.value);
  if (failedAt === undefined) {
    next.delete(key);
  } else {
    next.set(key, failedAt);
  }
  failedOrderBookKeys.value = next;
}

function pumpOrderBookQueue() {
  while (
    !orderBookDisposed &&
    activeOrderBookWorkers < ORDER_BOOK_CONCURRENCY &&
    orderBookQueue.length > 0
  ) {
    activeOrderBookWorkers++;
    void (async () => {
      try {
        while (!orderBookDisposed) {
          const key = orderBookQueue.shift();
          if (key === undefined) {
            break;
          }
          if (
            chainTab.value !== 'plan' ||
            !requiredOrderBookKeySet.value.has(key) ||
            cxobStore.getByTicker(key) !== undefined ||
            inFlightOrderBookKeys.has(key)
          ) {
            syncActiveOrderBookKeys();
            continue;
          }
          inFlightOrderBookKeys.add(key);
          syncActiveOrderBookKeys();
          try {
            await socketGetBrokerData(key, ORDER_BOOK_TIMEOUT_MS);
            if (orderBookDisposed) {
              break;
            }
            if (cxobStore.getByTicker(key) !== undefined) {
              if (failedOrderBookKeys.value.has(key)) {
                setOrderBookFailed(key);
              }
            } else {
              setOrderBookFailed(key, Date.now());
            }
          } catch {
            if (!orderBookDisposed) {
              setOrderBookFailed(key, Date.now());
            }
          } finally {
            inFlightOrderBookKeys.delete(key);
            if (!orderBookDisposed) {
              syncActiveOrderBookKeys();
            }
          }
        }
      } finally {
        activeOrderBookWorkers--;
        if (!orderBookDisposed && orderBookQueue.length > 0) {
          pumpOrderBookQueue();
        }
      }
    })();
  }
}

function syncOrderBookRequests() {
  if (orderBookDisposed || chainTab.value !== 'plan') {
    orderBookQueue = [];
    syncActiveOrderBookKeys();
    return;
  }
  const now = Date.now();
  orderBookQueue = requiredOrderBookKeys.value.filter(key => {
    if (cxobStore.getByTicker(key) !== undefined || inFlightOrderBookKeys.has(key)) {
      return false;
    }
    const failedAt = failedOrderBookKeys.value.get(key);
    return failedAt === undefined || now - failedAt >= ORDER_BOOK_RETRY_COOLDOWN_MS;
  });
  syncActiveOrderBookKeys();
  if (orderBookQueue.length > 0) {
    pumpOrderBookQueue();
  }
}

watch([() => chainTab.value, () => requiredOrderBookKeys.value.join(',')], syncOrderBookRequests, {
  immediate: true,
});

onBeforeUnmount(() => {
  orderBookDisposed = true;
  orderBookQueue = [];
});

const planBillCosts = computed(() => {
  const map = new Map<string, MarketBillCost>();
  for (const sp of planTables.value) {
    if (Object.keys(sp.plan.purchaseBill).length > 0) {
      map.set(sp.ship.ship.id, billCost(sp.plan.purchaseBill, sp.ship.exchangeCode));
    }
  }
  return map;
});

const planBillStatus = computed(() => {
  const map = new Map<string, { pendingCount: number; failedCount: number }>();
  for (const [shipId, keys] of planOrderBookKeys.value.entries()) {
    let pendingCount = 0;
    let failedCount = 0;
    for (const key of keys) {
      if (cxobStore.getByTicker(key) !== undefined) {
        continue;
      }
      if (activeOrderBookKeys.value.has(key)) {
        pendingCount++;
      } else if (failedOrderBookKeys.value.has(key)) {
        failedCount++;
      }
    }
    map.set(shipId, { pendingCount, failedCount });
  }
  return map;
});

function formatMarketCost(cost: number | undefined, exchangeCode: string) {
  if (cost === undefined) {
    return '--';
  }
  const code = exchangeCode.trim().toUpperCase();
  const currency = exchangesStore.getByCode(code)?.currency.code;
  return currency ? `${fixed0(cost)} ${currency}` : '--';
}

function formatMaterials(record: Record<string, number>) {
  return Object.entries(record)
    .filter(([, amount]) => amount > 0)
    .map(([ticker, amount]) => `${ticker}×${amount}`)
    .join('、');
}

// 空间站行（序 0）「取货」：装船总量（cxBill）中不由 CX 采购的部分，
// 即从空间站仓库直接装船的物资（含组内产出取货与仓库已有库存），
// 与「采购」（从 CX 购买）分开展示。
function spaceStationTake(plan: ChainPlan): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [ticker, amount] of Object.entries(plan.cxBill)) {
    const take = amount - (plan.purchaseBill[ticker] ?? 0);
    if (take > 0) {
      result[ticker] = take;
    }
  }
  return result;
}

function formatUnloadChain(stop: ChainStopPlan) {
  return [...stop.unloadChain.entries()]
    .map(([ticker, x]) => `${ticker}×${x.amount}(${x.from})`)
    .join('、');
}

function formatUnloadAt(stop: ChainStopPlan) {
  const cx = formatMaterials(stop.unloadCx);
  const chain = formatUnloadChain(stop);
  if (cx && chain) {
    return `${cx}、${chain}`;
  }
  return cx || chain;
}

function formatLoad(stop: ChainStopPlan) {
  return [...stop.load.entries()]
    .map(([ticker, x]) => `${ticker}×${x.amount}(→${x.to})`)
    .join('、');
}

function formatLoadCell(
  load: { weight: number; volume: number },
  capacity: { weight: number; volume: number },
) {
  const wPct = capacity.weight > 0 ? Math.round((load.weight / capacity.weight) * 100) : 0;
  const vPct = capacity.volume > 0 ? Math.round((load.volume / capacity.volume) * 100) : 0;
  return `${fixed0(load.weight)}t ${wPct}%／${fixed0(load.volume)}m³ ${vPct}%`;
}

function formatLoadDelta(stop: ChainStopPlan) {
  const dw = stop.loadOnDeparture.weight - stop.loadOnArrival.weight;
  const dv = stop.loadOnDeparture.volume - stop.loadOnArrival.volume;
  const sign = (n: number) => (n > 0 ? `+${fixed0(n)}` : fixed0(n));
  const arrow = dw > 0 || dv > 0 ? '↑' : dw < 0 || dv < 0 ? '↓' : '·';
  return `${arrow} ${sign(dw)}t／${sign(dv)}m³`;
}

function formatPercent(value: number, capacity: number) {
  if (capacity <= 0) {
    return '0%';
  }
  return `${Math.round((value / capacity) * 100)}%`;
}

function formatFinalUnloadNotes(plan: {
  finalUnload?: Record<string, number>;
  finalUnloadNotes?: Record<string, string>;
}): string {
  const notes = plan.finalUnloadNotes;
  if (!notes) {
    return '';
  }
  return Object.entries(notes)
    .filter(([ticker]) => (plan.finalUnload?.[ticker] ?? 0) > 0)
    .map(([ticker, note]) => `${ticker}：${note}`)
    .join('；');
}

// ── 飞行时间显示 ─────────────────────────────────────────────
function flightLegFor(shipId: string, legIndex: number): ChainFlightLeg | undefined {
  return planFlightEstimates.value.get(shipId)?.legs[legIndex];
}

function flightFuelText(shipId: string, legIndex: number): string {
  if (planFlightTimesLoading.value) {
    return '计算中…';
  }
  const leg = flightLegFor(shipId, legIndex);
  if (leg?.ok !== true) {
    return '—';
  }
  const units = (used: number | undefined) =>
    used !== undefined && Number.isFinite(used) ? `${fixed02(used)} u` : '—';
  const amounts = `STL ${units(leg.stlUsed)} · FTL ${units(leg.ftlUsed)}`;
  const settings = leg.settings;
  if (settings === undefined) {
    return amounts;
  }
  const reactor =
    settings.reactorPercent === undefined ? '' : ` · 反应堆 ${settings.reactorPercent}%`;
  return `${amounts} · 档位 ${settings.fuelPercent}%${reactor}`;
}

// 到达时刻文本：HH:MM（本地时间，浏览器时区）；跨天时带 MM-DD。
function arrivalClockText(ms: number): string {
  const t = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const clock = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const now = new Date(gameNow());
  const sameDay =
    now.getFullYear() === t.getFullYear() &&
    now.getMonth() === t.getMonth() &&
    now.getDate() === t.getDate();
  return sameDay ? clock : `${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${clock}`;
}

function flightCellText(shipId: string, legIndex: number): string {
  const leg = flightLegFor(shipId, legIndex);
  if (!leg) {
    return '';
  }
  if (!leg.ok) {
    // 输入残缺（成因全文见 flightCellTitle）：显式标缺。
    // 写成「--（…）」而不是「0 小时」——否则会被读成「与出发同一时刻到达」。
    if (leg.missingInputs !== undefined && leg.missingInputs.length > 0) {
      return `--（${leg.error ?? '缺规划输入'}）`;
    }
    return leg.error ? `（${leg.error}）` : '';
  }
  // 时长按公式模型预测（不是原生前向记录），前缀 ≈ 标明是预估值。
  const approx = '≈';
  return ` · ${approx}${formatFlightDuration(leg.hours * 3600000)}（${arrivalClockText(leg.arriveAtMs)}到达）`;
}

function flightCellTitle(shipId: string, legIndex: number): string | undefined {
  const leg = flightLegFor(shipId, legIndex);
  const inputs = leg?.ok === false ? leg.missingInputs : undefined;
  return inputs && inputs.length > 0 ? inputs.join('；') : undefined;
}

function flightTotalText(shipId: string): string {
  const est = planFlightEstimates.value.get(shipId);
  if (!est) {
    return '';
  }
  if (!est.ok) {
    return '（部分航段无法计算）';
  }
  return `约 ${formatFlightDuration(est.totalHours * 3600000)}`;
}
</script>

<template>
  <div :class="$style.layout">
    <!-- 顶部融合栏右侧控件：子页签切换、分组选择、配置折展与主操作。 -->
    <Teleport v-if="toolbarTarget" :to="toolbarTarget">
      <div :class="$style.fusedControls">
        <FleetTabs
          :model-value="chainTab"
          :tabs="chainTabs"
          :dom-id-prefix="subTabIdPrefix"
          aria-label="产业链环线视图"
          @select="selectChainTab" />

        <template v-if="chainTab === 'plan'">
          <SelectInput
            v-model="groupSelect"
            :options="groupOptions"
            :width="190"
            :class="$style.groupSelect" />
          <button
            type="button"
            :class="[$style.chip, configOpen && $style.chipOn]"
            :aria-expanded="configOpen"
            @click="configOpen = !configOpen">
            {{ configOpen ? '▾ 配置' : '▸ 配置' }}
          </button>
          <div :class="$style.spacer" />
          <button
            v-if="chainLoopMode"
            type="button"
            :class="$style.btn"
            :disabled="
              pendingGeneration !== undefined ||
              assigningRouteId !== undefined ||
              nativeRouteDraft?.waypoints === undefined ||
              routeCheck !== undefined ||
              cargoUpdating
            "
            @click="previewCargoUpdate">
            预览更新配货
          </button>
          <span
            v-floating-tip="pendingGeneration ? '正在生成原生 RT，请在「运行中」查看' : undefined"
            :class="$style.tipWrap">
            <button
              type="button"
              :class="[$style.btn, $style.btnPrimary]"
              :disabled="
                pendingGeneration !== undefined ||
                nativeRouteCandidate === undefined ||
                routeCheck !== undefined ||
                cargoUpdating
              "
              @click="generateNativeRoute">
              生成原生 RT
            </button>
          </span>
        </template>

        <template v-else>
          <span :class="$style.runningTip">点击航线头部展开明细</span>
          <div :class="$style.spacer" />
          <button
            v-if="runningTabItems.length > 0"
            type="button"
            :class="$style.btn"
            @click="toggleAllRunningExpanded">
            全部展开 / 折叠
          </button>
        </template>
      </div>
    </Teleport>

    <div
      :id="`${subTabIdPrefix}-panel-${chainTab}`"
      ref="content"
      role="tabpanel"
      :aria-labelledby="`${subTabIdPrefix}-tab-${chainTab}`"
      :class="$style.content">
      <!-- 规划配置卡片（仅「规划中」且展开时显示；切到「运行中」自动收起，释放纵向空间） -->
      <div v-if="chainTab === 'plan' && configOpen" :class="$style.configCard">
        <div :class="$style.configRow">
          <span :class="$style.barLabel">参数</span>
          <button
            type="button"
            :class="[$style.chip, chainLoopMode && $style.chipOn]"
            :aria-pressed="chainLoopMode"
            @click="chainLoopMode = !chainLoopMode">
            <span v-if="chainLoopMode" :class="$style.chipDot" aria-hidden="true" />
            ↺ 循环模式
          </button>
          <button
            v-floating-tip="'每条物料装卸最少 0、最多计划量，库存不足也可部分装卸。'"
            type="button"
            :class="[$style.chip, allowPartialCargo && $style.chipOn]"
            :aria-pressed="allowPartialCargo"
            @click="allowPartialCargo = !allowPartialCargo">
            <span v-if="allowPartialCargo" :class="$style.chipDot" aria-hidden="true" />
            最小最大模式
          </button>
          <button
            v-if="!chainLoopMode"
            v-floating-tip="'允许从 CX 采购组内产出、但未被空间站库存或上游产量补足的缺口物料。'"
            type="button"
            :class="[$style.chip, buyGap && $style.chipOn]"
            :aria-pressed="buyGap"
            @click="buyGap = !buyGap">
            <span v-if="buyGap" :class="$style.chipDot" aria-hidden="true" />
            购买缺口
          </button>
          <div v-if="!chainLoopMode" :class="$style.supplyDaysControl">
            <span :class="$style.barLabel">补给天数</span>
            <Tooltip position="top" :tooltip="supplyDaysTooltip" no-icon>
              <NumberInput
                v-model="chainSupplyDays"
                optional
                :min="0"
                placeholder="自动"
                :class="$style.supplyDaysInput" />
            </Tooltip>
            <span v-if="cappedSupplyDaysText" :class="$style.supplyDaysActual">
              {{ cappedSupplyDaysText }}
            </span>
          </div>
          <div :class="$style.spacer" />
          <button type="button" :class="$style.btn" @click="emit('openBsn')">
            编辑分组 / 产物
          </button>
        </div>

        <div
          v-if="
            (chainGroup && groupBases.length > 0) ||
            (selectedBases.length > 0 && eligibleShips.length > 0)
          "
          :class="$style.pickerGrid">
          <!-- 分组内基地勾选 -->
          <div v-if="chainGroup && groupBases.length > 0" :class="$style.pickerGroup">
            <span :class="$style.pickerLabel">基地</span>
            <div :class="$style.pickerChips">
              <button
                v-for="base in groupBases"
                :key="base.naturalId"
                type="button"
                :class="[$style.chip, selectedBaseIds.includes(base.naturalId) && $style.chipOn]"
                :aria-pressed="selectedBaseIds.includes(base.naturalId)"
                @click="setBaseSelected(base.naturalId, !selectedBaseIds.includes(base.naturalId))">
                <span
                  v-if="selectedBaseIds.includes(base.naturalId)"
                  :class="$style.chipDot"
                  aria-hidden="true" />
                {{ base.naturalId }}<BaseAlias :site-id="base.siteId" />
              </button>
              <button type="button" :class="$style.microLink" @click="selectAllBases">全选</button>
              <button type="button" :class="$style.microLink" @click="clearAllBases">清空</button>
            </div>
          </div>

          <!-- 分配船只（单选） -->
          <div
            v-if="selectedBases.length > 0 && eligibleShips.length > 0"
            :class="$style.pickerGroup">
            <span :class="$style.pickerLabel">船只</span>
            <div :class="$style.pickerChips" role="group" aria-label="选择船只">
              <button
                v-for="ship in eligibleShips"
                :key="ship.ship.id"
                type="button"
                :class="[$style.chip, selectedShip?.ship.id === ship.ship.id && $style.chipOn]"
                :aria-pressed="selectedShip?.ship.id === ship.ship.id"
                @click="selectShip(ship.ship.id)">
                <span
                  v-if="selectedShip?.ship.id === ship.ship.id"
                  :class="$style.chipDot"
                  aria-hidden="true" />
                {{ shipLabel(ship) }}
                <span :class="$style.chipSub">{{ ship.exchangeCode }}</span>
              </button>
              <button
                v-if="selectedShip"
                type="button"
                :class="$style.microLink"
                @click="clearSelectedShip">
                清空
              </button>
            </div>
          </div>
        </div>

        <!-- 航点顺序与拖拽 -->
        <div v-if="waypointBases.length > 1" :class="$style.waypointOrder">
          <span :class="$style.pickerLabel">航点</span>
          <div :class="$style.waypointSortToggle" role="group" aria-label="航点排序方式">
            <button
              v-floating-tip="'按产业链上下游拓扑排序（上游先于下游）'"
              type="button"
              :class="[
                $style.chip,
                manualWaypointIds === undefined && waypointSortMode === 'chain' && $style.chipOn,
              ]"
              :aria-pressed="manualWaypointIds === undefined && waypointSortMode === 'chain'"
              @click="setWaypointSortMode('chain')">
              按产业链
            </button>
            <button
              v-floating-tip="
                '按环线闭环最短路程排序（跨星系优先少跳数/短距离，同星系按当前轨道距离排）'
              "
              type="button"
              :class="[
                $style.chip,
                manualWaypointIds === undefined && waypointSortMode === 'distance' && $style.chipOn,
              ]"
              :aria-pressed="manualWaypointIds === undefined && waypointSortMode === 'distance'"
              @click="setWaypointSortMode('distance')">
              按距离
            </button>
            <button
              v-floating-tip="
                '按当前飞船闭环最短飞行时间排序（逐段递推动态轨道位置并自动对比是否启用网关）'
              "
              type="button"
              :class="[
                $style.chip,
                manualWaypointIds === undefined &&
                  waypointSortMode === 'flight-time' &&
                  $style.chipOn,
              ]"
              :aria-pressed="manualWaypointIds === undefined && waypointSortMode === 'flight-time'"
              @click="setWaypointSortMode('flight-time')">
              按飞行时间
            </button>
          </div>
          <ol v-draggable="waypointDragBinding" :class="$style.waypointList">
            <li
              v-for="(base, idx) in waypointBases"
              :key="base.naturalId"
              :class="$style.waypointPill">
              <span v-floating-tip="'拖动调整航点顺序'" :class="[grip.class, $style.waypointGrip]">
                <GripChar aria-hidden="true" />
              </span>
              <span :class="$style.waypointIdx">{{ idx + 1 }}</span>
              <span>{{ base.naturalId }}<BaseAlias :site-id="base.siteId" /></span>
            </li>
          </ol>
          <button
            v-if="manualWaypointIds"
            type="button"
            :class="$style.btn"
            @click="manualWaypointIds = undefined">
            恢复自动排序
          </button>
        </div>
      </div>

      <!-- 各类状态 / 校验横幅 -->
      <div v-if="routeNotice" :class="$style.bannerWarn">{{ routeNotice }}</div>
      <div
        v-if="chainTab === 'plan' && routeCheckIssues.length > 0"
        :class="$style.bannerWarn"
        role="alert">
        <div v-for="issue in routeCheckIssues" :key="issue">{{ issue }}</div>
      </div>

      <div
        v-if="chainTab === 'plan' && chainLoopMode"
        :class="loopActive ? $style.bannerOk : $style.bannerWarn">
        <template v-if="loopShip === undefined">请先选择一艘船。</template>
        <template v-else-if="loopComputing">循环周期估算中…</template>
        <template v-else-if="loopPlan && !loopPlan.ok">
          循环模式不可用：{{ loopPlan.reasons.join('；') }}
          <div v-if="loopPlan.previousTiming">
            按 {{ loopPlan.previousTiming.supplyDays }} 天配货时，预计飞行
            {{ formatFlightDuration(loopPlan.previousTiming.flightHours * 3600000) }}，因此需按
            {{ loopPlan.supplyDays }} 天配货。
          </div>
          <div v-if="loopPreview && loopPlan.supplyDays !== undefined">
            下方预览按 {{ loopPlan.supplyDays }} 天配货
          </div>
        </template>
        <template v-else-if="loopActive">
          <div :class="$style.bannerRow">
            <span>
              <span :class="$style.badgeOk">● 循环就绪</span>
              每轮按 <strong>{{ loopPlan?.supplyDays }} 天</strong>配货 · 预计飞行
              <strong>{{ loopCycleText }}</strong>
              <template v-if="loopSupplyText">
                · 满载可用 <strong>{{ loopSupplyText }}</strong>
              </template>
            </span>
          </div>
          <template v-if="loopStartup">
            <div :class="$style.bannerSub">
              <span>首轮备货缺口：{{ formatMaterials(loopStartup.shortfall) || '已备齐' }}</span>
              <span v-if="formatMaterials(loopStartup.returned)">
                · 周转货：{{ formatMaterials(loopStartup.returned) }}（归航补回）
              </span>
            </div>
            <div v-if="formatMaterials(loopStartup.marketLimits)" :class="$style.opsWarn">
              当前盘口不足：{{ formatMaterials(loopStartup.marketLimits) }}
            </div>
          </template>
        </template>
        <template v-else>
          循环周期未估算：{{ loopError ?? '请在计划里选择 1 艘船并勾选至少 1 个基地。' }}
        </template>
      </div>

      <div
        v-if="
          chainTab === 'plan' &&
          !(chainLoopMode && loopShip !== undefined) &&
          (flightTimeOrderStatus === 'computing' || flightTimeOrderStatus === 'error')
        "
        :class="$style.bannerWarn">
        <template v-if="flightTimeOrderStatus === 'computing'">
          正在估算最短飞行时间路径（自动对比启用/不启用网关耗时）…
        </template>
        <template v-else>
          按飞行时间排序不可用（已暂按产业链排序）：{{ flightTimeOrderError }}
        </template>
      </div>

      <div
        v-if="chainTab === 'plan' && allocBanner"
        :class="allocBanner.kind === 'ok' ? $style.bannerOk : $style.bannerWarn">
        {{ allocBanner.text }}
      </div>
      <div v-if="chainTab === 'plan' && filteredStopNotices.length > 0" :class="$style.bannerWarn">
        <div v-for="stop in filteredStopNotices" :key="stop.naturalId">
          已过滤基地 {{ stop.naturalId }}<BaseAlias :natural-id="stop.naturalId" />：{{
            stop.reason
          }}
        </div>
      </div>
      <div
        v-if="chainTab === 'plan' && timeAlloc?.notes && timeAlloc.notes.length > 0"
        :class="$style.allocNotes">
        <div v-for="note in timeAlloc.notes" :key="note" :class="$style.allocNote">
          {{ note }}
        </div>
      </div>

      <!-- 规划中船只卡片 -->
      <div
        v-for="sp in chainTab === 'plan' ? planTables : []"
        :key="sp.ship.ship.id"
        :class="$style.shipPlan">
        <div :class="$style.shipHeader">
          <div :class="$style.shipTitleRow">
            <span :class="$style.shipName">{{ shipLabel(sp.ship) }}</span>
            <span :class="$style.badgeInfo">{{ sp.ship.exchangeCode }}</span>
            <div v-if="sp.plan.stops.length > 0" :class="$style.route">
              <span :class="$style.routeOrigin">{{ sp.plan.originNaturalId }}</span>
              <template v-for="stop in sp.plan.stops" :key="stop.naturalId">
                <span :class="$style.routeArrow">→</span>
                <span :class="$style.routeNode">
                  {{ stop.naturalId || stop.planetName
                  }}<BaseAlias v-if="stop.naturalId" :natural-id="stop.naturalId" />
                </span>
              </template>
              <span
                v-if="isLoopPreview(sp.plan)"
                v-floating-tip="`归航至 ${sp.plan.originNaturalId}`"
                :class="$style.routeArrow"
                >↺</span
              >
              <template v-else>
                <span :class="$style.routeArrow">→</span>
                <span :class="$style.routeOrigin">{{ sp.plan.originNaturalId }}</span>
              </template>
            </div>
          </div>
        </div>

        <!-- 4 格 KPI 指标条 -->
        <div :class="$style.kpiGrid">
          <div :class="$style.kpiCell">
            <div :class="$style.kpiLabel">飞行时长</div>
            <div :class="$style.kpiVal">
              <template v-if="planFlightTimesLoading">计算中…</template>
              <template v-else>{{
                flightTotalText(sp.ship.ship.id) ||
                (isLoopPreview(sp.plan) && sp.plan.overCapacity ? '未估时（超舱容）' : '--')
              }}</template>
            </div>
          </div>
          <div :class="$style.kpiCell">
            <div :class="$style.kpiLabel">装船货量</div>
            <div :class="$style.kpiVal">
              {{ fixed0(billTotals(sp.plan.cxBill).weight) }}t /
              {{ fixed0(billTotals(sp.plan.cxBill).volume) }}m³
            </div>
          </div>
          <div :class="$style.kpiCell">
            <div :class="$style.kpiLabel">
              {{ isLoopPreview(sp.plan) ? '每轮采购估算' : '采购花费' }}
            </div>
            <template v-if="Object.keys(sp.plan.purchaseBill).length > 0">
              <div :class="$style.kpiVal">
                <template
                  v-if="
                    planBillCosts.get(sp.ship.ship.id)?.cost === undefined &&
                    (planBillStatus.get(sp.ship.ship.id)?.pendingCount ?? 0) > 0
                  ">
                  加载中…
                </template>
                <template v-else>{{
                  formatMarketCost(planBillCosts.get(sp.ship.ship.id)?.cost, sp.ship.exchangeCode)
                }}</template>
              </div>
              <div
                v-if="
                  planBillCosts.get(sp.ship.ship.id)?.cost !== undefined &&
                  (planBillStatus.get(sp.ship.ship.id)?.pendingCount ?? 0) > 0
                "
                :class="$style.kpiSub">
                补全盘口中（剩 {{ planBillStatus.get(sp.ship.ship.id)?.pendingCount }} 项）
              </div>
              <div
                v-else-if="(planBillStatus.get(sp.ship.ship.id)?.failedCount ?? 0) > 0"
                :class="$style.opsWarn">
                {{
                  planBillCosts.get(sp.ship.ship.id)?.cost === undefined
                    ? `盘口获取失败（${planBillStatus.get(sp.ship.ship.id)?.failedCount} 项）`
                    : `部分盘口未加载（${planBillStatus.get(sp.ship.ship.id)?.failedCount} 项）`
                }}
              </div>
              <div
                v-if="formatMaterials(planBillCosts.get(sp.ship.ship.id)?.marketLimits ?? {})"
                :class="$style.opsWarn">
                当前盘口不足：{{
                  formatMaterials(planBillCosts.get(sp.ship.ship.id)?.marketLimits ?? {})
                }}
              </div>
            </template>
            <div v-else :class="$style.kpiVal">无外购</div>
          </div>
          <div :class="$style.kpiCell">
            <div :class="$style.kpiLabel">舱容峰值</div>
            <div :class="[$style.kpiVal, sp.plan.overCapacity && $style.kpiDanger]">
              {{ formatPercent(sp.plan.peakLoad.weight, sp.plan.capacity.weight) }}重 ·
              {{ formatPercent(sp.plan.peakLoad.volume, sp.plan.capacity.volume) }}容
              <span :class="$style.kpiSub">
                （余 {{ fixed0(sp.plan.freeCapacity.weight) }}t /
                {{ fixed0(sp.plan.freeCapacity.volume) }}m³）
              </span>
            </div>
          </div>
        </div>

        <div
          v-if="routeCheck?.shipId === sp.ship.ship.id"
          :class="$style.checkStatus"
          role="status">
          正在检查航线…
        </div>
        <div v-if="cargoUpdateChoice" :class="$style.cargoUpdateBox">
          <div :class="$style.shipHeader">
            <span>更新 {{ cargoUpdateChoice.record.naturalId }} 的配货</span>
            <SelectInput
              v-if="cargoUpdateOptions.length > 1"
              v-model="cargoUpdateRouteId"
              :options="cargoUpdateOptions"
              :width="220"
              :class="$style.groupSelect" />
            <div :class="$style.shipActions">
              <button type="button" :class="$style.btn" @click="cargoUpdatePreview = undefined">
                取消
              </button>
              <button
                type="button"
                :class="[$style.btn, $style.btnPrimary]"
                @click="applyCargoUpdate">
                {{ cargoUpdateChoice.changes.length === 0 ? '同步配货快照' : '写入配货' }}
              </button>
            </div>
          </div>
          <div v-if="cargoUpdateChoice.changes.length === 0" :class="$style.hint">
            原生 RT 的装卸数量已和当前规划一致。
          </div>
          <table v-else :class="$style.table">
            <thead>
              <tr>
                <th>航点</th>
                <th>操作</th>
                <th>当前数量</th>
                <th>计划数量</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="change in cargoUpdateChoice.changes"
                :key="`${change.waypointId}|${change.stepId}`">
                <td>{{ change.location }}</td>
                <td>{{ change.type === 'LOAD' ? '装载' : '卸货' }} {{ change.ticker }}</td>
                <td>{{ change.minimum === 0 ? '≤' : '' }}{{ change.before }}</td>
                <td>{{ change.minimum === 0 ? '≤' : '' }}{{ change.amount }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <table :class="$style.table">
          <colgroup>
            <col :class="$style.colSeq" />
            <col :class="$style.colStation" />
            <col :class="$style.colOps" />
            <col :class="$style.colFlight" />
            <col :class="$style.colLoad" />
          </colgroup>
          <thead>
            <tr>
              <th :class="$style.narrowCol">序</th>
              <th :class="$style.narrowCol">星球/空间站</th>
              <th
                v-floating-tip="
                  allowPartialCargo && nativeRouteCandidate?.plan === sp.plan
                    ? '写入原生 RT 时，每项装卸最少为 0，最多为表中的计划量。'
                    : undefined
                ">
                操作
              </th>
              <th
                v-floating-tip="
                  isLoopPreview(sp.plan)
                    ? '油耗与档位采用循环规划结果'
                    : '按当前规划估算，创建原生 RT 时会核算写入档位'
                ">
                飞行 / 预计燃料消耗
              </th>
              <th :class="$style.narrowCol">载重</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td :class="$style.narrowCol">0</td>
              <td :class="$style.narrowCol">
                <span :class="$style.routeOrigin">{{ sp.plan.originNaturalId }}</span>
              </td>
              <td v-if="isLoopPreview(sp.plan)" :class="$style.matCell">
                <div v-if="formatMaterials(sp.plan.finalUnload)" :class="$style.opLine">
                  <span
                    v-floating-tip="plannedUnloadAll(sp.plan, 0) ? unloadAllTooltip : undefined"
                    :class="[$style.opTag, $style.opUnload]"
                    >{{ plannedUnloadAll(sp.plan, 0) ? '归航卸载全部' : '归航卸货' }}</span
                  >
                  <span>{{ formatMaterials(sp.plan.finalUnload) }}</span>
                </div>
                <div :class="$style.opLine">
                  <span :class="[$style.opTag, $style.opFuel]">补满</span>
                  <span>STL、FTL</span>
                </div>
                <div :class="$style.opLine">
                  <span :class="[$style.opTag, $style.opLoad]">每轮装船</span>
                  <span>{{ formatMaterials(sp.plan.cxBill) || '无' }}</span>
                </div>
              </td>
              <td v-else :class="$style.matCell">
                <div :class="$style.opLine">
                  <span :class="[$style.opTag, $style.opLoad]">采购</span>
                  <span>{{ formatMaterials(sp.plan.purchaseBill) || '无' }}</span>
                </div>
                <div :class="$style.opLine">
                  <span :class="[$style.opTag, $style.opUnload]">取货</span>
                  <span>{{ formatMaterials(spaceStationTake(sp.plan)) || '无' }}</span>
                </div>
              </td>
              <td
                v-if="isLoopPreview(sp.plan)"
                v-floating-tip="flightCellTitle(sp.ship.ship.id, sp.plan.stops.length)"
                :class="$style.matCell">
                ↺ 归航{{ flightCellText(sp.ship.ship.id, sp.plan.stops.length) }}
                <div :class="$style.loadSub">
                  {{ flightFuelText(sp.ship.ship.id, sp.plan.stops.length) }}
                </div>
              </td>
              <td v-else :class="$style.matCell">出发</td>
              <td :class="$style.narrowCol">
                {{ formatLoadCell(sp.plan.loadOnDeparture, sp.plan.capacity) }}
              </td>
            </tr>
            <tr v-for="(stop, i) in sp.plan.stops" :key="stop.naturalId">
              <td :class="$style.narrowCol">{{ i + 1 }}</td>
              <td :class="$style.narrowCol">
                {{ stop.naturalId || stop.planetName
                }}<BaseAlias v-if="stop.naturalId" :natural-id="stop.naturalId" />
              </td>
              <td :class="$style.matCell">
                <div :class="$style.opLine">
                  <span
                    v-floating-tip="plannedUnloadAll(sp.plan, i + 1) ? unloadAllTooltip : undefined"
                    :class="[$style.opTag, $style.opUnload]"
                    >{{ plannedUnloadAll(sp.plan, i + 1) ? '卸载全部' : '卸货' }}</span
                  >
                  <span>{{ formatUnloadAt(stop) || '无' }}</span>
                </div>
                <div :class="$style.opLine">
                  <span :class="[$style.opTag, $style.opLoad]">取货</span>
                  <span>{{ formatLoad(stop) || '无' }}</span>
                </div>
                <span v-if="stop.clipped" :class="$style.opsWarn">（限载缩减）</span>
              </td>
              <td v-floating-tip="flightCellTitle(sp.ship.ship.id, i)" :class="$style.matCell">
                → {{ stop.planetName }}{{ flightCellText(sp.ship.ship.id, i) }}
                <div :class="$style.loadSub">{{ flightFuelText(sp.ship.ship.id, i) }}</div>
              </td>
              <td :class="$style.narrowCol">
                <div>{{ formatLoadCell(stop.loadOnDeparture, sp.plan.capacity) }}</div>
                <div :class="$style.loadSub">{{ formatLoadDelta(stop) }}</div>
              </td>
            </tr>
            <tr v-if="!isLoopPreview(sp.plan)">
              <td :class="$style.narrowCol">{{ sp.plan.stops.length + 1 }}</td>
              <td :class="$style.narrowCol">
                <span :class="$style.routeOrigin">{{ sp.plan.originNaturalId }}</span>
              </td>
              <td :class="$style.matCell">
                <div :class="$style.opLine">
                  <span
                    v-floating-tip="
                      plannedUnloadAll(sp.plan, sp.plan.stops.length + 1)
                        ? unloadAllTooltip
                        : undefined
                    "
                    :class="[$style.opTag, $style.opUnload]"
                    >{{
                      plannedUnloadAll(sp.plan, sp.plan.stops.length + 1) ? '卸载全部' : '卸货'
                    }}</span
                  >
                  <span>{{ formatMaterials(sp.plan.finalUnload) || '无' }}</span>
                </div>
              </td>
              <td
                v-floating-tip="flightCellTitle(sp.ship.ship.id, sp.plan.stops.length)"
                :class="$style.matCell">
                → {{ sp.plan.originNaturalId
                }}{{ flightCellText(sp.ship.ship.id, sp.plan.stops.length) }}
                <div :class="$style.loadSub">
                  {{ flightFuelText(sp.ship.ship.id, sp.plan.stops.length) }}
                </div>
              </td>
              <td :class="$style.narrowCol">
                {{ formatLoadCell({ weight: 0, volume: 0 }, sp.plan.capacity) }}
              </td>
            </tr>
          </tbody>
        </table>

        <div
          v-if="
            formatFinalUnloadNotes(sp.plan) || sp.plan.overCapacity || sp.plan.warnings.length > 0
          "
          :class="$style.cardFooter">
          <div v-if="formatFinalUnloadNotes(sp.plan)" :class="$style.summaryRow">
            <span :class="$style.summaryLabel">运回空间站：</span>
            <span>{{ formatFinalUnloadNotes(sp.plan) }}</span>
          </div>
          <div v-if="sp.plan.overCapacity" :class="$style.warning">
            该船装载超过剩余舱容，请减少货物或换大船。
          </div>
          <div v-for="warning in sp.plan.warnings" :key="warning" :class="$style.warning">
            {{ warning }}
          </div>
        </div>
      </div>

      <!-- 原生 RT（运行中页签）：默认折叠，点击头部展开 -->
      <template v-if="chainTab === 'running'">
        <template v-for="item in runningTabItems" :key="item.key">
          <!-- 正在创建中的航线卡 -->
          <div
            v-if="item.kind === 'pending' && pendingGeneration && pendingRouteView"
            :class="[$style.shipPlan, $style.cardPending]"
            :data-focused-route="focusedRoute === pendingGeneration.key || undefined">
            <div
              :class="[$style.shipHeader, $style.shipHeaderCollapsible]"
              role="button"
              tabindex="0"
              :aria-expanded="isRouteExpanded(pendingGeneration.key)"
              @click="toggleRouteExpanded(pendingGeneration.key)"
              @keydown.enter.prevent="toggleRouteExpanded(pendingGeneration.key)"
              @keydown.space.prevent="toggleRouteExpanded(pendingGeneration.key)">
              <div :class="$style.headerMain">
                <div :class="$style.shipTitleRow">
                  <span :class="$style.collapseCaret" aria-hidden="true">{{
                    isRouteExpanded(pendingGeneration.key) ? '▾' : '▸'
                  }}</span>
                  <span :class="$style.shipName">{{ pendingGeneration.shipLabel }}</span>
                  <span :class="$style.routeTitle">{{ pendingGeneration.name }}</span>
                  <span
                    v-if="pendingGeneration.createdRoute || pendingGeneration.partialRoute"
                    :class="$style.routeNatId">
                    {{
                      pendingGeneration.createdRoute?.naturalId ??
                      pendingGeneration.partialRoute?.naturalId
                    }}
                  </span>
                  <span v-if="pendingGeneration.loop" :class="$style.badgeInfo">↺ 循环</span>
                  <span :class="pendingGeneration.error ? $style.badgeDanger : $style.badgeWarn">
                    {{ pendingGeneration.error ? '创建失败' : pendingGeneration.status }}
                  </span>
                </div>
                <div :class="$style.routeMetaRow">
                  <div :class="$style.route">
                    <template
                      v-for="(stop, index) in pendingRouteView.record.waypoints"
                      :key="index">
                      <span v-if="index > 0" :class="$style.routeArrow">→</span>
                      <span
                        :class="
                          isNativeRouteEnd(pendingRouteView, index)
                            ? $style.routeOrigin
                            : $style.routeNode
                        "
                        >{{ stop.location }}</span
                      >
                    </template>
                    <span v-if="hasNativeReturnLeg(pendingRouteView)" :class="$style.routeArrow"
                      >↺</span
                    >
                  </div>
                </div>
              </div>
              <div :class="$style.shipActions" @click.stop @keydown.stop>
                <button
                  v-if="pendingGeneration.busy && pendingGeneration.phase !== 'enable-loop'"
                  type="button"
                  :class="$style.btn"
                  @click="routeGeneration.stop()">
                  停止
                </button>
                <button
                  v-if="!pendingGeneration.busy && !pendingGeneration.routeCreationUnconfirmed"
                  type="button"
                  :class="[$style.btn, $style.btnPrimary]"
                  @click="routeGeneration.retry()">
                  {{ pendingGeneration.error ? '重试' : '继续' }}
                </button>
                <button
                  v-if="
                    pendingGeneration.createdRoute ||
                    pendingGeneration.partialRoute ||
                    pendingGeneration.error
                  "
                  type="button"
                  :class="$style.btn"
                  :disabled="pendingGeneration.busy"
                  @click="openPendingNativeRoute">
                  查看原生 RT
                </button>
                <button
                  v-if="!pendingGeneration.busy"
                  type="button"
                  :class="$style.btn"
                  @click="void routeGeneration.close()">
                  关闭
                </button>
              </div>
            </div>
            <template v-if="isRouteExpanded(pendingGeneration.key)">
              <div v-if="pendingGeneration.error" :class="$style.routeError" role="alert">
                {{ pendingGeneration.error }}
                <template v-if="pendingGeneration.routeCreationUnconfirmed">
                  请打开原生 RT 核对是否已创建航线，再决定是否重新生成。
                </template>
              </div>
              <ul
                v-if="pendingGeneration.warnings.length > 0"
                :class="$style.routeAlerts"
                role="status">
                <li v-for="warning in pendingGeneration.warnings" :key="warning">{{ warning }}</li>
              </ul>
              <table :class="$style.table">
                <colgroup>
                  <col :class="$style.colSeq" />
                  <col :class="$style.colStation" />
                  <col :class="$style.colOps" />
                  <col :class="$style.colFlight" />
                  <col :class="$style.colLoad" />
                </colgroup>
                <thead>
                  <tr>
                    <th :class="$style.narrowCol">序</th>
                    <th :class="$style.narrowCol">星球/空间站</th>
                    <th>操作</th>
                    <th>飞行</th>
                    <th :class="$style.narrowCol">载重</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(stop, index) in pendingRouteView.record.waypoints" :key="index">
                    <td :class="$style.narrowCol">
                      <span :class="[$style.marker, $style.markPending]">○</span>
                      {{ index }}
                    </td>
                    <td :class="$style.narrowCol">
                      <span
                        v-if="isNativeRouteEnd(pendingRouteView, index)"
                        :class="$style.routeOrigin"
                        >{{ stop.location }}</span
                      >
                      <template v-else
                        >{{ stop.location }}<BaseAlias :natural-id="stop.location"
                      /></template>
                    </td>
                    <td :class="$style.matCell">
                      <div
                        v-if="nativeRouteStepMaterials(pendingRouteView.record, index, 'unload')"
                        :class="$style.opLine">
                        <span :class="[$style.opTag, $style.opUnload]">卸船</span>
                        <span>{{
                          nativeRouteStepMaterials(pendingRouteView.record, index, 'unload')
                        }}</span>
                      </div>
                      <div
                        v-if="nativeRouteStepMaterials(pendingRouteView.record, index, 'load')"
                        :class="$style.opLine">
                        <span :class="[$style.opTag, $style.opLoad]">装载</span>
                        <span>{{
                          nativeRouteStepMaterials(pendingRouteView.record, index, 'load')
                        }}</span>
                      </div>
                      <div
                        v-if="nativeRouteRefuelText(pendingRouteView.record, index)"
                        :class="$style.opLine">
                        <span :class="[$style.opTag, $style.opFuel]">补满</span>
                        <span>{{ nativeRouteRefuelText(pendingRouteView.record, index) }}</span>
                      </div>
                      <span
                        v-if="
                          !nativeRouteStepMaterials(pendingRouteView.record, index, 'unload') &&
                          !nativeRouteStepMaterials(pendingRouteView.record, index, 'load') &&
                          !nativeRouteRefuelText(pendingRouteView.record, index)
                        "
                        >—</span
                      >
                    </td>
                    <td :class="$style.matCell">
                      <div v-if="nativeRouteNextLeg(pendingRouteView, index)">
                        {{ index + 1 < pendingRouteView.record.waypoints.length ? '→' : '↺' }}
                        {{ nativeRouteNextLeg(pendingRouteView, index)!.location }}
                      </div>
                      <div v-else>{{
                        sameNaturalId(stop.location, pendingRouteView.record.waypoints[0]?.location)
                          ? '归航'
                          : '终点'
                      }}</div>
                      <div
                        v-if="nativeRouteNextLeg(pendingRouteView, index)"
                        :class="$style.loadSub">
                        燃料
                        {{ nativeRouteNextLeg(pendingRouteView, index)!.fuelPercent }}%<template
                          v-if="
                            nativeRouteNextLeg(pendingRouteView, index)!.reactorPercent !==
                            undefined
                          ">
                          · 反应堆
                          {{
                            nativeRouteNextLeg(pendingRouteView, index)!.reactorPercent
                          }}%</template
                        >
                      </div>
                      <div
                        v-if="
                          nativeRouteNextLeg(pendingRouteView, index)?.flightHours !== undefined
                        "
                        :class="$style.loadSub">
                        预计
                        {{
                          formatFlightDuration(
                            nativeRouteNextLeg(pendingRouteView, index)!.flightHours! * 3600000,
                          )
                        }}
                      </div>
                    </td>
                    <td :class="$style.narrowCol">
                      <template v-if="pendingRouteView.loads[index]">
                        <div
                          v-if="pendingRouteView.loads[index]!.uncertain"
                          v-floating-tip="'货量随实际装卸变化，无法精确计算载重'"
                          >—</div
                        >
                        <template v-else>
                          <div>{{
                            formatLoadCell(
                              pendingRouteView.loads[index]!.onDeparture,
                              pendingRouteView.capacity,
                            )
                          }}</div>
                          <div
                            v-if="!pendingRouteView.loads[index]!.uncertainChange"
                            :class="$style.loadSub"
                            >{{ formatLoadChange(pendingRouteView.loads[index]!) }}</div
                          >
                        </template>
                      </template>
                      <span v-else>—</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </template>
          </div>

          <!-- 已创建的原生 RT 航线卡 -->
          <div
            v-else-if="item.kind === 'route'"
            :class="[$style.shipPlan, item.entry.running ? $style.cardRunning : $style.cardIdle]"
            :data-focused-route="
              sameNaturalId(item.entry.record.naturalId, focusedRoute) || undefined
            ">
            <div
              :class="[$style.shipHeader, $style.shipHeaderCollapsible]"
              role="button"
              tabindex="0"
              :aria-expanded="isRouteExpanded(nativeRouteCardKey(item.entry))"
              @click="toggleRouteExpanded(nativeRouteCardKey(item.entry))"
              @keydown.enter.prevent="toggleRouteExpanded(nativeRouteCardKey(item.entry))"
              @keydown.space.prevent="toggleRouteExpanded(nativeRouteCardKey(item.entry))">
              <div :class="$style.headerMain">
                <div :class="$style.shipTitleRow">
                  <span :class="$style.collapseCaret" aria-hidden="true">{{
                    isRouteExpanded(nativeRouteCardKey(item.entry)) ? '▾' : '▸'
                  }}</span>
                  <span :class="$style.shipName">
                    {{
                      item.entry.ship?.name ||
                      item.entry.ship?.registration ||
                      item.entry.record.shipLabel ||
                      '未知船只'
                    }}
                  </span>
                  <span :class="$style.routeTitle">
                    {{ item.entry.record.name || item.entry.record.naturalId }}
                  </span>
                  <span v-if="item.entry.record.name" :class="$style.routeNatId">
                    {{ item.entry.record.naturalId }}
                  </span>
                  <span :class="item.entry.running ? $style.badgeOk : $style.badgeMuted">
                    {{
                      item.entry.running
                        ? `● 运行中 ${routeProgressText(item.entry.record, item.entry.ship)}`
                        : `待分配 · ${routeProgressText(item.entry.record, item.entry.ship)}`
                    }}
                  </span>
                  <span v-if="item.entry.repeats" :class="$style.badgeInfo">↺ 循环</span>
                  <span v-if="item.entry.status === 'blocked'" :class="$style.badgeDanger"
                    >阻塞</span
                  >
                  <span v-else-if="item.entry.status === 'waiting'" :class="$style.badgeWarn"
                    >等待</span
                  >
                  <span
                    v-if="
                      !isRouteExpanded(nativeRouteCardKey(item.entry)) &&
                      item.entry.alerts.length > 0
                    "
                    v-floating-tip="item.entry.alerts.join('\n')"
                    :class="$style.badgeWarn">
                    ⚠ {{ item.entry.alerts.length }} 条提醒
                  </span>
                </div>

                <div :class="$style.routeMetaRow">
                  <div :class="$style.route">
                    <template v-for="(stop, index) in item.entry.record.waypoints" :key="index">
                      <span
                        v-if="index > 0"
                        :class="[
                          $style.routeArrow,
                          !isRouteExpanded(nativeRouteCardKey(item.entry))
                            ? $style[
                                markClassKey(
                                  routeStopStates(item.entry.record, item.entry.ship)[index] ??
                                    'pending',
                                )
                              ]
                            : undefined,
                        ]"
                        >→</span
                      >
                      <span
                        :class="[
                          isNativeRouteEnd(item.entry, index)
                            ? $style.routeOrigin
                            : $style.routeNode,
                          routeStopStates(item.entry.record, item.entry.ship)[index] === 'done'
                            ? $style.routeDone
                            : '',
                        ]"
                        >{{ stop.location }}</span
                      >
                    </template>
                    <span
                      v-if="hasNativeReturnLeg(item.entry)"
                      :class="[
                        $style.routeArrow,
                        !isRouteExpanded(nativeRouteCardKey(item.entry))
                          ? $style[
                              markClassKey(
                                routeReturnArrowState(
                                  routeStopStates(item.entry.record, item.entry.ship),
                                ),
                              )
                            ]
                          : undefined,
                      ]"
                      >↺</span
                    >
                  </div>
                  <div v-if="item.entry.isLoop" :class="$style.loopInfo">
                    · 周期 {{ item.entry.cycleText || '—' }} · 满载
                    {{ item.entry.supplyText || '—' }} · 支撑 {{ item.entry.sustainText }} 轮
                  </div>
                </div>
              </div>

              <div :class="$style.shipActions" @click.stop @keydown.stop>
                <button
                  v-if="!item.entry.running && item.entry.record.loop && !item.entry.repeats"
                  type="button"
                  :class="$style.btn"
                  :disabled="enablingLoopRouteId === item.entry.record.routeId"
                  @click="retryRouteLoop(item.entry)">
                  {{
                    enablingLoopRouteId === item.entry.record.routeId ? '开启中…' : '重试开启循环'
                  }}
                </button>
                <span
                  v-if="!item.entry.running && item.entry.ship"
                  v-floating-tip="
                    assignShipDisabledReason(item.entry) ??
                    `将 ${item.entry.ship.name || item.entry.ship.registration} 分配到此航线`
                  "
                  :class="$style.tipWrap">
                  <button
                    type="button"
                    :class="[$style.btn, $style.btnPrimary]"
                    :disabled="assignShipDisabledReason(item.entry) !== undefined"
                    @click="onAssignRouteShipClick($event, item.entry)">
                    {{ assigningRouteId === item.entry.record.routeId ? '分配中…' : '分配船只' }}
                  </button>
                </span>
                <button
                  v-if="item.entry.cxBurnCode"
                  type="button"
                  :class="$style.btn"
                  @click="showBuffer(`XIT BURN CX ${item.entry.cxBurnCode}`)">
                  CX 消耗
                </button>
                <span
                  v-if="item.entry.isLoop"
                  v-floating-tip="
                    item.entry.replenish
                      ? '按 1 轮出发地账单扣掉仓库库存生成 CX 采购包（含每轮 SF/FF）'
                      : '出发地已备齐（或不在交易所），无需补货'
                  "
                  :class="$style.tipWrap">
                  <button
                    type="button"
                    :class="$style.btn"
                    :disabled="!item.entry.replenish"
                    @click="openRouteReplenish(item.entry)">
                    补货（1 轮）
                  </button>
                </span>
                <span
                  v-else-if="!item.entry.running"
                  v-floating-tip="
                    item.entry.purchase
                      ? '按出发地装载清单扣掉仓库现有库存，生成 CX 采购包'
                      : '出发地已备齐（或不在交易所），无需采购'
                  "
                  :class="$style.tipWrap">
                  <button
                    type="button"
                    :class="$style.btn"
                    :disabled="!item.entry.purchase"
                    @click="openRoutePurchase(item.entry)">
                    购买补给
                  </button>
                </span>
                <button
                  type="button"
                  :class="$style.btn"
                  @click="openNativeRoute(item.entry.record)">
                  查看原生 RT
                </button>
                <button
                  type="button"
                  :class="[$style.btn, $style.btnDanger]"
                  @click="onDeleteNativeRouteClick($event, item.entry.record)">
                  删除
                </button>
              </div>
            </div>
            <template v-if="isRouteExpanded(nativeRouteCardKey(item.entry))">
              <ul v-if="item.entry.alerts.length > 0" :class="$style.routeAlerts" role="status">
                <li v-for="alert in item.entry.alerts" :key="alert">{{ alert }}</li>
              </ul>
              <table :class="$style.table">
                <colgroup>
                  <col :class="$style.colSeq" />
                  <col :class="$style.colStation" />
                  <col :class="$style.colOps" />
                  <col :class="$style.colFlight" />
                  <col :class="$style.colLoad" />
                </colgroup>
                <thead>
                  <tr>
                    <th :class="$style.narrowCol">序</th>
                    <th :class="$style.narrowCol">星球/空间站</th>
                    <th>操作</th>
                    <th>飞行</th>
                    <th :class="$style.narrowCol">载重</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(stop, index) in item.entry.record.waypoints" :key="index">
                    <td :class="$style.narrowCol">
                      <span
                        :class="[
                          $style.marker,
                          $style[
                            markClassKey(routeStopStates(item.entry.record, item.entry.ship)[index])
                          ],
                        ]"
                        >{{
                          stopMarker(routeStopStates(item.entry.record, item.entry.ship)[index])
                        }}</span
                      >
                      {{ index }}
                    </td>
                    <td :class="$style.narrowCol">
                      <span
                        v-if="isNativeRouteEnd(item.entry, index)"
                        :class="$style.routeOrigin"
                        >{{ stop.location }}</span
                      >
                      <template v-else
                        >{{ stop.location }}<BaseAlias :natural-id="stop.location"
                      /></template>
                    </td>
                    <td :class="$style.matCell">
                      <div
                        v-if="nativeRouteStepMaterials(item.entry.record, index, 'unload')"
                        :class="$style.opLine">
                        <span :class="[$style.opTag, $style.opUnload]">卸船</span>
                        <span>{{
                          nativeRouteStepMaterials(item.entry.record, index, 'unload')
                        }}</span>
                      </div>
                      <div
                        v-if="nativeRouteStepMaterials(item.entry.record, index, 'load')"
                        :class="$style.opLine">
                        <span :class="[$style.opTag, $style.opLoad]">装载</span>
                        <span>{{
                          nativeRouteStepMaterials(item.entry.record, index, 'load')
                        }}</span>
                      </div>
                      <div
                        v-if="nativeRouteRefuelText(item.entry.record, index)"
                        :class="$style.opLine">
                        <span :class="[$style.opTag, $style.opFuel]">补满</span>
                        <span>{{ nativeRouteRefuelText(item.entry.record, index) }}</span>
                      </div>
                      <span
                        v-if="
                          !nativeRouteStepMaterials(item.entry.record, index, 'unload') &&
                          !nativeRouteStepMaterials(item.entry.record, index, 'load') &&
                          !nativeRouteRefuelText(item.entry.record, index)
                        "
                        >—</span
                      >
                    </td>
                    <td :class="$style.matCell">
                      <div v-if="nativeRouteNextLeg(item.entry, index)">
                        {{ index + 1 < item.entry.record.waypoints.length ? '→' : '↺' }}
                        {{ nativeRouteNextLeg(item.entry, index)!.location }}
                      </div>
                      <div v-else>{{
                        sameNaturalId(stop.location, item.entry.record.waypoints[0]?.location)
                          ? '归航'
                          : '终点'
                      }}</div>
                      <!-- 航点的燃料/反应堆档位描述「飞到该航点」的那一段，所以这一行要取下一站的档位。 -->
                      <div v-if="nativeRouteNextLeg(item.entry, index)" :class="$style.loadSub">
                        燃料 {{ nativeRouteNextLeg(item.entry, index)!.fuelPercent }}%<template
                          v-if="
                            nativeRouteNextLeg(item.entry, index)!.reactorPercent !== undefined
                          ">
                          · 反应堆
                          {{ nativeRouteNextLeg(item.entry, index)!.reactorPercent }}%</template
                        >
                      </div>
                      <div
                        v-if="nativeRouteNextLeg(item.entry, index)?.flightHours !== undefined"
                        :class="$style.loadSub">
                        预计
                        {{
                          formatFlightDuration(
                            nativeRouteNextLeg(item.entry, index)!.flightHours! * 3600000,
                          )
                        }}
                      </div>
                    </td>
                    <td :class="$style.narrowCol">
                      <template v-if="item.entry.loads[index]">
                        <div
                          v-if="item.entry.loads[index]!.uncertain"
                          v-floating-tip="'货量随实际装卸变化，无法精确计算载重'"
                          >—</div
                        >
                        <template v-else>
                          <div>{{
                            formatLoadCell(
                              item.entry.loads[index]!.onDeparture,
                              item.entry.capacity,
                            )
                          }}</div>
                          <div
                            v-if="!item.entry.loads[index]!.uncertainChange"
                            :class="$style.loadSub"
                            >{{ formatLoadChange(item.entry.loads[index]!) }}</div
                          >
                        </template>
                      </template>
                      <span v-else>—</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </template>
          </div>
        </template>
      </template>

      <div v-if="chainTab === 'plan' && unusedShipCount > 0" :class="$style.bannerWarn">
        已忽略 {{ unusedShipCount }} 艘未参与分配的船。
      </div>
      <template v-if="chainTab === 'plan'">
        <div v-if="!chainGroup" :class="$style.hint">
          选择一个产业链分组（可在
          <button type="button" :class="$style.linkBtn" @click="emit('openBsn')">基地配置</button>
          页签为基地标注分组），分组内的基地将作为环线站点。
        </div>
        <div v-else-if="groupBases.length === 0" :class="$style.hint">
          该分组下没有基地。请在
          <button type="button" :class="$style.linkBtn" @click="emit('openBsn')">基地配置</button>
          页签的「分组」列为基地录入此分组名。
        </div>
        <div v-else-if="selectedBases.length === 0" :class="$style.hint">
          请勾选参与环线的基地。
        </div>
        <div v-else-if="eligibleShips.length === 0" :class="$style.hint">
          没有停靠 CX 且有仓库/货舱的可用船只。
        </div>
        <div v-else-if="selectedShips.length === 0" :class="$style.hint"> 请选择一艘船。 </div>
        <LoadingSpinner v-else-if="loading" />
        <div v-else-if="planTables.length === 0" :class="$style.hint">
          当前没有可用的环线规划。
        </div>
      </template>
      <div v-else-if="runningTabItems.length === 0" :class="$style.hint">
        当前没有已创建的原生 RT。
      </div>
    </div>
  </div>
</template>

<style module>
.layout {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  flex: 1 1 auto;
  min-height: 0;
}

.fusedControls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}

.runningTip {
  font-size: 11px;
  color: var(--rp-skin-muted, #8a9aa8);
}

.groupSelect {
  max-width: 100%;
  margin: 0;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: transparent;
  color: inherit;
  opacity: 0.76;
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background 0.14s ease,
    border-color 0.14s ease,
    opacity 0.14s ease;
}

.chip:hover {
  opacity: 1;
  background: rgba(148, 163, 184, 0.1);
}

.chipOn {
  opacity: 1;
  font-weight: 600;
  background: rgba(56, 189, 248, 0.14);
  border-color: rgba(56, 189, 248, 0.42);
  color: var(--rp-color-accent-primary, inherit);
}

.chipDot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  flex: 0 0 auto;
}

.chipSub {
  opacity: 0.72;
  font-size: 10px;
}

.configCard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 7px;
  background: rgba(128, 128, 128, 0.05);
}

.configRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.pickerGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid rgba(148, 163, 184, 0.14);
}

.pickerGroup {
  display: flex;
  align-items: flex-start;
  gap: 6px;
}

.pickerLabel {
  color: var(--rp-skin-muted, #8a9aa8);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  padding-top: 3px;
}

.pickerChips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  flex: 1 1 auto;
  min-width: 0;
}

.microLink {
  border: 0;
  background: transparent;
  color: var(--rp-skin-muted, #8a9aa8);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  padding: 1px 4px;
}

.microLink:hover {
  text-decoration: underline;
  color: inherit;
}

.linkBtn {
  border: 0;
  background: transparent;
  color: var(--rp-color-accent-primary, rgb(63, 162, 222));
  text-decoration: underline;
  cursor: pointer;
  padding: 0;
  font: inherit;
}

.barLabel {
  color: var(--rp-skin-muted, #8a9aa8);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.supplyDaysControl {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.supplyDaysInput :global(input) {
  width: 52px;
  box-sizing: border-box;
  padding: 2px 6px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 5px;
  background: rgba(128, 128, 128, 0.08);
  color: inherit;
  font: inherit;
  outline: none;
}

.supplyDaysInput :global(input:focus) {
  border-color: rgba(56, 189, 248, 0.85);
}

.supplyDaysActual {
  color: var(--rp-skin-warning, #e8a33d);
  font-size: 11px;
}

.spacer {
  flex: 1;
}

.hint {
  padding: 16px;
  color: var(--rp-skin-muted, #8a9aa8);
  text-align: center;
}

.bannerOk {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid rgba(52, 211, 153, 0.32);
  border-left: 3px solid var(--rp-color-green, #34d399);
  background: rgba(52, 211, 153, 0.1);
  font-size: 11.5px;
}

.bannerWarn {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid rgba(240, 173, 78, 0.34);
  border-left: 3px solid var(--rp-skin-warning, #f0ad4e);
  background: rgba(240, 173, 78, 0.1);
  color: var(--rp-skin-warning, #e8a33d);
  font-size: 11.5px;
}

.bannerRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.bannerSub {
  font-size: 11px;
  opacity: 0.88;
}

.allocNotes {
  padding: 0 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.allocNote {
  color: var(--rp-skin-muted, #8a9aa8);
  font-size: 11px;
}

.content {
  padding: 8px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(148, 163, 184, 0.32) transparent;
}

.route {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  font-size: 11px;
}

/* 航线节点默认蓝色；完成后由 .routeDone 覆盖为绿色。 */
.routeNode,
.routeOrigin {
  color: var(--rp-color-accent-primary, rgb(63, 162, 222));
}

.routeArrow {
  color: var(--rp-skin-muted, #8a9aa8);
}

/* 完成后（对应站 / 出发 / 归航）标绿；须声明在 .routeNode/.routeOrigin 之后以覆盖默认蓝。 */
.routeDone {
  color: var(--rp-color-green, rgb(171, 198, 128));
}

.table {
  border-collapse: collapse;
  width: 100%;
  /* 用 auto 布局：其余列固定 px 宽，多余宽度全部进入 auto 的「操作」列，
     所有船的表格同宽（同为容器 100%），列宽因此天然一致且能撑满容器。
     不要用 table-layout: fixed —— 实测 Chromium 下 fixed 布局不会把剩余
     宽度分给 auto 列。 */
  table-layout: auto;
}

.colSeq {
  width: 40px;
}

.colStation {
  width: 150px;
}

.colOps {
  width: auto;
}

.colFlight {
  width: 135px;
}

.colLoad {
  width: 175px;
}

.table thead tr {
  border-bottom: 1px solid rgba(148, 163, 184, 0.22);
  background: rgba(148, 163, 184, 0.08);
  box-sizing: border-box;
}

.waypointOrder {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid rgba(148, 163, 184, 0.14);
}

.waypointSortToggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.waypointList {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.waypointPill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 5px;
  border: 1px solid rgba(148, 163, 184, 0.22);
  background: rgba(148, 163, 184, 0.08);
  font-size: 11px;
}

.waypointIdx {
  color: var(--rp-skin-muted, #8a9aa8);
  font-variant-numeric: tabular-nums;
}

.waypointGrip {
  cursor: grab;
}

.table tbody tr {
  border-bottom: 1px solid rgba(148, 163, 184, 0.12);
  box-sizing: border-box;
}

.table tbody tr:last-child {
  border-bottom: 0;
}

.table tbody tr:hover td {
  background: rgba(148, 163, 184, 0.06);
}

.table td,
.table th {
  padding: 5px 8px;
  text-align: left;
  vertical-align: top;
}

.table th {
  font-size: 11px;
  font-weight: 600;
}

.narrowCol {
  white-space: normal;
  word-break: break-word;
  font-variant-numeric: tabular-nums;
}

.matCell {
  font-size: 11px;
}

.opLine {
  display: flex;
  align-items: baseline;
  gap: 4px;
  margin-bottom: 2px;
}

.opLine:last-child {
  margin-bottom: 0;
}

.opTag {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  white-space: nowrap;
  flex: 0 0 auto;
}

.opLoad {
  background: rgba(52, 211, 153, 0.15);
  color: var(--rp-color-green, #34d399);
}

.opUnload {
  background: rgba(56, 189, 248, 0.15);
  color: var(--rp-color-accent-primary, #38bdf8);
}

.opFuel {
  background: rgba(148, 163, 184, 0.16);
  color: var(--rp-skin-muted, #8a9aa8);
}

.opsWarn {
  color: var(--rp-skin-warning, #e8a33d);
  font-size: calc(10px + 1px * var(--rp-font-enlargement));
}

.loadSub {
  font-size: calc(10px + 1px * var(--rp-font-enlargement));
  color: var(--rp-skin-muted, #8a9aa8);
}

.kpiGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 1px;
  background: rgba(148, 163, 184, 0.18);
  border-bottom: 1px solid rgba(148, 163, 184, 0.18);
}

.kpiCell {
  padding: 6px 10px;
  background: rgba(128, 128, 128, 0.05);
}

.kpiLabel {
  font-size: 10.5px;
  color: var(--rp-skin-muted, #8a9aa8);
  margin-bottom: 1px;
}

.kpiVal {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.kpiSub {
  font-size: 10.5px;
  font-weight: 400;
  color: var(--rp-skin-muted, #8a9aa8);
}

.kpiDanger {
  color: var(--rp-skin-danger, #d9534f);
}

.cardFooter {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 10px;
  border-top: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(128, 128, 128, 0.04);
}

.checkStatus {
  padding: 5px 10px;
  font-size: 11px;
  color: var(--rp-skin-muted, #8a9aa8);
}

.cargoUpdateBox {
  margin: 6px 8px;
  border: 1px solid rgba(56, 189, 248, 0.35);
  border-radius: 6px;
}

.summaryRow {
  font-size: 11px;
}

.summaryLabel {
  color: var(--rp-skin-muted, #8a9aa8);
}

.warning {
  color: var(--rp-skin-warning, #c2410c);
  font-size: 11px;
}

.shipPlan {
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 7px;
  background: rgba(128, 128, 128, 0.04);
}

.shipPlan[data-focused-route] {
  border-color: rgba(56, 189, 248, 0.75);
}

.cardRunning {
  border-left: 3px solid var(--rp-color-green, #34d399);
}

.cardIdle {
  border-left: 3px solid rgba(148, 163, 184, 0.45);
}

.cardPending {
  border-left: 3px solid var(--rp-skin-warning, #f0ad4e);
}

.shipHeader {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 10px;
  background: rgba(148, 163, 184, 0.07);
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
}

.shipHeaderCollapsible {
  cursor: pointer;
  user-select: none;
  border-bottom: 0;
}

.shipHeaderCollapsible[aria-expanded='true'] {
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
}

.headerMain {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1 1 auto;
  min-width: 0;
}

.shipTitleRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.shipName {
  font-weight: 700;
  color: var(--rp-color-accent-primary, rgb(63, 162, 222));
}

.routeTitle {
  font-weight: 600;
}

.routeNatId {
  font-size: 11px;
  color: var(--rp-skin-muted, #8a9aa8);
  font-variant-numeric: tabular-nums;
}

.routeMetaRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.collapseCaret {
  display: inline-block;
  width: 1em;
  text-align: center;
  color: var(--rp-skin-muted, #8a9aa8);
}

.shipActions {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-left: auto;
}

.tipWrap {
  display: inline-flex;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 3px 9px;
  border-radius: 5px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(148, 163, 184, 0.1);
  color: inherit;
  font: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background 0.14s ease,
    border-color 0.14s ease,
    opacity 0.14s ease;
}

.btn:hover:not(:disabled) {
  background: rgba(148, 163, 184, 0.2);
  border-color: rgba(148, 163, 184, 0.45);
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btnPrimary {
  background: rgba(56, 189, 248, 0.18);
  border-color: rgba(56, 189, 248, 0.5);
  color: var(--rp-color-accent-primary, #38bdf8);
  font-weight: 600;
}

.btnPrimary:hover:not(:disabled) {
  background: rgba(56, 189, 248, 0.28);
  border-color: rgba(56, 189, 248, 0.72);
}

.btnDanger {
  background: transparent;
  border-color: transparent;
  color: var(--rp-skin-danger, #d9534f);
  opacity: 0.78;
}

.btnDanger:hover:not(:disabled) {
  opacity: 1;
  background: rgba(217, 83, 79, 0.14);
  border-color: rgba(217, 83, 79, 0.32);
}

.badgeInfo,
.badgeOk,
.badgeWarn,
.badgeDanger,
.badgeMuted {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 16px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.badgeInfo {
  background: rgba(56, 189, 248, 0.16);
  color: var(--rp-color-accent-primary, #38bdf8);
}

.badgeOk {
  background: rgba(52, 211, 153, 0.16);
  color: var(--rp-color-green, #34d399);
}

.badgeWarn {
  background: rgba(240, 173, 78, 0.16);
  color: var(--rp-skin-warning, #f0ad4e);
}

.badgeDanger {
  background: rgba(217, 83, 79, 0.18);
  color: var(--rp-skin-danger, #d9534f);
}

.badgeMuted {
  background: rgba(148, 163, 184, 0.14);
  color: var(--rp-skin-muted, #8a9aa8);
}

.routeError {
  padding: 6px 10px;
  color: var(--rp-skin-danger, #d9534f);
  background: rgba(217, 83, 79, 0.1);
  font-size: 11px;
  line-height: 1.5;
}

.loopInfo {
  color: var(--rp-skin-muted, #8a9aa8);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.routeAlerts {
  margin: 0;
  padding: 6px 10px 6px 26px;
  background: rgba(240, 173, 78, 0.1);
  border-bottom: 1px solid rgba(240, 173, 78, 0.22);
  color: var(--rp-skin-warning, #f0ad4e);
  font-size: 11px;
  line-height: 1.5;
}

.marker {
  width: 1.2em;
  flex: none;
  text-align: center;
}

/* 须声明在 .routeArrow 之后，供折叠态航线箭头复用阶段色覆盖默认灰。 */
.markDone {
  color: var(--rp-color-green, rgb(171, 198, 128));
}

.markArrived {
  color: var(--rp-skin-warning, #f0ad4e);
}

.markTransit {
  color: var(--rp-color-accent-primary, rgb(63, 162, 222));
}

.markPending {
  color: var(--rp-skin-muted, #8a9aa8);
}
</style>
