<script setup lang="ts">
import BaseAlias from '@src/components/BaseAlias.vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import MaterialPurchaseTable from '@src/components/MaterialPurchaseTable.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import PrunButton from '@src/components/PrunButton.vue';
import PrunLink from '@src/components/PrunLink.vue';
import Tooltip from '@src/components/Tooltip.vue';
import { setRepairQuote } from '@src/features/XIT/CART/repair-quote';
import { repairBuildingsByType } from '@src/features/basic/bra-repair-execute';
import {
  calculateBillAtOffset,
  calculateRepairBoard,
  getRepairBoardSettings,
  isOptimalDataReady,
  repairStatus,
} from '@src/features/XIT/REPD/entries';
import type {
  RepairBoardBase,
  RepairBoardStatus,
  RepairBoardType,
} from '@src/features/XIT/REPD/entries';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { userData } from '@src/store/user-data';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { timestampEachMinute } from '@src/utils/dayjs';
import { fixed0, fixed1, formatCurrency, percent1 } from '@src/utils/format';
import { sumBy } from '@src/utils/sum-by';

const $style = useCssModule();

// 维修设置原本在 XIT SET → 维修，现搬到本看板左侧总览上方，改完即刻重算看板。
// 迁移已为存量用户回填，这里再兜一次底，避免控件拿到 undefined。
userData.settings.repairBoard ??= {
  useOptimal: true,
  targetDays: 90,
  dueSoonDays: 7,
  arrivalDays: 0,
  subtractStore: true,
};

const board = userData.settings.repairBoard;

const settings = computed(() => getRepairBoardSettings());

const bases = computed(() => calculateRepairBoard(timestampEachMinute.value));

// 最优维修数据依赖价格、产线、劳动力；且最优算法在劳动力数据还没加载时会先按
// 0 成本算出一个结果，单看 targetPending 会过早认为就绪。等所有基地的这三类数据
// 都到齐，且所有建筑类型都算出最优后，再按 dueIn 排序一次；加载期间保持首屏顺序。
const allOptimalDataReady = computed(() => {
  const list = bases.value;
  if (list === undefined || !settings.value.useOptimal) {
    return true;
  }
  return list.every(
    base => isOptimalDataReady(base.siteId) && base.types.every(type => !type.targetPending),
  );
});
let frozenBaseOrder: string[] | undefined;

const orderedBases = computed<RepairBoardBase[] | undefined>(() => {
  const list = bases.value;
  if (list === undefined) {
    return undefined;
  }
  if (allOptimalDataReady.value) {
    frozenBaseOrder = undefined;
    return list;
  }
  if (frozenBaseOrder === undefined && list.length > 0) {
    frozenBaseOrder = list.map(base => base.siteId);
  }
  const byId = new Map(list.map(base => [base.siteId, base] as const));
  const ordered = (frozenBaseOrder ?? []).flatMap(id => {
    const base = byId.get(id);
    return base === undefined ? [] : [base];
  });
  const orderedIds = new Set(ordered.map(base => base.siteId));
  return [...ordered, ...list.filter(base => !orderedIds.has(base.siteId))];
});

type FilterKey = 'all' | 'overdue' | 'soon' | 'later';
const filter = ref<FilterKey>('all');

// 当前查看哪个基地 + 每个基地勾了哪些维修类型：存进**账号设置**（和上面的维修设置同一处），
// 不用 useTileState——磁贴状态在关掉磁贴时会被游戏连 state 一起删掉（tileRemoved →
// removeTileState），关窗重开其实保不住；维修方案通常隔一段时间才执行，必须跨窗口保留。
userData.settings.repairPlan ??= {};
const savedSelections = userData.settings.repairPlan;
const selectedSiteId = computed<string | undefined>({
  get: () => userData.settings.repairSite || undefined,
  set: value => {
    userData.settings.repairSite = value ?? '';
  },
});

// 默认选中第一个（最紧急）基地，打开即可看到明细。
const selected = computed<RepairBoardBase | undefined>(() => {
  const list = orderedBases.value;
  if (list === undefined || list.length === 0) {
    return undefined;
  }
  return list.find(x => x.siteId === selectedSiteId.value) ?? list[0];
});

const counts = computed(() => {
  const list = bases.value ?? [];
  return {
    overdue: list.filter(x => x.status === 'overdue').length,
    soon: list.filter(x => x.status === 'soon').length,
    later: list.filter(x => x.status === 'later').length,
  };
});

const statCards = computed(() => [
  { key: 'overdue' as FilterKey, label: '逾期', count: counts.value.overdue, tone: $style.red },
  {
    key: 'soon' as FilterKey,
    label: `即将（${settings.value.dueSoonDays} 天）`,
    count: counts.value.soon,
    tone: $style.amber,
  },
  { key: 'later' as FilterKey, label: '正常', count: counts.value.later, tone: $style.green },
]);

// 选中卡片的配色：边框 + 铺底都用内阴影，颜色写 inline（样式表里的会被主题降饱和）。
const statActiveStyle = {
  boxShadow: 'inset 0 0 0 1px #5aa9e6, inset 0 0 0 9999px rgba(90, 169, 230, 0.2)',
  webkitTextFillColor: 'var(--rp-skin-ink, inherit)',
} as const;

function toggleFilter(key: FilterKey) {
  filter.value = filter.value === key ? 'all' : key;
}

const filteredBases = computed(() => {
  const list = orderedBases.value ?? [];
  return filter.value === 'all' ? list : list.filter(x => x.status === filter.value);
});

// unknown（最优还没算出来）不计入「到期」统计，避免数据刚加载时数字乱跳。
const dueBases = computed(() =>
  (bases.value ?? []).filter(x => x.status === 'overdue' || x.status === 'soon'),
);
// 最优还没算出来的站数：> 0 时列表上方显示一条「计算中」提示，
// 否则玩家看到一片「—」会以为功能坏了。
const pendingCount = computed(() => (bases.value ?? []).filter(x => x.status === 'unknown').length);
const dueCost = computed(() => sumBy(dueBases.value, x => x.billCost ?? 0) ?? 0);
const dueWeight = computed(() => dueBases.value.reduce((sum, x) => sum + x.loadWeight, 0));
const dueVolume = computed(() => dueBases.value.reduce((sum, x) => sum + x.loadVolume, 0));
const totalWaiting = computed(() => sumBy(bases.value ?? [], x => x.waitingPerDay ?? 0) ?? 0);

// 三色沿用游戏自身的补给/维护状态色。游戏表格的 td 背景对本组件的 class 优先级更高，
// 这里直接走内联样式，保证颜色一定压得住。
const STATUS_COLORS: Record<RepairBoardStatus, string> = {
  overdue: 'rgba(217, 83, 79, 0.3)',
  soon: 'rgba(247, 166, 0, 0.3)',
  later: 'rgba(92, 184, 92, 0.3)',
  // 最优还没算出来：不上色，避免看着像正常或逾期
  unknown: 'rgba(0, 0, 0, 0)',
};

// 错过最优、但还有次优时点时的配色：整行暖黄。
// 背景色不能直接写 background-color：主题引擎会按角色降饱和，浅色主题下橙色会被
// 洗成灰白（实测 0.22 橙 → 0.15 灰）。改用内阴影铺满单元格，它不参与降饱和。
const ALT_FILL = 'rgba(240, 173, 78, 0.18)';
const altRowStyle = { '--rp-alt-fill': ALT_FILL };

function statusStyle(status: RepairBoardStatus, alt = false) {
  if (alt) {
    // 整行已经用暖黄标出来了，天数保持正常字体——不再加粗、不换颜色。
    return undefined;
  }
  return status === 'overdue'
    ? { backgroundColor: STATUS_COLORS.overdue, color: '#d9534f', fontWeight: 'bold' }
    : { backgroundColor: STATUS_COLORS[status] };
}

/**
 * 目标的来源名称：非盈利兜底、手动固定与经济最优是三种不同口径，提示里不能
 * 一律叫「最优」——否则净收益 ≤ 0 时的 90 天兜底会被读成算出来的最优日。
 * 目标列与剩余/逾期提示共用这一个口径，避免两处说法打架。
 */
function targetName(target: {
  targetDay: number;
  targetIsOptimal: boolean;
  targetNonProfit: boolean;
}) {
  if (target.targetNonProfit) {
    return `兜底 ${fixed0(target.targetDay)} 天`;
  }
  if (!target.targetIsOptimal) {
    return `固定 ${fixed0(target.targetDay)} 天`;
  }
  return `最优 ${fixed0(target.targetDay)} 天`;
}

/**
 * 「最优」列的目标值文案，只给数字；兜底仍标出来，去掉浮窗后必须靠文案区分。
 */
function targetLabel(target: {
  targetDay: number;
  targetPending: boolean;
  targetNonProfit: boolean;
}) {
  if (target.targetPending) {
    return '—';
  }
  return target.targetNonProfit ? `${fixed0(target.targetDay)}（兜底）` : fixed0(target.targetDay);
}

// 剩余列气泡的常驻读屏文本 id 前缀。多个 XIT REPD 磁贴同时开着时 id 不能撞，
// 否则 aria-describedby 会指到别的窗口节点上。
const REMAINING_TIP_ID_PREFIX = `rp-repd-remaining-${Math.random().toString(36).slice(2, 8)}`;

/**
 * 剩余天数文本：只给数字，不加「（次优）」字样。
 * 按次优显示的语义由 remainingTip 的悬浮说明承担——列宽紧张，文字前缀会把
 * 数字挤到看不见，而且「次优」两个字每行都重复，扫读时反而是噪音。
 */
function remainingLabel(dueIn: number, altDueIn?: number) {
  if (altDueIn !== undefined) {
    return String(Math.floor(altDueIn));
  }
  return String(Math.floor(dueIn));
}

/**
 * 剩余列的悬浮说明：把「最优 / 次优 / 当前年龄」摆在一起，讲清这个数字怎么来的。
 *
 * 列里只显示纯数字，所以「这次是按次优算的」「次优已经过了」都必须靠这里说清：
 * - 按次优显示：`按次优：距 60 天还有 13 天`
 * - 次优也过了：`次优 36 天（已过）· 已超过最优 17 天`
 */
function remainingTip(type: RepairBoardType): string | undefined {
  if (type.targetPending || !Number.isFinite(type.dueIn)) {
    return undefined;
  }
  const age = `当前年龄 ${fixed1(type.ageDays)} 天`;
  const target = targetName(type);
  if (type.altActive && type.altDueIn !== undefined && type.altTargetDay !== undefined) {
    return [
      `按次优计算：距 ${fixed0(type.altTargetDay)} 天还有 ${Math.floor(type.altDueIn)} 天`,
      `${target}已过`,
      age,
    ].join(' · ');
  }
  if (type.altTargetDay !== undefined && type.dueIn < 0) {
    return [
      `次优 ${fixed0(type.altTargetDay)} 天（已过）`,
      `已超过${target} ${Math.floor(-type.dueIn)} 天`,
      age,
    ].join(' · ');
  }
  if (type.dueIn < 0) {
    return [`已超过${target} ${Math.floor(-type.dueIn)} 天`, age].join(' · ');
  }
  return [`距${target}还有 ${Math.floor(type.dueIn)} 天`, age].join(' · ');
}

function formatCost(value?: number) {
  return value === undefined ? '--' : formatCurrency(value);
}

// 明细里的「整站目标」是整站统一口径（所有类型一起修的 sweep），
// 与左侧列表行内的「最优 / 剩余」不同——后者取最早到期那一类。
function targetText(base: RepairBoardBase) {
  if (base.siteTargetPending) {
    return '—（数据计算中）';
  }
  return base.siteTargetIsOptimal
    ? `${fixed0(base.siteTargetDay)}（最优）`
    : `${fixed0(base.siteTargetDay)}（固定）`;
}

function typeStatus(type: RepairBoardType) {
  return repairStatus(type.dueIn, settings.value.dueSoonDays);
}

/**
 * 左侧基地行的剩余列悬浮说明。基地级只保留「最早到期那一类」的结果，
 * 拿不到次优目标日，所以只说清当前这个数字是按哪条口径算的。
 */
function baseTip(base: RepairBoardBase): string | undefined {
  // 基地行的数字取「最早到期那一类」的 dueIn，就绪状态自然也看代表类型：
  // 整站目标算不出（siteTargetPending）不代表代表类型没数据——非盈利兜底就是
  // 整站 undefined、代表类型有 90 天。用整站状态会把已显示的数值说明吞掉。
  if (base.targetPending || !Number.isFinite(base.dueIn)) {
    return undefined;
  }
  const head = base.altActive
    ? `按次优计算：还有 ${Math.floor(base.altDueIn ?? 0)} 天`
    : base.dueIn < 0
      ? `已超过目标 ${Math.floor(-base.dueIn)} 天`
      : `距目标还有 ${Math.floor(base.dueIn)} 天`;
  return `${head} · 取最早到期的建筑类型`;
}

// ── 明细勾选：只把勾中的建筑类型计入购物清单 ────────────────────────────
// 默认勾「逾期 + 即将到期」的类型（与左侧三色判定同一口径），未到期的不选。
// 勾选按基地分键持久化：维修方案通常要隔一段时间才执行（等船、等材料），关窗重开
// 就清空等于每次都要重勾。第一次看某个基地时仍按默认口径勾，之后以你改的为准。
const selectedTypes = ref<Set<string>>(new Set());
const repairing = ref(false);
const repairMessage = ref<string | undefined>(undefined);

// 已勾选类型涉及多少栋（维修是按栋执行，按钮上只显示类型数，气泡里给出栋数）
const selectedBuildingCount = computed(() => {
  const base = selected.value;
  if (!base) {
    return 0;
  }
  return base.types
    .filter(type => selectedTypes.value.has(type.ticker))
    .reduce((sum, type) => sum + type.count, 0);
});

const repairLabel = computed(() => {
  if (repairing.value) {
    return '维修中…';
  }
  const count = selectedTypes.value.size;
  return count === 0 ? '开始维修' : `开始维修 · ${count} 类`;
});

const repairHint = computed(() => {
  const count = selectedTypes.value.size;
  if (count === 0) {
    return '先在上方明细里勾选要维修的建筑类型';
  }
  return `对勾选的 ${count} 类共 ${selectedBuildingCount.value} 栋建筑逐栋维修`;
});

function defaultSelectedTypes(base: RepairBoardBase | undefined): Set<string> {
  if (!base) {
    return new Set();
  }
  return new Set(
    base.types
      .filter(type => {
        const status = repairStatus(type.dueIn, settings.value.dueSoonDays);
        return status === 'overdue' || status === 'soon';
      })
      .map(type => type.ticker),
  );
}

watch(
  () => selected.value?.siteId,
  siteId => {
    const base = selected.value;
    // 切换基地后，上一次维修的反馈文案不再适用，清空避免误导。
    repairMessage.value = undefined;
    if (!base || siteId === undefined) {
      selectedTypes.value = new Set();
      return;
    }
    const stored = savedSelections[siteId];
    // 有记录就一律照用，**不拿「和默认值是否相等」去删**：默认值本身是暂定的——
    // 价格 / 生产数据未就绪时 entries.ts 会把 dueIn 记成 Infinity，默认勾选变空集，
    // 于是玩家手动「全部取消」留下的 `[]` 会被当成冗余删掉，数据就绪后又自动勾回来。
    // persistSelection() 只记手动改动，所以这里存的每一条都是明确的意图。
    // 旧版 REPP 也用过 settings.repairPlan 这个键，读回来的不一定是数组：
    // 不是数组就当没记录，别在 .filter 上炸掉整个看板。
    if (!Array.isArray(stored)) {
      selectedTypes.value = defaultSelectedTypes(base);
      return;
    }
    // 存的是上次勾过的类型代码：基地可能新增了类型、也可能某种已拆掉，只保留当前
    // 明细里仍然存在的，避免购物清单里出现点不到的行。
    const known = new Set(base.types.map(type => type.ticker));
    selectedTypes.value = new Set(stored.filter(ticker => known.has(ticker)));
  },
  { immediate: true },
);

// 只记「用户手动改过的」勾选：打开面板自动套默认值不写盘，否则每个看过的基地都会
// 留下一条记录，等于把默认值固化成用户选择（新到期类型不再自动勾上）。
function persistSelection() {
  const siteId = selected.value?.siteId;
  if (siteId === undefined) {
    return;
  }
  savedSelections[siteId] = [...selectedTypes.value].sort();
}

// 同一基地可能同时开着两个 XIT REPD（独立窗口 + FB 面板内嵌）：勾选是各磁贴的本地
// 副本，只有写进 userData 的那份是共享的。一个磁贴改了勾选，另一个若还拿着旧副本，
// 下次它写盘就会把别人刚勾上的类型整组覆盖掉（A 勾了 SE，B 再勾一样东西，SE 就没了）。
// 这里盯住共享记录本身，外部改动一进来就同步到本磁贴；自己写盘时值相同，不会来回抖。
watch(
  () => (selected.value?.siteId === undefined ? undefined : savedSelections[selected.value.siteId]),
  stored => {
    const base = selected.value;
    // 旧版 REPP 也用过 settings.repairPlan，值可能是对象而不是数组。这里同样要
    // 兜底：切到那台基地时监听源变成非数组，直接 .filter 会抛 TypeError。
    if (!base || !Array.isArray(stored)) {
      return;
    }
    const known = new Set(base.types.map(type => type.ticker));
    const next = new Set(stored.filter(ticker => known.has(ticker)));
    const same =
      next.size === selectedTypes.value.size &&
      [...next].every(ticker => selectedTypes.value.has(ticker));
    if (same) {
      return;
    }
    selectedTypes.value = next;
  },
  { deep: true },
);

function isTypeSelected(ticker: string) {
  return selectedTypes.value.has(ticker);
}

function toggleType(ticker: string) {
  const next = new Set(selectedTypes.value);
  if (next.has(ticker)) {
    next.delete(ticker);
  } else {
    next.add(ticker);
  }
  selectedTypes.value = next;
  persistSelection();
}

const allTypesSelected = computed(
  () =>
    !!selected.value &&
    selected.value.types.length > 0 &&
    selected.value.types.every(type => selectedTypes.value.has(type.ticker)),
);

function toggleAllTypes() {
  if (!selected.value) {
    return;
  }
  selectedTypes.value = allTypesSelected.value
    ? new Set()
    : new Set(selected.value.types.map(type => type.ticker));
  persistSelection();
}

const selectedRowStyle = { backgroundColor: 'rgba(255, 255, 255, 0.12)' };
// 首列的蓝色标记与「次优」黄底要叠在一起：普通选中行的 --rp-alt-fill 未定义，
// 落到 transparent，外观不变；次优选中行则是蓝条 + 暖黄底。
const selectedAccentStyle = {
  boxShadow: 'inset 3px 0 0 #5aa9e6, inset 0 0 0 9999px var(--rp-alt-fill, transparent)',
};

// 行底色：选中态与「次优」黄底可以同时存在——只选一个的话，选中的次优行会丢掉
// 黄色提示（单基地时默认就是选中，等于永远看不到）。蓝条仍在首列单独画。
function rowStyleFor(base: RepairBoardBase) {
  // 与模板原来的判定保持一致：selected 在 selectedSiteId 失效时会回退到第一行。
  const isSelected = base.siteId === selected.value?.siteId;
  if (isSelected) {
    return base.altActive ? { ...selectedRowStyle, '--rp-alt-fill': ALT_FILL } : selectedRowStyle;
  }
  return base.altActive ? altRowStyle : undefined;
}

// ── 偏移天数：按「飞船 N 天后抵达」实时重算重量 / 体积 / 费用 ──
// 这一行是「飞船抵达」的唯一入口（原左栏设置项已删）：点哪档就写回设置，
// 看板顶部的到期费用、购物清单、缺料表都按同一档重算。
const offsetOptions = [0, 1, 2, 3, 5, 7];

// 偏移说明的完整正文。Tooltip 的浮层是「首次显示时才创建」的 body 节点，
// 直接给 aria-describedby 指向浮层 id，在未悬停前指向的是空节点；
// 这里另放一个常驻的视觉隐藏文本，读屏聚焦时能把整段读完。
const OFFSET_TIP_TEXT =
  '账单按飞船哪天抵达计算：今天直接取游戏给的维修材料，+1 天起按建筑老化公式估算。点哪档，看板费用与下方清单都按这档重算。';
const OFFSET_TIP_ID = `rp-repd-offset-tip-${Math.random().toString(36).slice(2, 8)}`;
// 直接读写持久化设置，而不是各磁贴各存一份 ref：同一账户同时开两个 XIT REPD 时，
// 在 A 里改偏移，B 的明细与比价报价也要跟着变——否则 B 会用新的 arrivalDays 算基准、
// 却拿旧偏移算材料清单，预算自相矛盾。
const offsetDays = computed({
  get: () => board.arrivalDays,
  set: (days: number) => {
    board.arrivalDays = days;
  },
});

// 选中态的实心块用内联样式给：主题引擎会把样式表里的 color 统一改成排版墨色、
// 把带色背景/边框按「背景」「边框」角色降饱和，纯 CSS 的选中块在自定义主题下
// 只剩 1.1~1.2 的底色差。内联样式不参与那趟重写，这一块在深浅两种底上都能看清。
const offsetActiveStyle = {
  backgroundColor: '#2f6ea8',
  // 悬停时 .offsetBtn:hover 会被主题引擎改写成 !important 的近透明背景，压过内联
  // backgroundColor，选中块瞬间变浅、白字看不清（浅色主题尤甚）。背景图不在那条
  // 规则里，用同色渐变把选中块钉住。
  backgroundImage: 'linear-gradient(#2f6ea8, #2f6ea8)',
  borderColor: '#8fc4ea',
  color: '#ffffff',
  // 主题引擎会用 `button { color: ink !important }` 之类的通用规则把字色改成
  // 排版墨色（深色主题下是浅灰、浅色主题下是深灰），压过内联 color。
  // -webkit-text-fill-color 的优先级高于 color，且主题没有覆盖它，用它锁白字。
  WebkitTextFillColor: '#ffffff',
};

const offsetBill = computed(() => {
  const base = selected.value;
  if (!base) {
    return undefined;
  }
  return calculateBillAtOffset(
    base.siteId,
    offsetDays.value,
    settings.value.subtractStore,
    timestampEachMinute.value,
    selectedTypes.value,
  );
});

const todayBill = computed(() => {
  const base = selected.value;
  if (!base) {
    return undefined;
  }
  return calculateBillAtOffset(
    base.siteId,
    0,
    settings.value.subtractStore,
    timestampEachMinute.value,
    selectedTypes.value,
  );
});

const offsetDelta = computed(() => {
  const at = offsetBill.value?.cost;
  const today = todayBill.value?.cost;
  return at === undefined || today === undefined ? undefined : at - today;
});

// 「比价」与「ACT」共用的完整维修账单：当前勾选建筑类型 + 当前抵达偏移，
// 未扣任何库存（第三个参数 false）。两条链路必须读同一份数据，
// 否则 REPD 直接 ACT 与「比价 → CBUY → ACT」会算出不同的数量与金额。
// 库存抵扣（基地仓库 + 交易所仓库）统一由下游 CBUY / 生成 ACT 对话框负责，
// 避免两处各扣一遍。
const currentBill = computed(() => {
  const base = selected.value;
  if (!base) {
    return undefined;
  }
  return calculateBillAtOffset(
    base.siteId,
    offsetDays.value,
    false,
    timestampEachMinute.value,
    selectedTypes.value,
  )?.load;
});

// 「比价购买」复用 XIT BURN 的 XIT CBUY 入口：把当前勾选类型的完整维修账单
// 交给 CBUY 的临时清单模式，再开窗做四交易所实时盘口比价。
// 同样不扣库存，抵扣与 MTRA 转移量由 CBUY 统一算。
// 清单一路走模块内存，不读写 XIT CART 购物车，不新增任何外部价格源。
function onCompare() {
  const base = selected.value;
  if (!base) {
    return;
  }
  const load = currentBill.value;
  if (!load || load.length === 0) {
    return;
  }
  setRepairQuote({
    siteId: base.siteId,
    naturalId: base.naturalId,
    items: load.map(x => ({
      ticker: x.material.ticker,
      name: x.material.ticker,
      amount: x.amount,
    })),
  });
  showBuffer('XIT CBUY REPD');
}

// ── 一键维修已选类型：复用 BRA 的逐栋维修执行，作用于明细里勾选的类型 ──
// 按钮固定在购物清单上方、高度恒定，不随勾选 / 反馈变化把购物清单挤下去。
async function onRepairSelected() {
  const base = selected.value;
  if (!base || repairing.value || selectedTypes.value.size === 0) {
    return;
  }
  repairing.value = true;
  repairMessage.value = undefined;
  try {
    const result = await repairBuildingsByType(base.siteId, selectedTypes.value);
    repairMessage.value = result.message;
  } finally {
    repairing.value = false;
  }
}

// 维修前的仓库材料校验：算出勾选类型的完整维修账单（不扣库存），与基地仓库现有库存比对。
// 充足则提示绿色「仓库充足」；有缺口则列出缺料（提示先走「比价购买」补货）。
// 这层只是提示——真正执行时仍由游戏原生维修按钮的 disabled 状态决定每栋能否修，
// 缺料的栋会被游戏跳过，不会卡死或报错。
const baseInventory = computed<Record<string, number>>(() => {
  const base = selected.value;
  const inv: Record<string, number> = {};
  if (!base) {
    return inv;
  }
  for (const store of storagesStore.all.value ?? []) {
    if (store.addressableId !== base.siteId) {
      continue;
    }
    for (const item of store.items) {
      if (item.type !== 'INVENTORY' || !item.quantity) {
        continue;
      }
      const ticker = item.quantity.material?.ticker;
      if (ticker) {
        inv[ticker] = (inv[ticker] ?? 0) + item.quantity.amount;
      }
    }
  }
  return inv;
});

// 维修材料清单（外显）：勾选类型的完整维修账单（不扣库存）逐材料列出
// 需求总量、基地仓库现有量、缺口。缺口 > 0 黄色、否则绿色；按缺口从大到小排序。
const repairMaterials = computed<{ ticker: string; need: number; have: number; missing: number }[]>(
  () => {
    const base = selected.value;
    if (!base || selectedTypes.value.size === 0) {
      return [];
    }
    const full = calculateBillAtOffset(
      base.siteId,
      offsetDays.value,
      false,
      timestampEachMinute.value,
      selectedTypes.value,
    );
    if (!full) {
      return [];
    }
    const inv = baseInventory.value;
    return full.load
      .map(x => {
        const have = inv[x.material.ticker] ?? 0;
        return {
          ticker: x.material.ticker,
          need: x.amount,
          have,
          missing: Math.max(0, x.amount - have),
        };
      })
      .sort((a, b) =>
        b.missing - a.missing !== 0 ? b.missing - a.missing : a.ticker.localeCompare(b.ticker),
      );
  },
);
</script>

<template>
  <LoadingSpinner v-if="bases === undefined" />
  <div v-else-if="bases.length === 0" :class="$style.empty">没有可维修的基地建筑。</div>
  <div v-else :class="$style.layout" :data-rp-repd-ready="allOptimalDataReady ? '1' : '0'">
    <div :class="$style.overview">
      <!-- 维修设置（原 XIT SET → 维修）：独立成栏，置于左侧总览最上方。 -->
      <div :class="$style.settings" data-rp-repd-settings>
        <div :class="$style.panelTitle">维修设置</div>
        <div :class="$style.settingsRows">
          <div :class="$style.settingItem">
            <span :class="$style.settingLabel">目标维修日</span>
            <Tooltip
              position="bottom"
              tooltip="开启后，每个基地的目标维修日由插件按整站收益与维修成本算出（与 FLEET 维修列同一套算法）；关闭则统一使用下面的固定天数。游戏里没有 plan 概念，这是 PRUNplanner 最优间隔的替代口径。" />
            <RadioItem v-model="board.useOptimal" horizontal>按插件算出的最优间隔</RadioItem>
          </div>
          <div :class="$style.settingItem">
            <span :class="$style.settingLabel">固定天数</span>
            <Tooltip
              position="bottom"
              tooltip="关闭最优间隔时使用。填多少天，就把「上次维修后第几天该修」当作目标，到期即变红。" />
            <NumberInput v-model="board.targetDays" />
          </div>
          <div :class="$style.settingItem">
            <span :class="$style.settingLabel">即将到期阈值</span>
            <Tooltip
              position="bottom"
              tooltip="距离目标日还剩这么多天及以内时，状态标为「即将到期」（黄）。" />
            <NumberInput v-model="board.dueSoonDays" />
          </div>
          <div :class="$style.settingItem">
            <span :class="$style.settingLabel">库存抵扣</span>
            <Tooltip
              position="bottom"
              tooltip="开启后，购物清单只列基地现成库存之外还缺的数量；关闭则列出完整账单。" />
            <RadioItem v-model="board.subtractStore" horizontal>扣掉基地现成库存</RadioItem>
          </div>
        </div>
      </div>
      <div :class="$style.stats">
        <button
          v-for="card in statCards"
          :key="card.key"
          type="button"
          :class="[$style.statCard, filter === card.key && $style.statCardActive]"
          :style="filter === card.key ? statActiveStyle : undefined"
          @click="toggleFilter(card.key)">
          <span :class="$style.statLabel">{{ card.label }}</span>
          <span :class="[$style.statValue, card.count > 0 && card.tone]">{{ card.count }}</span>
        </button>
        <div :class="$style.statBox">
          <span :class="$style.statLabel">到期费用</span>
          <span :class="$style.statValue">{{ formatCost(dueCost) }}</span>
          <span :class="$style.statNote">
            {{ fixed0(dueWeight) }}t · {{ fixed0(dueVolume) }}m³ · {{ dueBases.length }} 站
          </span>
        </div>
        <div :class="$style.statBox">
          <span :class="$style.statLabel">每日等待</span>
          <span :class="[$style.statValue, $style.amber]">{{ formatCost(totalWaiting) }}</span>
          <span :class="$style.statNote">每多等一天多出的维修材料</span>
        </div>
      </div>
      <div v-if="pendingCount > 0" :class="$style.loadingHint" data-rp-repd-loading>
        <span :class="$style.loadingDot"></span>
        <span>
          正在计算最优维修间隔（等待价格 / 生产数据）——显示「—」的行算好后会自动补上，不用重开窗口
        </span>
        <span :class="$style.loadingCount">{{ pendingCount }} 站</span>
      </div>
      <div :class="$style.listScroll">
        <table :class="$style.compact">
          <thead>
            <tr>
              <th>基地</th>
              <th :class="$style.numeric">最优</th>
              <th :class="$style.numeric">剩余</th>
              <th :class="$style.numeric">状况</th>
              <th :class="$style.numeric">费用</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="base in filteredBases"
              :key="base.siteId"
              :style="rowStyleFor(base)"
              @click="selectedSiteId = base.siteId">
              <td :style="base.siteId === selected?.siteId ? selectedAccentStyle : undefined">
                <PrunLink inline :command="`BRA ${base.naturalId}`">
                  {{ base.naturalId }}
                </PrunLink>
                <BaseAlias :site-id="base.siteId" />
              </td>
              <td :class="$style.numeric">{{ targetLabel(base) }}</td>
              <td :class="$style.numeric" :style="statusStyle(base.status, base.altActive)">
                <Tooltip
                  v-if="baseTip(base)"
                  position="top"
                  no-icon
                  :max-width="240"
                  :aria-describedby="`${REMAINING_TIP_ID_PREFIX}-base-${base.siteId}`"
                  :tooltip="baseTip(base)">
                  <span
                    :id="`${REMAINING_TIP_ID_PREFIX}-base-${base.siteId}`"
                    :class="$style.srOnly">
                    {{ baseTip(base) }}
                  </span>
                  {{ base.targetPending ? '—' : remainingLabel(base.dueIn, base.altDueIn) }}
                </Tooltip>
                <template v-else>
                  {{ base.targetPending ? '—' : remainingLabel(base.dueIn, base.altDueIn) }}
                </template>
              </td>
              <td :class="$style.numeric">{{ percent1(base.condition) }}</td>
              <td :class="$style.numeric">{{ formatCost(base.billCost) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    <div :class="$style.side">
      <div v-if="selected" :class="[$style.panel, $style.detail]">
        <div :class="$style.panelTitle">
          明细 ·
          <PrunLink inline :command="`BRA ${selected.naturalId}`">
            {{ selected.naturalId }}
          </PrunLink>
          <BaseAlias :site-id="selected.siteId" />
        </div>
        <div :class="$style.meta">
          整站目标 {{ targetText(selected) }} · 最老 {{ fixed1(selected.ageDays) }} 天 ·
          {{ selected.buildingCount }} 栋 / {{ selected.typeCount }} 类
        </div>
        <div :class="$style.detailBody">
          <table :class="$style.compact" data-rp-repd-detail>
            <thead>
              <tr>
                <th :class="$style.checkCol">
                  <Tooltip
                    position="top"
                    no-icon
                    :tooltip="allTypesSelected ? '清空选择' : '全选本基地类型'">
                    <input
                      type="checkbox"
                      :checked="allTypesSelected"
                      :aria-label="allTypesSelected ? '清空本基地类型选择' : '全选本基地类型'"
                      @change="toggleAllTypes" />
                  </Tooltip>
                </th>
                <th>类型</th>
                <th :class="$style.numeric">
                  <Tooltip
                    position="top"
                    no-icon
                    :max-width="240"
                    tooltip="每种建筑类型各自算出的最优维修间隔；算不出时用维修设置里的固定天数">
                    最优
                  </Tooltip>
                </th>
                <th :class="$style.numeric">数量</th>
                <th :class="$style.numeric">
                  <Tooltip
                    position="top"
                    no-icon
                    :max-width="240"
                    tooltip="该类型中最老那一栋的状况（0~100%），决定产线当前的实际产能">
                    状况
                  </Tooltip>
                </th>
                <th :class="$style.numeric">年龄</th>
                <th :class="$style.numeric">剩余</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="type in selected.types"
                :key="type.ticker"
                :data-repd-type="type.ticker"
                :style="type.altActive ? altRowStyle : undefined">
                <td :class="$style.checkCol">
                  <input
                    type="checkbox"
                    :checked="isTypeSelected(type.ticker)"
                    :aria-label="`选择 ${type.ticker}`"
                    @change="toggleType(type.ticker)" />
                </td>
                <td>{{ type.ticker }}</td>
                <td :class="$style.numeric">{{ targetLabel(type) }}</td>
                <td :class="$style.numeric">{{ type.count }}</td>
                <td :class="$style.numeric">{{ percent1(type.condition) }}</td>
                <td :class="$style.numeric">{{ fixed1(type.ageDays) }}</td>
                <td :class="$style.numeric" :style="statusStyle(typeStatus(type), type.altActive)">
                  <Tooltip
                    v-if="remainingTip(type)"
                    position="top"
                    no-icon
                    :max-width="240"
                    :aria-describedby="`${REMAINING_TIP_ID_PREFIX}-type-${selected.siteId}-${type.ticker}`"
                    :tooltip="remainingTip(type)">
                    <span
                      :id="`${REMAINING_TIP_ID_PREFIX}-type-${selected.siteId}-${type.ticker}`"
                      :class="$style.srOnly">
                      {{ remainingTip(type) }}
                    </span>
                    {{ type.targetPending ? '—' : remainingLabel(type.dueIn, type.altDueIn) }}
                  </Tooltip>
                  <template v-else>
                    {{ type.targetPending ? '—' : remainingLabel(type.dueIn, type.altDueIn) }}
                  </template>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div :class="$style.repairBar" data-rp-repd-repair>
          <!-- 气泡走 Tooltip 组件（body 级 fixed 浮层）：游戏原生 data-tooltip 是元素上的
               绝对定位伪元素，磁贴一窄就在右/下边缘被裁掉。 -->
          <Tooltip :tooltip="repairHint" position="top" no-icon :class="$style.repairTip">
            <PrunButton
              primary
              :class="$style.repairBtn"
              :disabled="!selectedTypes.size || repairing"
              data-rp-repd-repair-btn
              @click="onRepairSelected">
              {{ repairLabel }}
            </PrunButton>
          </Tooltip>
          <span :class="$style.repairMsg" data-rp-repd-repair-msg>{{ repairMessage }}</span>
        </div>
        <div :class="$style.repairTableWrap" data-rp-repd-matlist>
          <table :class="[$style.compact, $style.repairTable]">
            <thead>
              <tr>
                <th>材料</th>
                <th :class="$style.numeric">需求</th>
                <th :class="$style.numeric">现有</th>
                <th :class="$style.numeric">缺口</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="m in repairMaterials" :key="m.ticker">
                <td :class="$style.matTicker">{{ m.ticker }}</td>
                <td :class="$style.numeric">{{ fixed0(m.need) }}</td>
                <td :class="[$style.numeric, $style.matHave]">{{ fixed0(m.have) }}</td>
                <td :class="[$style.numeric, m.missing > 0 ? $style.matMiss : $style.matOk]">
                  {{ m.missing > 0 ? fixed0(m.missing) : '充足' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div :class="$style.bottomGroup" data-rp-repd-bottom>
          <div :class="$style.offsetRow">
            <span :class="$style.offsetLabel">偏移</span>
            <!-- 气泡挂在「偏移」二字上时没人知道这里能悬停，单独给个感叹号图标做触发点。 -->
            <!-- 触发点是个装饰性的感叹号（aria-hidden），所以 Tooltip 根元素要自带
                 可访问名称，否则键盘聚焦到这里时读屏只会说「可聚焦元素」。 -->
            <!-- Tooltip 的根是个可聚焦 span，隐式角色是 generic，generic 不允许用
                 aria-label 命名。这里显式给 role="img"，让 aria-label 能生效；
                 气泡正文仍由悬停 / 聚焦时的浮层提供。 -->
            <Tooltip
              :tooltip="OFFSET_TIP_TEXT"
              position="top"
              :max-width="300"
              role="img"
              aria-label="偏移说明：账单按飞船抵达日计算"
              :aria-describedby="OFFSET_TIP_ID"
              :class="$style.offsetLabelTip">
              <span :id="OFFSET_TIP_ID" :class="$style.srOnly">{{ OFFSET_TIP_TEXT }}</span>
              <span :class="$style.offsetHintIcon" aria-hidden="true">!</span>
            </Tooltip>
            <button
              v-for="day in offsetOptions"
              :key="day"
              type="button"
              :class="[$style.offsetBtn, offsetDays === day && $style.offsetActive]"
              :style="offsetDays === day ? offsetActiveStyle : undefined"
              @click="offsetDays = day">
              {{ day === 0 ? '今天' : `+${day}` }}
            </button>
            <span :class="$style.waitInline">
              等待 {{ formatCost(selected.waitingPerDay) }}/天 · 状况
              {{ percent1(selected.condition) }}
            </span>
          </div>
          <div :class="$style.meta">
            {{ offsetDays === 0 ? '今天抵达' : `+${offsetDays} 天后抵达` }} ·
            {{ fixed1(offsetBill?.weight ?? 0) }}t · {{ fixed1(offsetBill?.volume ?? 0) }}m³ ·
            {{ formatCost(offsetBill?.cost) }}
            <template v-if="offsetDelta !== undefined && offsetDelta !== 0">
              （<span :class="offsetDelta > 0 ? $style.amber : $style.green">
                {{ offsetDelta > 0 ? '+' : '' }}{{ formatCurrency(offsetDelta) }} </span
              >）
            </template>
          </div>
        </div>
      </div>
      <div v-if="selected" :class="[$style.panel, $style.cart]">
        <div :class="[$style.panelTitle, $style.cartTitle]">
          <span>购物清单 · {{ formatCost(offsetBill?.cost) }}</span>
          <div :class="$style.cartActions">
            <Tooltip
              tooltip="按已勾选类型的维修材料比价购买；自动扣除被维修基地仓库与所选交易所仓库的已有库存"
              position="top"
              no-icon
              :class="$style.repairTip">
              <PrunButton
                primary
                inline
                :disabled="!selectedTypes.size || !offsetBill?.load?.length"
                data-rp-repd-compare
                @click="onCompare"
                >比价购买</PrunButton
              >
            </Tooltip>
          </div>
        </div>
        <div :class="$style.meta">
          {{ offsetDays === 0 ? '今天抵达' : `+${offsetDays} 天后抵达` }}
          · {{ fixed1(offsetBill?.weight ?? 0) }}t ·
          {{ fixed1(offsetBill?.volume ?? 0) }}m³<template v-if="settings.subtractStore"
            >，已扣基地库存</template
          >
          · 已选 {{ selectedTypes.size }} 类
        </div>
        <div v-if="!selectedTypes.size" :class="$style.meta" data-rp-repd-empty>
          在上方明细最左侧勾选要修的建筑类型，购物清单会随之更新。
        </div>
        <MaterialPurchaseTable :materials="offsetBill?.load ?? []" />
      </div>
    </div>
  </div>
</template>

<style module>
.layout {
  display: flex;
  align-items: stretch;
  /* 窄窗口自动上下堆叠（参照 XIT GOVH 的两栏）：两栏 min-width 之和 + gap 撑不下时
     右栏就落到左栏下方，各自保留内部滚动。宽窗行为不变（仍是一条线里的两栏）。 */
  flex-wrap: wrap;
  gap: 0.5rem;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  padding: 0.125rem 0.25rem;
  /* 供下面 @container 用：堆叠时不画竖线，改成两栏之间的横线。 */
  container-type: inline-size;
  /* 堆叠（单栏）时两栏按内容高度排下来会超出窗口，靠这里滚动；
     宽窗下两栏正好铺满，不会出现滚动条。 */
  overflow-y: auto;
  /* REPD 整体字号过小：根上比游戏原生基准 +2px。用 1em（= 继承来的基准）
     而不是写死 14px，换主题 / 换游戏字号时仍能稳定「加 2 个字号」。
     组件内其余 6 处 font-size 都是 em，会跟着一起等比放大。 */
  font-size: calc(1em + 2px);
}

/* 游戏原生 table / 单元格可能自带固定字号，逐层继承回根上的新基准，
   避免只有卡片文字变大、表格里仍旧是原字号。 */
.layout :global(table),
.layout :global(thead),
.layout :global(tbody),
.layout :global(tr),
.layout :global(th),
.layout :global(td) {
  font-size: inherit;
}

.overview {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  gap: 0.25rem;
  /* 320 + 右栏 300 + gap 8 = 628：容器窄于这个值就换行堆叠。 */
  min-width: 320px;
  min-height: 0;
}

/* ── 维修设置栏（原 XIT SET → 维修）───────────────────────────────────
   独立成栏放在左栏最上方，横向自适应换行，尽量少占列表高度。
   字号略收一档，避免把 5 个选项挤成 4~5 行。 */
.settings {
  flex: 0 0 auto;
  font-size: 1em;
  border: 1px solid #2b485a;
  border-radius: 3px;
}

.settingsRows {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 10px;
  padding: 3px 4px;
}

.settingItem {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.settingLabel {
  flex: 0 0 auto;
  color: #8a9aa8;
  white-space: nowrap;
}

/* 游戏原生 input/select 默认 175px，会把 5 个选项挤成一人一行。
   这里只在本设置栏内收窄，不影响看板其它地方与其它命令窗口。 */
.settings :global(input),
.settings :global(select) {
  box-sizing: border-box;
  min-width: 0;
  width: 64px;
}

.settings :global(select) {
  width: 116px;
}

.side {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  gap: 0.5rem;
  min-width: 300px;
  min-height: 0;
  /* 两栏分界：原来只靠 .layout 的 8px gap 留白，窗口一宽就看不出边界。
     中性灰细线不参与主题配色改写，深浅主题都成立；.layout 是 stretch，
     这条线自然贯穿整栏高度。 */
  border-left: 1px solid var(--rp-cc-border-strong, rgba(90, 110, 128, 0.45));
}

/* 堆叠成单栏时：
   1) 竖线改成上下分界（横线）；
   2) 两块按内容自然高度（不设 max-height）——之前按 50% 卡高度，右栏里的
      「明细」先占满，「购物清单」是 flex: 1 1 0 + min-height: 0，被压成 0 高，
      整张表直接不见；
   3) 购物清单改成不伸缩，保证它按自身内容占高；
   4) 溢出交给 .layout 的 overflow-y 滚动，两栏内容都能滚到。
   阈值 628 = 左栏 min-width 320 + 右栏 300 + gap 8，与上面的换行点一致。 */
@container (max-width: 627px) {
  .overview,
  .side {
    max-height: none;
  }

  .side .cart {
    flex: 0 0 auto;
  }

  .side {
    border-left: 0;
    border-top: 1px solid var(--rp-cc-border-strong, rgba(90, 110, 128, 0.45));
    padding-top: 0.375rem;
  }
}

/* ── 统计条 ── */
.stats {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: 0.25rem;
}

.statCard {
  display: grid;
  min-width: 64px;
  padding: 2px 8px;
  /* button 默认不继承父级字体；不补的话会回落到游戏按钮的小字号，
   * 导致卡片标签/数值比 .layout 的 13px 基准小一档。 */
  font: inherit;
  text-align: left;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 3px;
  cursor: pointer;
}

.statCard:hover {
  background-color: rgba(255, 255, 255, 0.06);
}

/* 选中态：主题引擎会把**样式表里**的带色背景 / 边框 / 阴影颜色降饱和
   （实测浅色主题下 #5aa9e6 被改成 rgb(169,190,205)），所以真正的配色走下面
   statActiveStyle 的内联样式——内联颜色不会被改写。这里只留字重。 */
.statCardActive {
  font-weight: 600;
}

.statBox {
  display: grid;
  padding: 2px 8px;
  border-left: 1px solid #2b485a;
}

.statLabel {
  font-size: 1em;
  color: #8a9aa8;
  white-space: nowrap;
}

.statValue {
  font-size: 1.15em;
  font-weight: bold;
  font-variant-numeric: tabular-nums;
}

.statNote {
  font-size: 1em;
  color: #8a9aa8;
  white-space: nowrap;
}

/* 阈值状态色：逾期红 / 即将到期橙 / 正常绿。走皮肤 token（每套主题各给自己的
   强调色），字面色值会被引擎按皮肤色相重映射成淡色，浅底上看不出差别（R45）。 */
.red {
  color: var(--rp-skin-danger, #9c3b3b);
}

.amber {
  color: var(--rp-skin-warning, #c2410c);
}

.green {
  color: var(--rp-skin-success, #2f6b48);
}

/* ── 列表 ── */
.listScroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

/* 数据未就绪时的提示条：一眼看出「在算」而不是「算坏了」 */
.loadingHint {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  padding: 4px 8px;
  font-size: 1em;
  color: #e0a83a;
  background: rgba(247, 166, 0, 0.12);
  border-top: 1px solid rgba(247, 166, 0, 0.3);
  border-bottom: 1px solid rgba(247, 166, 0, 0.3);
}

.loadingDot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: rpRepdPulse 1s ease-in-out infinite;
}

.loadingCount {
  margin-left: auto;
  opacity: 0.85;
  white-space: nowrap;
}

@keyframes rpRepdPulse {
  0%,
  100% {
    opacity: 0.2;
  }
  50% {
    opacity: 1;
  }
}

.panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: auto;
}

.detail {
  flex: 0 0 auto;
}

.cart {
  flex: 1 1 0;
  margin-top: 0.5rem;
  border-top: 1px solid #2b485a;
  padding-top: 0.25rem;
}

.panelTitle {
  padding: 2px 4px;
  font-weight: bold;
  white-space: nowrap;
  border-bottom: 1px solid #2b485a;
}

.cartTitle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.meta {
  padding: 1px 4px;
  color: #8a9aa8;
  font-size: 1em;
  white-space: nowrap;
}

/* 偏移天数选择 */
.offsetRow {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 2px 4px;
}

.offsetLabelTip {
  display: inline-flex;
  flex: 0 0 auto;
  cursor: help;
}

.offsetLabel {
  flex: 0 0 auto;
  font-size: 1em;
  color: #8a9aa8;
  margin-right: 2px;
  white-space: nowrap;
}

/* 提示图标：圈起来的感叹号，和「维修设置」那几行的 ⓘ 同一尺寸口径。 */
/* 只给读屏用的文本：不占布局、不进可视区。 */
.srOnly {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

.offsetHintIcon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border: 1px solid #8a9aa8;
  border-radius: 50%;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  color: #8a9aa8;
}

/* 「等待」合并到偏移行右侧：向左自动撑开，与偏移按钮拉开间距。 */
.waitInline {
  margin-left: auto;
  padding-left: 8px;
  font-size: 1em;
  color: #8a9aa8;
  white-space: nowrap;
}

.offsetBtn {
  flex: 0 0 auto;
  padding: 0 6px;
  font-size: 1em;
  line-height: 18px;
  white-space: nowrap;
  color: #bbbbbb;
  background: transparent;
  border: 1px solid #2b485a;
  border-radius: 3px;
  cursor: pointer;
}

.offsetBtn:hover {
  background-color: rgba(255, 255, 255, 0.08);
}

/* 颜色全部由 offsetActiveStyle 内联给出（见 script），这里只管排版：
   样式表里一旦写了 background/color，主题引擎会生成 !important 覆盖把它洗淡。 */
.offsetActive {
  font-weight: 700;
}

/* 表格统一铺满所属面板，三个模块的表格宽度因此一致。 */
.compact,
.cart :global(table) {
  width: 100%;
  table-layout: auto;
}

.compact :global(th),
.compact :global(td) {
  padding: 0 4px;
  line-height: 1.35;
  white-space: nowrap;
}

/* 「次优」行的整行底色：内阴影铺满每个单元格，--rp-alt-fill 只在那一行设置。
   用阴影而不是 background-color，是因为主题引擎会把带色背景降饱和洗淡。 */
.compact :global(td) {
  box-shadow: inset 0 0 0 9999px var(--rp-alt-fill, transparent);
}

.numeric {
  text-align: right;
}

/* 明细最左侧的维修勾选列：只占一个复选框宽，表头那个用于全选 / 清空。 */
.checkCol {
  width: 20px;
  text-align: center;
}

.checkCol :global(input[type='checkbox']) {
  margin: 0;
  vertical-align: middle;
  cursor: pointer;
}

/* 购物清单标题右侧的「比价购买」，紧贴标题、同一行。 */
.cartActions {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 4px;
}

/* 明细表体固定 5 行高（表头 + 5 行数据），多出来的类型在框内滚动。 */
.detailBody {
  height: 110px;
  overflow: auto;
}

.detailBody :global(thead th) {
  position: sticky;
  top: 0;
  z-index: 1;
  background-color: #23282b;
}

.repairBar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  padding: 2px 4px;
}

.repairBar :global(button) {
  font-size: 14px;
}

/* 主操作按钮：游戏 primary（实心蓝）而不是 dark inline——后者与旁边的
   说明文字同一观感，看不出是能点的执行按钮。给一个最小宽度和字重，
   勾选变化时按钮不会跟着文字长度左右跳动。 */
.repairBtn {
  flex: 0 0 auto;
  min-width: 132px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

/* Tooltip 组件的容器是 inline-block 的 span，这里让它按 flex 子项参与行内布局。 */
.repairTip {
  display: inline-flex;
  flex: 0 0 auto;
}

.repairMsg {
  flex: 1 1 0;
  min-width: 0;
  font-size: 1em;
  color: #8a9aa8;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 缺料表格：逐材料明细行（材料/需求/现有/缺口）。宽度随窗体流体变化
   （100% 填满面板，材料列吸收剩余空间）；高度固定预留区 84~168px，
   多材料在框内滚动，不与下方信息组抢高度。 */
.repairTableWrap {
  flex: 0 0 auto;
  width: 100%;
  box-sizing: border-box;
  min-height: 84px;
  max-height: 168px;
  overflow: auto;
  padding: 0 4px 2px;
  font-size: 1em;
}

.repairTable {
  width: 100%;
  table-layout: auto;
}

.repairTable :global(td),
.repairTable :global(th) {
  font-variant-numeric: tabular-nums;
}

.matTicker {
  color: #c9d4dd;
  font-weight: bold;
  width: 100%;
}

.matHave {
  color: #8a9aa8;
}

.matMiss {
  color: #f7a600;
}

.matOk {
  color: #5cb85c;
}

/* 偏移行 + 今天抵达 + 下方购物清单：一个信息组，整体下移约 2 行、
   顶边框标记组起点，组内的偏移/今天抵达与购物清单一起随布局下移。 */
.bottomGroup {
  flex: 0 0 auto;
  margin-top: 2.5em;
  padding-top: 2px;
  border-top: 1px solid #2b485a;
}

.empty {
  padding: 0.5rem;
  color: #8a9aa8;
}
</style>
