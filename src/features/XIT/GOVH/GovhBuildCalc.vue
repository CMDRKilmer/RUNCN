<script setup lang="ts">
// XIT GOVH「基建建造」页：按 oog 的 infra-calc 口径，算行星项目 + 基础设施建筑 +
// 仓库升级所需的全部物料（默认从「当前等级」起，可切换成「0 级起」规划新星球），
// 联动本地订单簿报价与 XIT CBUY 采购。
// 系数与公式固化在 govh-buildings.ts，运行时零外部请求。

import PrunButton from '@src/components/PrunButton.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import Active from '@src/components/forms/Active.vue';
import TextInput from '@src/components/forms/TextInput.vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { fixed0, fixed2, formatCurrency } from '@src/utils/format';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import { sleep } from '@src/utils/sleep';
import { setGovhQuote } from './govh-quote';
import { CUSTOM_PLANET } from './govh-constants';
import { countPendingBooks, readPrices, subscribePrices } from './govh-prices';
import {
  BUILDING_MAX_LEVEL,
  PLANETARY_PROJECTS,
  SCALABLE_BUILDINGS,
  WAREHOUSE_CAPACITY_PER_LEVEL,
  WAREHOUSE_MATERIALS,
  WAREHOUSE_MAX_LEVEL,
  computeBuildMaterials,
  levelCost,
} from './govh-buildings';
import {
  INFRA_NEEDS,
  NEED_LABELS,
  UPKEEP_BUILDINGS,
  applyCapping,
  type InfraNeed,
  type Need,
} from './govh-model';
import { recommendLevels } from './govh-recommend';
import { readWarehouseLevel, readBuiltPlanetProjects } from './govh-dom';

import type { GovhSnapshot } from './govh-dom';

const props = defineProps<{
  defaultPlanet?: string;
  /** 已选中 / 正在读取的星球（行星编码），不依赖快照是否读完 */
  planet?: string;
  /**
   * 已提交的星球：只有真正发起读取（选政府 / 应用自定义编码 / 刷新数据）时父组件才更新。
   * 手输框的草稿每敲一个字都会改 planet，按草稿读会为每个前缀各开一次隐藏窗口。
   */
  committedPlanet?: string;
  snapshot?: GovhSnapshot;
  governments?: readonly { label: string; value: string }[];
  government?: string;
  governmentPlaceholder?: string;
  /** 整星基地数（含其他公司），基地给安全 / 健康各 +50，推荐要把它算成基线供给 */
  baseCount?: number;
  /**
   * baseCount 是否已确认是「整星」口径。未确认时父组件退化成自有基地数，
   * 只统计本公司的基地会把基线算小、导致推荐多建一座建筑。
   */
  baseCountConfirmed?: boolean;
  /** 面板「刷新数据」的次数：变化即作废本组件缓存的仓库等级，重新开 WAR 读一次 */
  refreshToken?: number;
  /** 父组件读 POPR / POPI 快照失败时的错误文案（补给页原来的提示只在那一页显示） */
  snapshotError?: string;
  /** 父组件是否正在读快照 */
  snapshotLoading?: boolean;
}>();
const emit = defineEmits<{
  'update:government': [value: string];
  refresh: [];
}>();

const selectedProjects = ref<Set<string>>(new Set());
const levels = ref<Record<string, number>>(
  Object.fromEntries(SCALABLE_BUILDINGS.map(building => [building.code, 0])),
);
const warehouseLevel = ref(0);
// 推荐结果是否仍然是当前目标：点过推荐就带下划线并保持，手动改任何等级或换星球即失效。
// （之前只亮 1.2 秒就恢复，看不出到底按没按过。）
const recommendApplied = ref(false);
// 生成这条推荐时的目标星球（大写）。目的地变了就要求重新推荐。
const recommendPlanet = ref('');
// 生成这条推荐时的起点模式（当前等级起 / 0 级起），切换起点模式后旧基线不再成立。
const recommendFromCurrent = ref<boolean | undefined>(undefined);
// 生成这条推荐时的整星基地数状态：'foreign'（异星零基线）/ 'unconfirmed' / 'confirmed:<N>'。
// 刷新撤销确认、新确认值到达、基地数变化或切换同/异星基线类别时均标记过期。
const recommendBaseState = ref<string | undefined>(undefined);
// 生成这条推荐时的快照输入签名（星球 + 人口 + 满足度 + 现有等级）。
const recommendSnapshotKey = ref('');
// 推荐写 levels 时置 true，下面的 watch 跳过；用户手动调整则视为转手工方案。
let writingRecommendedLevels = false;
// 「清空」与手动改等级均推进版本号：await 报价期间用户修改过，回到函数时放弃写入推荐。
let planVersion = 0;

watch(
  levels,
  () => {
    if (!writingRecommendedLevels) {
      planVersion++;
      recommendApplied.value = false;
    }
  },
  { deep: true, flush: 'sync' },
);
// 仓库当前等级来自 WAR 窗口：读不到时为 undefined（表格显示「—」），按 0 参与计算。
const warehouseStart = ref<number | undefined>(undefined);
const warehouseFailed = ref(false);
// 起点：默认「当前等级」——政府已经建好的等级不重复算材料；切成「0 级」就是规划全新星球。
const fromCurrent = ref(true);

// 目标星球：优先用「已选中 / 正在读取」的编码，而不是等快照读回来的那个。切到 B 时
// 快照会先被清空，如果只认 snapshot.planet，那几秒里送货星球还停在 A、WAR / PLI 也
// 不知道该读哪——读取失败时甚至会一直停在 A。
const selectedPlanet = computed(() => {
  const fromProp = props.planet?.trim();
  if (fromProp) {
    return fromProp;
  }
  const fromSnapshot = props.snapshot?.planet?.trim();
  if (fromSnapshot) {
    return fromSnapshot;
  }
  // government 可能是「自定义编码…」的哨兵值，那不是星球：
  // 直接显示会变成「当前等级 __custom__」「正在读取 __custom__ 的现有基建等级…」。
  const government = props.government?.trim() ?? '';
  return government === CUSTOM_PLANET ? '' : government;
});

// WAR / PLI 按「已提交星球」读，不跟手输草稿：自定义编码是逐字输入的自由文本，
// 每敲一个字符 planet 就变一次，按它读会给每个前缀排队开 WAR / PLI 窗口（游戏只认
// 完整编码，这些读取全部无效），真正的读取反而被推迟到队列末尾。
// 父组件只在真正发起读取时更新 committedPlanet，刷新按钮也走这条路。
const metadataPlanet = computed(() => (props.committedPlanet ?? props.planet ?? '').trim());

// 只认「已提交星球」或父组件给的默认值，**不认手输草稿**：自定义模式下草稿是逐字
// 变的（可能只有 `VH-`），拿它当送货星球会在导出的 CBUY 清单里写出半个编码。
// 声明放在这里是因为 recommendationStale 要用它判定「推荐后目的地是否变了」。
const destination = ref(props.committedPlanet?.trim() || props.defaultPlanet?.trim() || '');

/**
 * 推荐时实际生效的目标星球：送货星球为空时导出的 CBUY 落在读数星球上，那一刻的
 * 「目标」就是读数星球。比较必须用这个规范化值——否则「推荐时为空、之后填了 B」
 * 会因为 recommendPlanet 为空而被当成没换目标（旧等级照样能发到 B）。
 */
function effectiveTargetPlanet(): string {
  const dest = destination.value.trim().toUpperCase();
  if (dest !== '') {
    return dest;
  }
  return (selectedPlanet.value ?? '').trim().toUpperCase();
}

const startLevels = computed<Record<string, number>>(() => {
  const source = fromCurrent.value ? (props.snapshot?.levels ?? {}) : {};
  return Object.fromEntries(
    SCALABLE_BUILDINGS.map(building => [
      building.code,
      Math.min(source[building.code] ?? 0, BUILDING_MAX_LEVEL),
    ]),
  );
});

// 清单里是否包含基建建筑升级：仅升级仓库时不依赖 POPI 快照，不应被基建快照门禁拦住。
const hasBuildingUpgrade = computed(() =>
  SCALABLE_BUILDINGS.some(x => (levels.value[x.code] ?? 0) > (startLevels.value[x.code] ?? 0)),
);

// 当前等级还没读到时，「当前等级起」的起点会被当成全 0：这时输入目标 10 会把整段
// 0→10 的材料算进清单，导出的就是全额建造单。仅在清单含基建升级时拦截导出。
const currentLevelsUnknown = computed(
  () => fromCurrent.value && hasBuildingUpgrade.value && props.snapshot === undefined,
);

const warehouseStartLevel = computed(() => (fromCurrent.value ? (warehouseStart.value ?? 0) : 0));

// 仓库「当前等级」比基建等级晚一步（要靠 WAR 窗口读）。读到之前不能拿 0 当起点：
// 10 级仓库会被算成 0→10 的全额升级。这里把「仓库起点未知」显式表示出来——
// 差额列显示「—」，且目标调高时拦住导出（0 级起不受影响，它本来就从 0 算）。
const warehouseOriginUnknown = computed(
  () => fromCurrent.value && warehouseStart.value === undefined,
);
const warehouseUnknown = computed(() => warehouseOriginUnknown.value && warehouseLevel.value > 0);

// 含「当前等级未就绪」的导出统一拦截：按清单实际涉及的类别分别判定。
// 同一颗星球点「刷新数据」时，父组件会保留旧快照直到新的 POPI 读完：这段窗口里
// 「当前等级」是旧值，含基建升级时需拦截，仅升仓库不受影响。
const snapshotRefreshing = computed(() => props.snapshotLoading === true);
const buildingsRefreshing = computed(
  () => fromCurrent.value && hasBuildingUpgrade.value && snapshotRefreshing.value,
);

/** 目标星球与读数星球不同时的满足度占位：不能借源星球的数，也不能假定已有供给。 */
const ZERO_FULFILLMENT = Object.fromEntries(INFRA_NEEDS.map(need => [need, 0])) as Record<
  Need,
  number
>;

// ── 行星项目建成状态 ──
// 数据来自 PLI 窗口的「行星项目」区块：那里**只列已建成的项目**，命中即代表已建成。
// 读不到（窗口超时 / 星球无效）时统一显示「—」，不猜。
type BuildStatus = 'built' | 'missing' | 'unknown';

const builtProjects = ref<Set<string> | undefined>(undefined);
let projectsSeq = 0;

// 行星项目的建成状态还没读到（PLI 未回）：在 exportBlocked 之前声明，
// 避免 computed 之间出现「先引用、后定义」的顺序依赖。
// 读取是「还没回来」还是「回来了但没有」（PLI 窗口超时 / 星球无效）：两者都拿不到状态，
// 但提示文案与补救动作不同，所以要分开记。
const projectsFailed = ref(false);
// 当前星球的行星项目建成状态还没读到，而清单里已经有勾选的项目：
// 这些项目可能其实已经建好（PLI 只列已建成项），这时导出等于把整张建造单再买一遍。
// 「0 级起」不认源星球的建成状态，不受这条约束。
const projectsUnknown = computed(
  () => fromCurrent.value && builtProjects.value === undefined && selectedProjects.value.size > 0,
);

function isForeignTarget(): boolean {
  const sourcePlanet = props.snapshot?.planet?.trim().toUpperCase() ?? '';
  const targetPlanet = destination.value.trim().toUpperCase();
  return (
    !fromCurrent.value &&
    sourcePlanet !== '' &&
    targetPlanet !== '' &&
    sourcePlanet !== targetPlanet
  );
}

function currentBaseState(): string {
  if (isForeignTarget()) {
    return 'foreign';
  }
  return props.baseCountConfirmed !== false
    ? `confirmed:${Math.max(0, props.baseCount ?? 0)}`
    : 'unconfirmed';
}

const currentRecommendSnapshotKey = computed(() => {
  const snap = props.snapshot;
  if (!snap) {
    return '';
  }
  const pop = Object.entries(snap.population)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join(',');
  const ful = Object.entries(snap.fulfillment)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join(',');
  const lv = SCALABLE_BUILDINGS.map(x => `${x.code}:${snap.levels[x.code] ?? 0}`).join(',');
  return `${snap.planet.trim().toUpperCase()}|${pop}|${ful}|${lv}`;
});

// 起点模式切换后，旧推荐的起点与基线类别不再成立，须重新推荐或切回原起点。
const recommendationModeStale = computed(
  () =>
    recommendApplied.value &&
    recommendFromCurrent.value !== undefined &&
    fromCurrent.value !== recommendFromCurrent.value,
);

// 整星基地数确认状态被撤销、新确认值到达、基地数变化或同/异星基线类别变化时均判过期。
const recommendationBaseStale = computed(
  () =>
    recommendApplied.value &&
    recommendBaseState.value !== undefined &&
    currentBaseState() !== recommendBaseState.value,
);

// 同一星球刷新后，若人口、满足度（含维生）或现有建筑等级变化，旧推荐不再成立。
const recommendationSnapshotStale = computed(
  () =>
    recommendApplied.value &&
    recommendSnapshotKey.value !== '' &&
    currentRecommendSnapshotKey.value !== recommendSnapshotKey.value,
);

// 推荐是按「当时的目标星球」算的：改目的地后旧等级不再成立，必须先重新推荐，
// 或由用户手动调整任意等级（手动改动会把 recommendApplied 清掉，视为转手工方案）。
const recommendationTargetStale = computed(
  () =>
    recommendApplied.value &&
    recommendPlanet.value !== '' &&
    effectiveTargetPlanet() !== recommendPlanet.value,
);

const recommendationStale = computed(
  () =>
    recommendationTargetStale.value ||
    recommendationModeStale.value ||
    recommendationBaseStale.value ||
    recommendationSnapshotStale.value,
);

const exportBlocked = computed(
  () =>
    buildingsRefreshing.value ||
    currentLevelsUnknown.value ||
    warehouseUnknown.value ||
    projectsUnknown.value ||
    recommendationStale.value,
);

const exportCanRetry = computed(
  () =>
    (warehouseUnknown.value && warehouseFailed.value) ||
    (projectsUnknown.value && projectsFailed.value),
);

// 提示文案要能区分「正在读」和「读失败」：前者等一下就好，后者得点「刷新数据」重试。
const exportBlockedHint = computed(() => {
  const planet = selectedPlanet.value;
  if (recommendationTargetStale.value) {
    // 三种失效来源：改了非空送货星球、推荐时空着之后又填了、切换了已提交星球。
    // 目标可能为空（切到「自定义编码…」），直接贴变量会变成「已改成 」。
    const now = effectiveTargetPlanet() || '（未指定）';
    return `目标星球已变成 ${now}，但当前等级是按 ${recommendPlanet.value} 推荐的——请重新点「推荐」，或手动调整任意等级转成手工方案后再导出。`;
  }
  if (recommendationModeStale.value) {
    return `起点已切换为「${fromCurrent.value ? '当前等级起' : '0 级起'}」，但当前等级是按「${recommendFromCurrent.value ? '当前等级起' : '0 级起'}」基线推荐的——请重新点「推荐」，或手动调整任意等级转成手工方案后再导出。`;
  }
  if (recommendationBaseStale.value) {
    return props.baseCountConfirmed === false
      ? '整星基地数正在重新确认或尚未读到，当前等级是按旧基线推荐的——请待确认后重新点「推荐」，或手动调整任意等级转成手工方案后再导出。'
      : `整星基地数已确认更新为 ${Math.max(0, props.baseCount ?? 0)} 座，当前等级是按旧基线推荐的——请重新点「推荐」，或手动调整任意等级转成手工方案后再导出。`;
  }
  if (recommendationSnapshotStale.value) {
    return '星球人口、满足度或现有基建等级已更新，当前推荐已过期——请重新点「推荐」，或手动调整任意等级转成手工方案后再导出。';
  }
  if (buildingsRefreshing.value) {
    return `正在刷新 ${planet} 的现有基建等级，读完才能按「当前等级起」算增量（也可切「0 级起」）。`;
  }
  if (currentLevelsUnknown.value) {
    return `正在读取 ${planet} 的现有基建等级，读完才能按「当前等级起」算增量（也可切「0 级起」按全新星球规划）。`;
  }
  if (warehouseUnknown.value) {
    return warehouseFailed.value
      ? `${planet} 的仓库等级未读到（WAR 窗口超时或该星球暂无仓库），点「重试读取」刷新后再导出，或切「0 级起」按全新星球规划。`
      : `正在读取 ${planet} 的仓库等级，读完才能按「当前等级起」算增量（也可切「0 级起」按全新星球规划）。`;
  }
  if (projectsUnknown.value) {
    return projectsFailed.value
      ? `${planet} 的行星项目建成状态没读到（PLI 窗口超时），勾选的项目可能其实已建成——点「重试读取」刷新后再导出，或切「0 级起」按全新星球规划。`
      : `正在读取 ${planet} 的行星项目建成状态，读完才能确认勾选的项目是否已经建成。`;
  }
  return '';
});

// 读到的当前等级直接作为目标下限：打开面板先看到「现状（0 材料）」，
// 把某一项往上调才产生增量材料。
// 换星球时目标整体归位到新星球的起点——否则上一个星球调高的目标会留在这里，
// 按不存在的等级算材料。
// 推荐结果说明文案。声明必须在最早那个 immediate watcher 之前：换星球的分支会清它，
// 声明放在后面就会撞上暂时性死区（挂载时直接 ReferenceError）。
const recommendNote = ref('');

let lastPlanet = '';
watch(
  [metadataPlanet, startLevels],
  ([planet, next]) => {
    const fresh = planet !== lastPlanet;
    lastPlanet = planet;
    if (fresh) {
      // 换星球 = 换方案：行星项目「这颗星球要建什么」不该跟着带过去，否则在 A 勾的
      // 船厂会连整张建造单一起算到 B 上。
      selectedProjects.value = new Set();
      // 不清 recommendApplied：切星球时等级是按旧星球推荐出来的，直接清掉等于把它
      // 当成「用户手工方案」，旧等级会原样发到新星球。保留标记，交给
      // recommendationStale 拦住导出，直到重新推荐或用户手动调过等级。
      recommendNote.value = '';
    }
    if (!fromCurrent.value) {
      return;
    }
    if (fresh) {
      // 仓库目标同样要归位：上一个星球的 10 级仓库目标留在新星球上，会凭空多算
      // 9 级升级的材料。这里先清零，读到该星球真实等级后再抬到起点。
      warehouseLevel.value = 0;
    }
    const merged: Record<string, number> = fresh ? {} : { ...levels.value };
    for (const building of SCALABLE_BUILDINGS) {
      const floor = next[building.code] ?? 0;
      const current = merged[building.code] ?? 0;
      merged[building.code] = fresh ? floor : Math.max(current, floor);
    }
    // 程序性写入 levels 必须置抑制标记，否则切换「0 级起 ↔ 当前等级起」触发
    // startLevels 重算时会误触发同步 watch(levels)，把 recommendApplied 洗掉。
    writingRecommendedLevels = true;
    try {
      levels.value = merged;
    } finally {
      writingRecommendedLevels = false;
    }
  },
  { immediate: true },
);

// ── 按大类分组（安全 / 健康 / 舒适 / 文化 / 教育）──
// 双需求建筑按「第一个需求」归主类，避免同一座建筑在两组里各出现一次。
function primaryNeed(code: string): InfraNeed | undefined {
  const needs = UPKEEP_BUILDINGS.find(building => building.ticker === code)?.needs;
  return needs === undefined ? undefined : (Object.keys(needs) as InfraNeed[])[0];
}

interface BuildingGroup {
  need: InfraNeed;
  label: string;
  buildings: typeof SCALABLE_BUILDINGS;
}

const buildingGroups: BuildingGroup[] = (Object.keys(NEED_LABELS) as InfraNeed[])
  .map(need => ({
    need,
    label: NEED_LABELS[need],
    buildings: SCALABLE_BUILDINGS.filter(building => primaryNeed(building.code) === need),
  }))
  .filter(group => group.buildings.length > 0);

// 每级提供多少需求点（替代原来那串物料清单，页面更干净）。
function needSummary(code: string): string {
  const needs = UPKEEP_BUILDINGS.find(building => building.ticker === code)?.needs;
  if (needs === undefined) {
    return '';
  }
  return (Object.entries(needs) as [InfraNeed, number][])
    .map(([need, points]) => `${NEED_LABELS[need]} +${points}`)
    .join(' · ');
}

// ── 政府仓库（WAR）等级 ──
// 仓库不在 POPI 的基建列表里，单独开一次 WAR <星球> 读「等级」，读完自动关窗。
const warehouseReading = ref(false);
const warehouseLevels = new Map<string, number>();
let warehouseSeq = 0;

// 读某个星球的仓库等级。planet 由调用方显式传入：切星球时旧的一次读取可能还在
// 路上，不能让它去读「当前选中星球」（那已经是另一个星球了）。
async function loadWarehouseLevel(planetInput: string, force = false) {
  const planet = planetInput.trim();
  // 每次调用都要推进序号——包括下面命中缓存直接返回的分支。否则「A 读取中 → 切到
  // 有缓存的 B（不推进序号）→ A 的结果回来通过序号校验」会把 A 的等级写到 B 上
  // （A 10 级 / B 1 级时，B 会凭空多出 9 级仓库升级）。
  const seq = ++warehouseSeq;
  warehouseStart.value = undefined;
  warehouseFailed.value = false;
  // 这一路都不需要再等窗口了（空星球 / 命中缓存），把上一次还在路上的读取留下的
  // 「读取中…」清掉，否则那个被作废的读取不会再回来关这个标志。
  warehouseReading.value = false;
  if (planet === '') {
    return;
  }
  // 刷新数据时这只是「刚才读的」，仓库可能已经在别处升过级：丢掉这颗星球的旧值重读，
  // 否则切走再切回仍按升级前的等级算账单（1 级 → 2 级凭空多算 600 BBH）。
  if (force) {
    warehouseLevels.delete(planet.toUpperCase());
  }
  const cached = warehouseLevels.get(planet.toUpperCase());
  if (cached !== undefined) {
    warehouseStart.value = cached;
    // 只在「当前等级起」抬目标；「0 级起」是规划全新星球，源星球读回来的等级不能
    // 把玩家清掉/调低的目标又抬上去（10 级源星球会凭空多出 0→10 的仓库账单）。
    if (fromCurrent.value && warehouseLevel.value < cached) {
      warehouseLevel.value = cached;
    }
    return;
  }
  warehouseReading.value = true;
  let level: number | undefined;
  try {
    level = await readWarehouseLevel(planet);
  } catch {
    level = undefined;
  } finally {
    if (seq === warehouseSeq) {
      warehouseReading.value = false;
    }
  }
  if (seq !== warehouseSeq) {
    return;
  }
  if (level === undefined) {
    warehouseFailed.value = true;
    return;
  }
  warehouseLevels.set(planet.toUpperCase(), level);
  warehouseStart.value = level;
  if (fromCurrent.value && warehouseLevel.value < level) {
    warehouseLevel.value = level;
  }
}

// 读仓库等级 + 行星项目建成状态。两次 hidden 窗口读取必须串行：showBuffer 的队列在
// 窗口关闭动画期间会复用同一个壳，并发时后一个会拿到前一个正在关闭的窗口，解析必然
// 失败（表现为状态一直「—」）。每步之后都要确认「选的还是这个星球」：切星球时旧的
// 一条链可能还在等窗口，它的返回值会盖掉新星球的状态。
// 整条读取链的守卫：切星球、连点「刷新数据」都会重开一条链，旧链的每一步都不许再
// 写状态（否则 A 的结果会盖掉 B 的）。
let reloadSeq = 0;

// 同一颗星球的 PLI 读取去重：A→B→A 或连点刷新会连着发起两次同样的读取，而每次都要
// 排 3~9 秒的 hidden 窗口队列，后一次会整体推迟真正的结果。
const projectsInFlight = new Map<string, Promise<Set<string> | undefined>>();

function readProjectsOnce(planet: string, force = false) {
  const key = planet.trim().toUpperCase();
  // force：手动刷新时不吃在途结果。旧读取可能正在关窗、也解析得比「刚建成」更早，
  // 复用它会把刷新前拿到的项目状态当成最新的。
  if (!force) {
    const running = projectsInFlight.get(key);
    if (running !== undefined) {
      return running;
    }
  }
  const task = readBuiltPlanetProjects(planet).finally(() => {
    // 只清自己这一条：force 期间可能已经被新的一条替换掉了。
    if (projectsInFlight.get(key) === task) {
      projectsInFlight.delete(key);
    }
  });
  projectsInFlight.set(key, task);
  return task;
}

function reloadPlanetData(planet: string, force = false) {
  const target = planet.trim();
  const seq = ++reloadSeq;
  // 入口就把上一颗星球的建成状态清掉：WAR 读完（1~9 秒）之前状态一直挂着旧值，
  // 新星球 B 已建成而 A 未建成时，项目会被判成「未建成」、CBUY 也不拦截，
  // 导出就是重复采购。宁可先显示「—」。
  builtProjects.value = undefined;
  projectsFailed.value = false;
  // 作废还在路上的 PLI 读取：它的结果属于上一条链。
  projectsSeq++;
  void (async () => {
    try {
      await loadWarehouseLevel(target, force);
      if (seq !== reloadSeq || metadataPlanet.value !== target || disposed.value) {
        return;
      }
      await loadBuiltProjects(target, force);
    } catch {
      // 各读取子步骤已自行记录失败态，这里只兜底避免未处理 Rejection。
    }
  })();
}

watch(metadataPlanet, planet => reloadPlanetData(planet), { immediate: true });

// 「刷新数据」之后仓库可能刚升过级：清掉本组件的仓库等级缓存并重读，否则切走再切回
// 仍然用升级前的等级，把已经完成的升级再报一遍（1 级 → 2 级凭空多算 600 BBH）。
watch(
  () => props.refreshToken,
  (next, prev) => {
    if (next === undefined || next === prev) {
      return;
    }
    warehouseLevels.clear();
    reloadPlanetData(metadataPlanet.value, true);
  },
);
// 送货星球跟着「已提交星球」走，而不是跟着快照或手输草稿：切到 B 时快照要先清空再读，
// 只认 snapshot.planet 的话，那几秒里送货星球还停在 A，导出的 CBUY 清单（含 OPEN SFC
// 那一步）就会指向 A；跟着手输草稿又会在编码只敲了一半时把 CBUY 指向不存在的星球。
watch(metadataPlanet, (next, prev) => {
  if (next && next !== prev) {
    destination.value = next;
  } else if (next === '' && prev !== undefined && prev !== '') {
    // 星球被清空（切到「自定义编码…」或取消选择）时别留着上一颗星球的编码：
    // 那时候清单里的 OPEN SFC 步骤会指向一颗已经不该出现在这里的星球。
    destination.value = '';
  }
});
const priceNonce = ref(0);
const info = ref('');
const disposed = ref(false);

const materials = computed(() =>
  computeBuildMaterials({
    projects: [...selectedProjects.value],
    levels: levels.value,
    startLevels: startLevels.value,
    warehouseLevel: warehouseLevel.value,
    startWarehouseLevel: warehouseStartLevel.value,
  }),
);

const tickers = computed(() => Object.keys(materials.value).sort());

// 全部可能用到的建筑材料（computeBuildMaterials 的全部可能输出都在此集合内）：
// 推荐要在「还什么都没选」时就算成本，直接固定使用该全集，不再拼 tickers.value
// 避免每次改等级都生成新数组引用而重复触发报价等待。
const CANDIDATE_TICKERS: readonly string[] = [
  ...new Set([
    ...PLANETARY_PROJECTS.flatMap(project => Object.keys(project.materials)),
    ...SCALABLE_BUILDINGS.flatMap(building => Object.keys(building.baseMaterials)),
    ...Object.keys(WAREHOUSE_MATERIALS),
  ]),
].sort();

function clampInt(value: number | string, max: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return Math.min(Math.floor(parsed), max);
}

/** 把目标等级抬到「源星球起点」之上（起点切换 / 读到新起点时用）。
 *  这是程序性归一化，**不清 recommendApplied**：那会让「推荐 → 改目的地 → 切起点模式
 *  再切回来」洗掉拦截标记，旧推荐照样发往新星球。 */
function normalizeLevels() {
  const next: Record<string, number> = {};
  for (const building of SCALABLE_BUILDINGS) {
    const floor = startLevels.value[building.code] ?? 0;
    next[building.code] = Math.max(
      floor,
      clampInt(levels.value[building.code] ?? 0, BUILDING_MAX_LEVEL),
    );
  }
  writingRecommendedLevels = true;
  try {
    levels.value = next;
  } finally {
    writingRecommendedLevels = false;
  }
  warehouseLevel.value = Math.max(
    warehouseStartLevel.value,
    clampInt(warehouseLevel.value, WAREHOUSE_MAX_LEVEL),
  );
}

/** 用户手动修改任意建筑或仓库目标等级：作废等待中的推荐并转为手工方案，解除过期推荐拦截。 */
function onManualLevelChange() {
  planVersion++;
  recommendApplied.value = false;
  recommendFromCurrent.value = undefined;
  recommendBaseState.value = undefined;
  recommendSnapshotKey.value = '';
  recommendPriceSignature.value = '';
  recommendNote.value = '';
  normalizeLevels();
}

async function loadBuiltProjects(planet: string, force = false) {
  if (planet === '') {
    builtProjects.value = undefined;
    projectsFailed.value = false;
    return;
  }
  const seq = ++projectsSeq;
  // 开始读就把上一颗星球的结果丢掉：留着它会按旧星球的建成状态判断新星球的项目，
  // 已建成的显示成「未建成」还能勾上，导出就是重复采购。
  builtProjects.value = undefined;
  projectsFailed.value = false;
  const result = await readProjectsOnce(planet, force);
  if (seq !== projectsSeq) {
    return;
  }
  builtProjects.value = result;
  projectsFailed.value = result === undefined;
  // 状态可能比用户点击晚到：把已建成但仍被勾选的项目摘掉，避免清单里留下不需要的物料。
  // 「0 级起」是规划全新星球，源星球的建成状态与这次采购无关，不能拿它删用户的选择。
  if (fromCurrent.value && result !== undefined && selectedProjects.value.size > 0) {
    const kept = new Set([...selectedProjects.value].filter(id => !result.has(id)));
    if (kept.size !== selectedProjects.value.size) {
      selectedProjects.value = kept;
    }
  }
}

function projectStatus(id: string): BuildStatus {
  // 「0 级起」按全新星球规划：源星球上建没建成不影响新星球要不要建，所以一律按
  // 「未建成」处理——否则在发达星球上规划新星球时，ADM / CoGC / SHY / LOCM 四个
  // 项目会被源星球的建成状态锁死，勾不上也导不进清单。
  if (!fromCurrent.value) {
    return 'missing';
  }
  if (builtProjects.value === undefined) {
    return 'unknown';
  }
  return builtProjects.value.has(id) ? 'built' : 'missing';
}

const STATUS_LABELS: Record<BuildStatus, string> = {
  built: '已建成',
  missing: '未建成',
  unknown: '—',
};

function statusLabel(id: string): string {
  return STATUS_LABELS[projectStatus(id)];
}

// ── 行星项目卡片 ──
// 已建成的项目不再计入购物清单（点了也没有材料要买），直接忽略点击。
function toggleProject(id: string) {
  if (projectStatus(id) === 'built') {
    return;
  }
  const next = new Set(selectedProjects.value);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  selectedProjects.value = next;
}

// 从「0 级起」切回「当前等级起」：源星球上已建成、刚才按全新星球勾上的项目要摘掉，
// 否则清单里会多出根本不需要采购的项目。
watch(fromCurrent, current => {
  // 切换起点会重算材料清单，旧的满足度说明不再成立，清掉；但**不清 recommendApplied**：
  // 那等于把推荐当成用户手工方案——「推荐 → 改目的地 → 切起点模式再切回来」就能把
  // recommendationStale 洗掉，旧推荐照样发往新星球。拦截交给 recommendationStale。
  recommendNote.value = '';
  // 切回「当前等级起」：源星球的起点回来了，目标和仓库都要抬回起点，
  // 否则会出现「当前 3 / 目标 0」这种倒挂（目标按 0 级算，等于少算一整段材料）。
  if (current) {
    normalizeLevels();
  }
  if (!current || builtProjects.value === undefined) {
    return;
  }
  const built = builtProjects.value;
  const kept = new Set([...selectedProjects.value].filter(id => !built.has(id)));
  if (kept.size !== selectedProjects.value.size) {
    selectedProjects.value = kept;
  }
});

// 一次读数供两处用：原来 prices 与 exchanges 各调一次 readPrices，而且 exchanges
// 不依赖 priceNonce——点「更新价格」后它会拿着旧读数不重算。
const livePrices = computed(() => {
  // 依赖：手动刷新时强制重算。
  void priceNonce.value;
  return readPrices(CANDIDATE_TICKERS);
});

const prices = computed<Record<string, number | undefined>>(() =>
  Object.fromEntries(CANDIDATE_TICKERS.map(ticker => [ticker, livePrices.value[ticker]?.price])),
);
// 尚未收到 COMEX_BROKER_DATA 的「候选物料 × 四市场」盘口数（空盘口收到报文后已入库，不计入）。
const pendingBookCount = computed(() => {
  void priceNonce.value;
  return countPendingBooks(CANDIDATE_TICKERS);
});
// 候选报价还在排队读取。此时 stepCost 会把未到货的物料按单价 1 计分，推荐出来的
// 顺序是「用料多少」而不是市价；订阅与等待完成后解除，推荐按钮才放行。
// 用计数而不是布尔：并发两次读取时，先结束的那次不能解除另一个仍在读取的门禁。
const pricesSettlingCount = ref(0);
const pricesSettling = computed(() => pricesSettlingCount.value > 0);
// 最近一次报价等待是否超时未齐：放在组件上，后续再点推荐仍保留提示，直到所有盘口到齐。
const quotesUnsettled = ref(false);
// 订单簿是「点一下才读」的：点过「更新价格」或第一次点「推荐」之后才订阅全量候选物料。
const pricesSubscribed = ref(false);
const unpricedCount = computed(
  () => CANDIDATE_TICKERS.filter(ticker => prices.value[ticker] === undefined).length,
);

// 订阅只是把 CXOB 窗口排进队列，报价推送要晚一点才到；推荐按市价排序必须等它们落地。
const QUOTE_WAIT_TIMEOUT_MS = 8000;

/** 报价签名：任一物料的价格或来源市场变化都会改变它，用于检测推荐后报价漂移。 */
function quoteSignature(tickers: readonly string[]): string {
  return tickers
    .map(ticker => {
      const quote = livePrices.value[ticker];
      return quote === undefined ? '-' : `${quote.price}@${quote.exchange}`;
    })
    .join('|');
}

/**
 * 等候选物料在四个交易所的订单簿全部收到 COMEX_BROKER_DATA（空盘口也会入 cxobStore，
 * 与「尚未返回」可区分）。全部到齐立即返回 true；撞到超时上限返回 false，由调用方提示。
 */
async function waitForQuotes(tickers: readonly string[]): Promise<boolean> {
  const deadline = Date.now() + QUOTE_WAIT_TIMEOUT_MS;
  while (!disposed.value && Date.now() < deadline) {
    if (countPendingBooks(tickers) === 0) {
      return true;
    }
    await sleep(250);
  }
  return countPendingBooks(tickers) === 0;
}

// 当前报价签名。推荐完成后若签名再变化，说明更低价是在放行之后才到的，提示重推。
const priceSignature = computed(() => quoteSignature(CANDIDATE_TICKERS));
const recommendPriceSignature = ref('');
const priceDriftAfterRecommend = computed(
  () =>
    recommendApplied.value &&
    recommendPriceSignature.value !== '' &&
    priceSignature.value !== recommendPriceSignature.value,
);

/** 返回全部市场订单簿是否已确认（false = 超时仍有盘口未回），并记到组件状态。 */
async function settlePrices(tickers: readonly string[], force = false): Promise<boolean> {
  pricesSettlingCount.value++;
  try {
    await subscribePrices(tickers, () => disposed.value, force);
    const settled = await waitForQuotes(tickers);
    if (!disposed.value) {
      // 「更新价格」也走这里：它等到的结果同样代表当前报价是否完整，不能被丢弃。
      quotesUnsettled.value = !settled;
    }
    return settled;
  } finally {
    pricesSettlingCount.value = Math.max(0, pricesSettlingCount.value - 1);
  }
}

const exchanges = computed<Record<string, string>>(() =>
  Object.fromEntries(
    tickers.value.map(ticker => [ticker, livePrices.value[ticker]?.exchange ?? '—']),
  ),
);

interface Row {
  ticker: string;
  amount: number;
  price: number | undefined;
  exchange: string;
  subtotal: number;
  weight: number;
  volume: number;
}

const rows = computed<Row[]>(() => {
  const list: Row[] = [];
  for (const ticker of tickers.value) {
    const amount = materials.value[ticker] ?? 0;
    const price = prices.value[ticker];
    const material = materialsStore.getByTicker(ticker);
    const weight = (material?.weight ?? 0) * amount;
    const volume = (material?.volume ?? 0) * amount;
    list.push({
      ticker,
      amount,
      price,
      exchange: exchanges.value[ticker] ?? '—',
      subtotal: (price ?? 0) * amount,
      weight,
      volume,
    });
  }
  return list.sort((a, b) => {
    const diff = b.subtotal - a.subtotal;
    return diff !== 0 ? diff : a.ticker.localeCompare(b.ticker);
  });
});

const totalCost = computed(() => rows.value.reduce((sum, row) => sum + row.subtotal, 0));
const totalWeight = computed(() => rows.value.reduce((sum, row) => sum + row.weight, 0));
const totalVolume = computed(() => rows.value.reduce((sum, row) => sum + row.volume, 0));
const pricedCount = computed(() => rows.value.filter(row => row.price !== undefined).length);
const isEmpty = computed(() => rows.value.length === 0);

async function refreshPrices() {
  priceNonce.value++;
  pricesSubscribed.value = true;
  info.value = '正在从本地订单簿更新价格（不会连接任何外部网站）…';
  // 订阅候选全量而不是「已选物料」：一个都没勾时 tickers 为空，会清掉订阅并报 0 / 0。
  await settlePrices(CANDIDATE_TICKERS, true);
  if (disposed.value) {
    return;
  }
  info.value = `本地订单簿已更新：${pricedCount.value} / ${rows.value.length} 种需采购物料有实时买一价`;
}

function openCbuy() {
  if (exportBlocked.value) {
    info.value = exportBlockedHint.value;
    return;
  }
  if (rows.value.length === 0) {
    info.value = '当前没有需要采购的物料。';
    return;
  }
  setGovhQuote({
    planet: destination.value.trim(),
    target: 1,
    kind: 'build',
    items: rows.value.map(row => ({ ticker: row.ticker, name: row.ticker, amount: row.amount })),
  });
  showBuffer('XIT CBUY GOVH');
}

function resetAll() {
  // 作废还在等报价的那次推荐：否则它回来会把等级重新写进刚清空的方案。
  planVersion++;
  selectedProjects.value = new Set();
  recommendNote.value = '';
  recommendApplied.value = false;
  recommendFromCurrent.value = undefined;
  recommendBaseState.value = undefined;
  recommendSnapshotKey.value = '';
  recommendPriceSignature.value = '';
  levels.value = Object.fromEntries(
    SCALABLE_BUILDINGS.map(building => [building.code, startLevels.value[building.code] ?? 0]),
  );
  warehouseLevel.value = warehouseStartLevel.value;
}

function stepCost(code: string, from: number, to: number): number {
  const building = SCALABLE_BUILDINGS.find(item => item.code === code);
  if (!building) {
    return 1;
  }
  let total = 0;
  for (const [ticker, base] of Object.entries(building.baseMaterials)) {
    total += levelCost(base, from, to) * (prices.value[ticker] ?? 1);
  }
  return total;
}

// 用函数读而不是直接比较：返回类型不像属性那样被前面的守卫收窄，
// await 之后再判定才不会让 TS 认为「永远是 false」。
function isSnapshotLoading() {
  return props.snapshotLoading === true;
}

async function applyRecommend() {
  // 点「清空」会推进版本号：await 期间清空过就放弃这次推荐，别把等级写回空方案。
  const version = planVersion;
  // 同星球刷新期间父组件会保留旧快照：这时推荐用的是旧人口 / 满足度，刷新完成后
  // 也不会自动重算，旧目标会一直留着并可导出。等新数据到了再推。
  if (isSnapshotLoading()) {
    info.value = '正在刷新星球数据，读完再推荐（否则会按旧人口与满足度计算）。';
    return;
  }
  // 首次点「推荐」时才订报价：stepCost 要按市价排序，没有报价只能按占位价。
  if (!pricesSubscribed.value) {
    // 首次订阅要等候选物料的 CXOB 排完，可能好几秒；这期间用户可能从补给页发起
    // 同星球刷新（父组件保留旧快照），await 回来后必须重新判定，否则会用旧快照算。
    await settlePrices(CANDIDATE_TICKERS);
    if (disposed.value) {
      return;
    }
    pricesSubscribed.value = true;
    if (version !== planVersion) {
      return;
    }
    if (isSnapshotLoading()) {
      info.value = '刷新已开始，数据到位后再点推荐（否则会按旧人口与满足度计算）。';
      return;
    }
  }
  const snapshot = props.snapshot;
  if (!snapshot) {
    info.value = '先在上方选择政府 / 星球，读到人口数据后才能推荐。';
    return;
  }
  if (pricesSettling.value) {
    info.value = '候选物料的订单簿报价还在读取，读完后再推荐，避免按占位价排序。';
    return;
  }
  recommendApplied.value = true;
  // 记录「实际生效」的目标、起点模式、基线状态与快照签名，任一变化均判为过期推荐。
  recommendPlanet.value = effectiveTargetPlanet();
  recommendFromCurrent.value = fromCurrent.value;
  recommendSnapshotKey.value = currentRecommendSnapshotKey.value;
  recommendPriceSignature.value = priceSignature.value;
  // 基地给安全 / 健康各 +50（与 govh-model 的 computeProvided 同口径）。这是确定值，
  // 交给推荐当基线，避免「现有基建没喂饱」时把基地供给反推小了、进而多建一座建筑。
  // 两个前提：① 基地数是整星口径（父组件 fallback 只数自有基地，会少算基线）；
  // ② 「0 级起」规划的是送货星球，只有当它还等于读数星球时，读数星球的基地数才是
  // 目标基线的真实值——否则 A 星 10 座基地会给刚起步的 B 星白送 500 点供给。
  const foreignTarget = isForeignTarget();
  const baseConfirmed = props.baseCountConfirmed !== false && !foreignTarget;
  recommendBaseState.value = currentBaseState();
  const basePoints = baseConfirmed ? 50 * Math.max(0, props.baseCount ?? 0) : undefined;
  const result = recommendLevels({
    population: snapshot.population,
    origin: startLevels.value,
    // 真实现有等级：选「0 级起」时起点全 0，但星球上的基建还在贡献满足度，
    // 不能被当成基地给的免费基线（否则推荐会认为需求已满足、返回空清单）。
    // 目标星球与读数星球不同（foreignTarget）时不能再借源星球的等级与满足度：
    // 那边的基地 / 住房供给不属于目标星球，反推出来的基线会让「1 座基地的新星球」
    // 看起来已经满足，从而漏掉该建的建筑。此时按零基线算，宁可多建也不少建。
    existing: foreignTarget ? {} : snapshot.levels,
    baseSupply: basePoints === undefined ? undefined : { SAFETY: basePoints, HEALTH: basePoints },
    fulfillment: foreignTarget ? ZERO_FULFILLMENT : snapshot.fulfillment,
    cost: stepCost,
  });
  // 只升不降：已建成的等级是硬下限，推荐结果永远不能把它调低（拆建筑 = 白扔材料）。
  writingRecommendedLevels = true;
  try {
    levels.value = Object.fromEntries(
      SCALABLE_BUILDINGS.map(building => [
        building.code,
        Math.max(startLevels.value[building.code] ?? 0, result.levels[building.code] ?? 0),
      ]),
    );
  } finally {
    writingRecommendedLevels = false;
  }
  // 建议后满足度要套游戏的四层封顶：基础建设只提供额定产出，但游戏里安全 / 健康不能
  // 超过维生，舒适 / 文化不能超过安全 / 健康，教育不能超过舒适 / 文化。维生由住房和
  // 星球决定、基建改不了，所以沿用当前值。不封顶的话，维生只有六成的星球会被报成
  // 「五类全 100%」，那是实际达不到的。
  const raw = Object.fromEntries(
    INFRA_NEEDS.map(need => {
      const item = result.needs[need];
      const total = item.provided + item.added;
      return [need, item.needed > 0 ? Math.min(1, total / item.needed) : 1];
    }),
  ) as Record<Need, number>;
  // 维生：cross-target 时推荐用的是 ZERO_FULFILLMENT（LIFE_SUPPORT 缺省按 1 封顶），
  // 预览若还借源星球的维生比例，会出现「按 100% 封顶选的等级，预览却只报 50%」。
  raw.LIFE_SUPPORT = foreignTarget ? 1 : (snapshot.fulfillment.LIFE_SUPPORT ?? 1);
  const capped = applyCapping(raw);
  const parts = INFRA_NEEDS.map(
    need => `${NEED_LABELS[need]} ${Math.round(capped.fulfillment[need] * 100)}%`,
  );
  const notes: string[] = [];
  if (result.unmet.length > 0) {
    notes.push(
      `${result.unmet.map(need => NEED_LABELS[need]).join('、')}顶到 10 级仍不足，需要基地或其他来源`,
    );
  }
  if (INFRA_NEEDS.some(need => capped.capped[need])) {
    notes.push(`受维生现值 ${Math.round(raw.LIFE_SUPPORT * 100)}% 层间封顶，实际达不到更高`);
  }
  if (foreignTarget) {
    notes.push('目标星球与读数星球不同：按零基线、维生按 100% 估算，未使用目标星球的实测数据');
  } else if (!baseConfirmed) {
    // 让用户知道这次推荐的基线是反推的：整星基地数还没读到，只能用自有基地或
    // 现有满足度估算，多建 / 少建一座都可能。
    notes.push('整星基地数未确认，基线按现有满足度反推');
  }
  if (unpricedCount.value > 0) {
    // 没有报价的物料在 stepCost 里按单价 1 计分，排序不等于真实市价——明确说出来，
    // 玩家可以点「更新价格」重试，而不是以为推荐已经按市场成本排过序。
    notes.push(`${unpricedCount.value} 种候选物料无报价，按单价 1 参与排序`);
  }
  if (pendingBookCount.value > 0 || quotesUnsettled.value) {
    // 仍有「候选物料 × 交易所」盘口未收到 COMEX_BROKER_DATA：更低报价可能仍在路上。
    notes.push(
      pendingBookCount.value > 0
        ? `部分市场报价未确认（剩余 ${pendingBookCount.value} 个盘口未返回），排序可能变化（可点「更新价格」或再点一次「推荐」）`
        : '部分市场报价未在等待期内确认，排序可能变化（可点「更新价格」或再点一次「推荐」）',
    );
  }
  if (notes.length === 0) {
    notes.push('送料率不足时按同比例折算');
  }
  recommendNote.value = `建议后满足度：${parts.join(' · ')}（${notes.join('；')}）`;
}

// 送货星球在推荐之后仍可修改。这里**不清** recommendApplied：那等于把推荐当成用户
// 手工调整的方案，旧等级会直接导出。改为保留来源星球，由 recommendationStale 拦住导出，
// 直到用户重新推荐，或手动调整任意等级（那样才算转成手工方案）。
// 注记会随目的地失效，清掉避免误导；原因由 exportBlockedHint 说明。
watch(destination, () => {
  if (recommendApplied.value && effectiveTargetPlanet() !== recommendPlanet.value) {
    recommendNote.value = '';
  }
});

onUnmounted(() => {
  disposed.value = true;
  // 作废还在跑的读取链：WAR 返回后如果只判断 reloadSeq / metadataPlanet，
  // 面板已经关掉了仍会去开 PLI 隐藏窗口，白占窗口队列、拖慢别的操作。
  reloadSeq++;
});
</script>

<template>
  <div :class="$style.root" data-govh-build>
    <!-- 快照读取失败时，建造页原来只显示「正在读取现有基建等级…」，用户看不出是读失败了。
         错误条与重试入口放在这里，和补给页那一处共用同一条 error。 -->
    <div v-if="snapshotError" :class="$style.snapshotError" data-govh-build-error>
      <span>{{ snapshotError }}</span>
      <PrunButton dark :disabled="snapshotLoading" @click="emit('refresh')">
        {{ snapshotLoading ? '读取中…' : '重试' }}
      </PrunButton>
    </div>
    <div :class="$style.lead">
      默认按「政府当前等级 → 目标等级」算增量；切到「0 级起」就是规划一座全新星球。
      行星项目一次性建造，基础设施建筑与仓库逐级累加，价格来自本地订单簿。
    </div>

    <div :class="$style.topBar">
      <Active label="管理的政府">
        <select
          :value="government"
          :class="$style.governmentSelect"
          data-govh-build-government
          @change="emit('update:government', ($event.target as HTMLSelectElement).value)">
          <option value="" disabled>{{ governmentPlaceholder ?? '选择我管理的政府' }}</option>
          <!-- 正在输自定义编码时，父组件给的是哨兵值，选项列表里没有它，下拉框会空着。
               补一条同值选项让框里始终有字（编码还没落定时显示「未填」）。 -->
          <option v-if="government === CUSTOM_PLANET" :value="CUSTOM_PLANET">
            自定义编码…（未指定）
          </option>
          <option v-for="option in governments ?? []" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
      </Active>
      <Active label="起点">
        <div :class="$style.modeGroup">
          <PrunButton
            :primary="fromCurrent"
            :dark="!fromCurrent"
            inline
            data-govh-build-from-current
            @click="fromCurrent = true"
            >当前等级 {{ selectedPlanet }}</PrunButton
          >
          <PrunButton
            :primary="!fromCurrent"
            :dark="fromCurrent"
            inline
            data-govh-build-from-zero
            @click="fromCurrent = false"
            >0 级起</PrunButton
          >
        </div>
      </Active>
    </div>

    <SectionHeader>行星项目</SectionHeader>
    <div :class="$style.projects">
      <div
        v-for="project in PLANETARY_PROJECTS"
        :key="project.id"
        v-floating-tip="
          projectStatus(project.id) === 'built' ? '该星球已建成，无需采购' : undefined
        "
        :class="$style.projectWrap">
        <button
          type="button"
          :class="[
            $style.projectCard,
            selectedProjects.has(project.id) && $style.projectActive,
            projectStatus(project.id) === 'built' && $style.projectBuilt,
          ]"
          :disabled="projectStatus(project.id) === 'built'"
          :data-govh-build-project="project.id"
          @click="toggleProject(project.id)">
          <span :class="$style.projectName">{{ project.name }}</span>
          <span :class="$style.projectMeta">
            <span :class="$style.projectCode">{{ project.code }}</span>
            <span
              :class="[
                $style.projectStatus,
                projectStatus(project.id) === 'built' && $style.statusBuilt,
                projectStatus(project.id) === 'missing' && $style.statusMissing,
              ]"
              :data-govh-build-status="project.id">
              {{ statusLabel(project.id) }}
            </span>
          </span>
        </button>
      </div>
    </div>

    <div :class="$style.columns">
      <div :class="[$style.column, $style.columnLeft]">
        <div :class="$style.sectionBar">
          <SectionHeader
            >基础设施建筑与仓库（{{ fromCurrent ? '当前等级起' : '0 级起' }}）</SectionHeader
          >
          <PrunButton
            :primary="recommendApplied && !recommendationStale"
            :dark="!recommendApplied || recommendationStale"
            :disabled="pricesSettling"
            :class="recommendApplied && !recommendationStale && $style.recommendOn"
            data-govh-build-recommend
            :data-govh-build-recommended="recommendApplied ? '1' : '0'"
            @click="applyRecommend">
            {{ pricesSettling ? '读取报价中…' : '按人口与满足度推荐' }}
          </PrunButton>
        </div>
        <div v-if="recommendNote" :class="$style.recommendNote">{{ recommendNote }}</div>
        <div v-if="priceDriftAfterRecommend" :class="$style.recommendNote">
          报价在推荐之后有更新（部分市场的更低价是排完才到的），排序可能已经变了——建议重新点「推荐」。
        </div>

        <table :class="[$style.table, $style.compact]">
          <thead>
            <tr>
              <th>建筑</th>
              <th>每级提供</th>
              <th :class="$style.num">当前</th>
              <th :class="$style.num">目标</th>
              <th :class="$style.num">差额</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="group in buildingGroups" :key="group.need">
              <tr :class="$style.groupRow" :data-govh-build-group="group.need">
                <td colspan="5">{{ group.label }}</td>
              </tr>
              <tr v-for="building in group.buildings" :key="building.code">
                <td>{{ building.code }} · {{ building.name }}</td>
                <td :class="$style.hintCell">{{ needSummary(building.code) }}</td>
                <td :class="$style.num">{{ startLevels[building.code] }}</td>
                <td :class="$style.num">
                  <input
                    v-model.lazy="levels[building.code]"
                    type="number"
                    min="0"
                    :max="BUILDING_MAX_LEVEL"
                    :class="$style.levelInput"
                    :data-govh-build-level="building.code"
                    @change="onManualLevelChange" />
                </td>
                <td :class="$style.num">
                  {{
                    Math.max(0, (levels[building.code] ?? 0) - (startLevels[building.code] ?? 0))
                  }}
                </td>
              </tr>
            </template>

            <tr :class="$style.groupRow"><td colspan="5">仓库</td></tr>
            <tr>
              <td>WAR · 仓库</td>
              <td :class="$style.hintCell">
                可租单元 · 每单元 {{ WAREHOUSE_CAPACITY_PER_LEVEL }} t / m³
                <template v-if="warehouseReading"> · 读取中…</template>
                <template v-else-if="fromCurrent && warehouseFailed"> · 读取失败</template>
              </td>
              <td :class="$style.num" data-govh-build-warehouse-start>
                {{ fromCurrent ? (warehouseStart ?? '—') : 0 }}
              </td>
              <td :class="$style.num">
                <input
                  v-model.lazy="warehouseLevel"
                  type="number"
                  min="0"
                  :max="WAREHOUSE_MAX_LEVEL"
                  :class="$style.levelInput"
                  data-govh-build-warehouse
                  @change="onManualLevelChange" />
              </td>
              <td :class="$style.num">
                {{
                  warehouseOriginUnknown ? '—' : Math.max(0, warehouseLevel - warehouseStartLevel)
                }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div :class="[$style.column, $style.columnRight]">
        <SectionHeader>物料清单</SectionHeader>
        <div :class="$style.toolbar">
          <Active label="送货星球" :class="$style.planetField">
            <TextInput
              v-model="destination"
              :class="$style.planetInput"
              placeholder="留空则不指定"
              data-govh-build-planet />
          </Active>
          <div :class="$style.actionBar">
            <PrunButton primary @click="refreshPrices">更新价格</PrunButton>
            <PrunButton dark @click="resetAll">清空</PrunButton>
            <PrunButton
              primary
              :disabled="isEmpty || exportBlocked"
              data-govh-build-cbuy
              @click="openCbuy">
              CBUY 比价
            </PrunButton>
          </div>
        </div>

        <div v-if="exportBlocked" :class="$style.warn" data-govh-build-pending>
          <span>{{ exportBlockedHint }}</span>
          <PrunButton
            v-if="exportCanRetry"
            dark
            inline
            :disabled="warehouseReading || snapshotLoading"
            @click="emit('refresh')">
            重试读取
          </PrunButton>
        </div>

        <div v-if="isEmpty" :class="$style.empty">
          选择行星项目、或把某个建筑 / 仓库的目标等级调到 0 以上，右侧物料清单会自动算出。
        </div>
        <div v-else :class="$style.tableWrap">
          <table :class="[$style.table, $style.compact]">
            <thead>
              <tr>
                <th>物料</th>
                <th :class="$style.num">数量</th>
                <th :class="$style.num">单价</th>
                <th :class="$style.num">小计</th>
                <th :class="$style.num">重量t</th>
                <th :class="$style.num">体积m³</th>
                <th>市场</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.ticker" :data-govh-build-row="row.ticker">
                <td :class="$style.materialCol">
                  <div :class="$style.materialCell">
                    <MaterialIcon :ticker="row.ticker" size="inline-table" />
                  </div>
                </td>
                <td :class="$style.num">{{ fixed0(row.amount) }}</td>
                <td :class="$style.num">
                  {{ row.price === undefined ? '—' : formatCurrency(row.price) }}
                </td>
                <td :class="$style.num">
                  {{ row.price === undefined ? '—' : formatCurrency(row.subtotal) }}
                </td>
                <td :class="$style.num">{{ fixed2(row.weight) }}</td>
                <td :class="$style.num">{{ fixed2(row.volume) }}</td>
                <td>{{ row.exchange }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr :class="$style.totalRow">
                <td>
                  合计（{{ rows.length }} 种）
                  <!-- 有物料没有买价时，这个合计只统计有报价的部分，必须标出来，
                       否则会被当成「全部材料的采购成本」。 -->
                  <span
                    v-if="pricedCount > 0 && pricedCount < rows.length"
                    :class="$style.totalNote">
                    已报价小计 · {{ rows.length - pricedCount }} 种缺价
                  </span>
                </td>
                <td :class="$style.num" />
                <td :class="$style.num" />
                <td :class="$style.num" data-govh-build-total>
                  {{ pricedCount === 0 ? '—' : formatCurrency(totalCost) }}
                </td>
                <td :class="$style.num">{{ fixed2(totalWeight) }}</td>
                <td :class="$style.num">{{ fixed2(totalVolume) }}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>

    <div :class="$style.note">
      建筑每级成本 = round(基准 × 1.15^(等级−1)) 逐级累加，等级上限 {{ BUILDING_MAX_LEVEL }}；
      仓库按每级倍数 {{ '1/1/1/2/2/3…' }} 累加，上限 {{ WAREHOUSE_MAX_LEVEL }} 级。 价格口径与 BPC /
      CBUY 相同（四个玩家市场的最低有量买价，1:1 不换算汇率）。
    </div>
    <div v-if="info" :class="$style.info">{{ info }}</div>
  </div>
</template>

<style module>
.root {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding: 0.25rem 0.5rem;
  /* 全页字号统一放大 1 号：其余元素都用 em 相对这里，改一处整页跟着变。 */
  font-size: calc(0.92em + 1px);
}

.lead {
  opacity: 0.75;
}

.topBar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.75rem;
}

.governmentSelect {
  min-width: 14em;
}

.modeGroup {
  display: flex;
  gap: 4px;
}

/* 标题行右侧放推荐按钮：SectionHeader 本身是块级标签，包一层 flex 让按钮贴右。 */
/* 建筑与仓库 / 物料清单左右两栏：窄窗口自动上下堆叠（wrap），不硬挤。 */
.columns {
  display: flex;
  flex-wrap: wrap;
  /* 两栏等高：分界线（右栏 border-left）要贯穿整栏，用 flex-start 时线只到右栏
     自己内容的底部，看起来是半截线。 */
  align-items: stretch;
  gap: 0.75rem;
  /* 供下面的 @container 使用：只有两栏真并排时才画分界线，堆叠时不画。 */
  container-type: inline-size;
}

/* 错误条不是 .columns 的子节点，不能写进容器查询里：容器查询只对容器的后代生效，
   写在里面会导致窄面板下这条提示完全没有样式。 */
.snapshotError {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px;
  border: 1px solid rgba(217, 83, 79, 0.45);
  border-left-width: 3px;
  border-radius: 2px;
  background: rgba(217, 83, 79, 0.08);
  color: rgb(217, 83, 79);
  font-size: 11px;
}

.snapshotError span {
  flex: 1;
  min-width: 0;
}

/* 两栏分界：原来只有 12px gap，窗口一宽看不出边界。
   不用渐变背景——主题引擎会把 background-image 里的颜色洗成 rgba(209,209,209,.45)，
   在浅底上等于隐形；border 走的是另一条重写路径，落成 rgba(187,187,187,.42)（与
   REPD 分界线同款，肉眼可辨）。阈值 740px：.column 是 flex-basis 360 + gap 12，
   并排至少要 732px，堆叠时不画线。 */
@container (min-width: 740px) {
  .columnRight {
    border-left: 1px solid var(--rp-cc-border-strong, rgba(90, 110, 128, 0.45));
    padding-left: 8px;
  }
}

.column {
  display: flex;
  flex: 1 1 360px;
  flex-direction: column;
  gap: 0.35rem;
  min-width: 0;
}

.columnLeft {
  flex-grow: 1.05;
}

.columnRight {
  flex-grow: 1;
}

/* 两栏并排后表格要更紧：左右各缩 2px 内边距，数字列不换行。 */
.compact td,
.compact th {
  padding: 1px 4px;
}

.sectionBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.recommendNote {
  font-size: 1em;
  opacity: 0.7;
}

/* 已应用推荐：按钮文字加下划线并保持（参考游戏里 link 类按钮的选中样式）。 */
.recommendOn {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.projects {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 0.35rem;
}

.projectWrap {
  display: flex;
}

.projectCard {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  padding: 0.35rem 0.45rem;
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 3px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.projectActive {
  background-image: linear-gradient(rgba(47, 110, 168, 0.22), rgba(47, 110, 168, 0.22));
  border-color: #2f6ea8;
}

/* 已建成：图标与文字压暗、不能点，避免误以为还要买材料。 */
.projectBuilt {
  opacity: 0.5;
  cursor: default;
}

.projectName {
  font-weight: 600;
}

.projectMeta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.92em;
  opacity: 0.75;
}

.projectCode {
  opacity: 0.9;
}

.projectStatus {
  border-radius: 2px;
  padding: 0 4px;
  font-size: 0.95em;
}

.statusBuilt {
  background-image: linear-gradient(rgba(90, 169, 230, 0.3), rgba(90, 169, 230, 0.3));
}

.statusMissing {
  opacity: 0.7;
}

.materialCol {
  min-width: 7em;
}

.materialCell {
  display: flex;
  align-items: center;
  gap: 6px;
}

.levelInput {
  width: 3em;
  text-align: right;
}

/* 游戏的焦点样式是 4px 阴影 + 2px outline，比输入框本身高出一圈，会溢到上下相邻行。
   单元格在表格里的绘制顺序靠后，聚焦的那一格会被下一行（或上一行的底色）盖掉一截
   ——同一需求组里排在中间的行最明显。把聚焦的单元格抬到上一层即可。 */
.table td:focus-within {
  position: relative;
  z-index: 1;
}

.toolbar {
  display: flex;
  /* 用 baseline 而不是 flex-end：输入框和按钮都是 19px 高，但 flex-end 对齐的是
     整个「标签 + 输入框」字段的底边，按钮会低 3px（实测）。baseline 直接把按钮
     文字基线对到输入框文字基线上，两行字才在同一水平线。 */
  align-items: baseline;
  gap: 0.5rem;
  flex-wrap: wrap;
}

/* 「送货星球」这一行很容易挤：标签 + 输入框 + 三个按钮。输入框改成可伸缩字段，
   给按钮组让位，能一行就一行。 */
.planetField {
  /* 「送货星球」字段吃掉剩余宽度，按 150px 起算且不允许再往下压，避免被按钮挤成窄条。 */
  flex: 1 1 150px;
  min-width: 150px;
}

/* 游戏表单的 label 是固定 140px 宽（FormComponent 的栅格对齐用），在工具栏这一行里
   它一个人就吃掉大半宽度，右栏 360px 时输入框只剩 10px。这里改成随文字宽度。 */
.planetField label {
  width: auto;
  min-width: 0;
  flex: 0 0 auto;
  white-space: nowrap;
}

.planetField input {
  width: 100%;
  min-width: 0;
}

/* 按钮组永远不压缩、不换行：宁可整组落到下一行，也不能被挤扁。
   不再用 margin-left:auto 顶到右边——那个 auto 会吃掉剩余空间，把输入框挤没；
   改成让左边的字段 flex-grow 撑开，按钮自然被推到行尾。 */
.actionBar {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex: 0 0 auto;
  flex-wrap: nowrap;
}

.actionBar :global(button) {
  flex: 0 0 auto;
  white-space: nowrap;
}

.planetInput {
  width: 100%;
}

.tableWrap {
  overflow-x: auto;
}

.table {
  width: 100%;
  border-collapse: collapse;
}

.table th,
.table td {
  padding: 1px 6px;
  white-space: nowrap;
  text-align: left;
}

.table .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.table th {
  border-bottom: 1px solid rgba(128, 128, 128, 0.45);
  font-weight: 600;
}

/* 大类分组行：跨列、加淡底，把 14 座建筑切成 5 段。
   底色仍用 background-image（主题引擎只改写 background-color）。 */
.groupRow td {
  padding-top: 6px;
  padding-bottom: 2px;
  font-weight: 600;
  background-image: linear-gradient(rgba(128, 128, 128, 0.16), rgba(128, 128, 128, 0.16));
}

.hintCell {
  font-size: 1em;
  opacity: 0.65;
}

.totalRow td {
  border-top: 1px solid rgba(128, 128, 128, 0.45);
  font-weight: 600;
}

.empty {
  opacity: 0.7;
  padding: 0.35rem 0;
}

.note {
  font-size: 0.92em;
  opacity: 0.6;
}

.info {
  font-size: 0.92em;
  opacity: 0.75;
}

/* 「当前等级还没读到 → 不能按当前等级起导出」的提示，比普通说明更该被看到。 */
.warn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0.2rem 0;
  font-size: 1em;
  color: #d8a13a;
}

.warn span {
  flex: 1;
  min-width: 0;
}
</style>
