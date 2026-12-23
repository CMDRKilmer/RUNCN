<script setup lang="ts">
import { useId } from 'vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import SearchInput from '@src/components/forms/SearchInput.vue';
import PrunLink from '@src/components/PrunLink.vue';
import { cxStore } from '@src/infrastructure/fio/cx';
import { blueprintsStore } from '@src/infrastructure/prun-api/data/blueprints';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { getMaterialName } from '@src/infrastructure/prun-ui/i18n';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { fixed0, fixed2 } from '@src/utils/format';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import PrunButton from '@src/components/PrunButton.vue';
import BpcTabs from './BpcTabs.vue';
import { userData } from '@src/store/user-data';
import { getWarehouseName } from '@src/features/XIT/CART/cart-utils';
import { configurableValue } from '@src/features/XIT/ACT/shared-types';
import { getTileState } from '@src/store/user-data-tiles';
import {
  collectBlueprintNeeds,
  computeComponents,
  computeTotals,
  diffBlueprintNeeds,
  getBpcEmptyMessage,
  type BpcExchange,
} from './bp-utils';
import {
  applyCxDeduction,
  collectCxInventories,
  collectCxTransfers,
  deductCxInventory,
  isCxInventoryReady,
  type CxTransferRequest,
} from './bp-inventory';

const domIdPrefix = useId();
const search = ref('');
type BpcMode = 'purchase' | 'upgrade';
const mode = ref<BpcMode>('purchase');
const isUpgrade = computed(() => mode.value === 'upgrade');
const modeTabs: { id: BpcMode; label: string }[] = [
  { id: 'purchase', label: '造船采购' },
  { id: 'upgrade', label: '升级采购' },
];

// 蓝图列表按名称排序。访问 blueprintsStore.all 会触发一次 BLU 缓冲窗请求
// （request-hooks 内部有 singleBufferRequest 守卫，只开一次）。
// 与 BLU 的隐藏清单联动：在 BLU「指令」列隐藏过的蓝图（存 naturalId 或 id）
// 造船采购「蓝图」和升级采购「新蓝图」下拉默认不再出现；升级采购「现有舰船」刻意保留已隐藏蓝图的舰船。
// BLU 右上角开关打开「显示隐藏蓝图」时这里也恢复完整列表。
const hiddenBlueprints = computed(() => new Set(userData.settings.hiddenBlueprints ?? []));
const showHiddenBlueprints = computed(() => userData.settings.showHiddenBlueprints ?? false);
const allBlueprints = computed(() =>
  (blueprintsStore.all.value ?? [])
    .slice()
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '')),
);
const blueprints = computed(() =>
  allBlueprints.value.filter(
    bp =>
      showHiddenBlueprints.value ||
      (!hiddenBlueprints.value.has(bp.naturalId) && !hiddenBlueprints.value.has(bp.id)),
  ),
);
const allBlueprintsByNaturalId = computed(
  () => new Map(allBlueprints.value.map(bp => [bp.naturalId, bp])),
);
const blueprintOptions = computed(() =>
  blueprints.value.map(bp => ({
    label: `${bp.name?.trim() || '未命名'} (${bp.naturalId})`,
    value: bp.naturalId,
  })),
);

function blueprintDisplayName(blueprint: PrunApi.Blueprint | undefined): string {
  return blueprint?.name?.trim() || '未命名';
}

const selectedBlueprintId = ref('');
const originShipId = ref('');
let lastOriginBlueprintId = '';
const targetBlueprintId = ref('');
const selectedTickers = ref<Set<string>>(new Set());

const shipsFetched = computed(() => shipsStore.fetched.value);
const originShipOptions = computed(() =>
  (shipsStore.all.value ?? [])
    .map(ship => {
      const blueprint = allBlueprintsByNaturalId.value.get(ship.blueprintNaturalId);
      const blueprintName = blueprint ? blueprintDisplayName(blueprint) : '未知蓝图';
      const trimmedName = ship.name?.trim();
      const displayName =
        trimmedName && trimmedName !== ship.registration
          ? `${trimmedName} (${ship.registration})`
          : ship.registration;
      return {
        value: ship.id,
        blueprintNaturalId: ship.blueprintNaturalId,
        label: `${displayName} · ${blueprintName}`,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label)),
);

const selectedOriginShip = computed(() =>
  originShipOptions.value.find(ship => ship.value === originShipId.value),
);

// 现有舰船列出全部本地舰船（含停靠与航行中）；目标蓝图选择仍受 BLU 隐藏设置约束。
// 先于 blueprints 的 immediate watch 执行，避免挂载时目标蓝图误默认成现有舰船自身蓝图。
watch(
  originShipOptions,
  options => {
    const current = options.find(ship => ship.value === originShipId.value);
    if (current !== undefined) {
      lastOriginBlueprintId = current.blueprintNaturalId;
      return;
    }
    const match =
      (lastOriginBlueprintId
        ? options.find(ship => ship.blueprintNaturalId === lastOriginBlueprintId)
        : undefined) ?? options[0];
    originShipId.value = match?.value ?? '';
    lastOriginBlueprintId = match?.blueprintNaturalId ?? '';
  },
  { immediate: true },
);
watch(originShipId, id => {
  const ship = originShipOptions.value.find(option => option.value === id);
  if (ship) {
    lastOriginBlueprintId = ship.blueprintNaturalId;
  }
});
watch(
  blueprints,
  list => {
    if (list.length === 0) {
      return;
    }
    if (!list.some(bp => bp.naturalId === selectedBlueprintId.value)) {
      selectedBlueprintId.value = list[0].naturalId;
    }
    if (!list.some(bp => bp.naturalId === targetBlueprintId.value)) {
      const currentOriginBlueprintId = selectedOriginShip.value?.blueprintNaturalId;
      targetBlueprintId.value =
        list.find(bp => bp.naturalId !== currentOriginBlueprintId)?.naturalId ?? list[0].naturalId;
    }
  },
  { immediate: true },
);

watch(
  [
    mode,
    selectedBlueprintId,
    () => selectedOriginShip.value?.blueprintNaturalId,
    targetBlueprintId,
  ],
  () => {
    selectedTickers.value = new Set();
  },
);

const selectedBlueprint = computed(() =>
  blueprints.value.find(bp => bp.naturalId === selectedBlueprintId.value),
);
const originBlueprint = computed(() => {
  const blueprintId = selectedOriginShip.value?.blueprintNaturalId;
  return blueprintId ? allBlueprintsByNaturalId.value.get(blueprintId) : undefined;
});
const targetBlueprint = computed(() =>
  blueprints.value.find(bp => bp.naturalId === targetBlueprintId.value),
);
const originDisplayName = computed(() => selectedOriginShip.value?.label ?? '未选择舰船');
const targetDisplayName = computed(() =>
  targetBlueprint.value !== undefined
    ? blueprintDisplayName(targetBlueprint.value)
    : '未选择新蓝图',
);
const actionBlueprint = computed(() =>
  isUpgrade.value ? targetBlueprint.value : selectedBlueprint.value,
);

// 硬编码 4 个玩家 CX 交易所（与 ARB 一致）。硬编码避免运行时依赖 exchangesStore
// 在不同游戏版本/账户状态下返回不同交易所列表（导致列数变化、列对齐错位）。
const exchanges: BpcExchange[] = [
  { code: 'AI1', currency: 'AIC' },
  { code: 'CI1', currency: 'CIS' },
  { code: 'IC1', currency: 'ICA' },
  { code: 'NC1', currency: 'NCC' },
];

const upgradeDiff = computed(() =>
  selectedOriginShip.value === undefined ||
  originBlueprint.value === undefined ||
  targetBlueprint.value === undefined
    ? []
    : diffBlueprintNeeds(originBlueprint.value, targetBlueprint.value),
);
const upgradeNeedByTicker = computed(() => new Map(upgradeDiff.value.map(x => [x.ticker, x])));
const needs = computed(() =>
  isUpgrade.value ? upgradeDiff.value : collectBlueprintNeeds(selectedBlueprint.value),
);

// CX 仓库库存抵扣：默认开启。汇总四家 CX 仓库后隐藏已完全满足的配件，
// 部分满足的配件按剩余量参与比价 / ACT / CONTGEN。
const deductInventory = ref(true);
const inventoryReady = computed(() => isCxInventoryReady());
const exchangeInventories = computed(() => collectCxInventories(exchanges.map(x => x.code)));
const deductionActive = computed(() => deductInventory.value && inventoryReady.value);
const deductions = computed(() => deductCxInventory(needs.value, exchangeInventories.value));
const effectiveNeeds = computed(() =>
  deductionActive.value ? applyCxDeduction(needs.value, deductions.value) : needs.value,
);
const components = computed(() => computeComponents(effectiveNeeds.value, exchanges));
const totals = computed(() => computeTotals(components.value, exchanges, selectedTickers.value));

// 库存变化可能让已选配件完全满足并消失；清掉这些勾选，
// 避免「已选 N 种」和「导入到 CONTGEN / 生成 ACT」引用了表格里不存在的行。
watch(components, list => {
  const visible = new Set(list.map(c => c.ticker));
  if ([...selectedTickers.value].some(ticker => !visible.has(ticker))) {
    selectedTickers.value = new Set([...selectedTickers.value].filter(t => visible.has(t)));
  }
});

const satisfiedCount = computed(() => {
  if (!deductionActive.value) {
    return 0;
  }
  return needs.value.filter(need => {
    const deduction = deductions.value.get(need.ticker);
    return deduction !== undefined && deduction.gross > 0 && deduction.remaining === 0;
  }).length;
});
const allCoveredByInventory = computed(
  () => deductionActive.value && needs.value.length > 0 && components.value.length === 0,
);

const noData = computed(() => !cxStore.fetched);
const noBlueprints = computed(() => blueprints.value.length === 0);

function toggleTicker(ticker: string) {
  const next = new Set(selectedTickers.value);
  if (next.has(ticker)) {
    next.delete(ticker);
  } else {
    next.add(ticker);
  }
  selectedTickers.value = next;
}

function toggleAll() {
  if (allSelected.value) {
    selectedTickers.value = new Set();
  } else {
    selectedTickers.value = new Set(components.value.map(c => c.ticker));
  }
}

const allSelected = computed(
  () =>
    components.value.length > 0 && components.value.every(c => selectedTickers.value.has(c.ticker)),
);
const partialSelected = computed(
  () => !allSelected.value && components.value.some(c => selectedTickers.value.has(c.ticker)),
);

// 已选配件（按 ticker 去重），按全市场最优交易所分组。
// 返回值：exchangeCode -> { ticker: amount }。
const selectedByExchange = computed(() => {
  const groups = new Map<string, Record<string, number>>();
  for (const c of components.value) {
    if (!selectedTickers.value.has(c.ticker) || c.bestExchange === undefined) {
      continue;
    }
    const bucket = groups.get(c.bestExchange) ?? {};
    bucket[c.ticker] = (bucket[c.ticker] ?? 0) + c.amount;
    groups.set(c.bestExchange, bucket);
  }
  return groups;
});

// ACT 生成选项。默认按各配件最优价混合采购；勾选「单市场购买」或点交易所卡片
// 后，整单统一从指定市场买（与 XIT CBUY 的卡片交互一致）。
const singleMarketMode = ref(false);
// '' = 用最优市场；指定交易所代码则强制用该市场，即使它不是最优（就近采购）。
const forcedExchange = ref('');
const transferToShip = ref(false);

const cheapestSingleExchange = computed(() => totals.value.cheapestSingle?.code);
const chosenSingleExchange = computed(() =>
  singleMarketMode.value ? forcedExchange.value || cheapestSingleExchange.value : undefined,
);

// 卡片右上角角标：最优市场标「最优」，其余标相对最优的价差（1:1 口径）；
// 没凑齐全部配件的市场总价不可比，改标缺报价数，避免负差价。
function exchangeBadge(et: (typeof totals.value.exchanges)[number]) {
  const best = totals.value.cheapestSingle;
  if (best && et.code === best.code) {
    return { text: '最优', kind: 'best' as const };
  }
  if (!et.complete) {
    return { text: `缺 ${et.missing} 种`, kind: 'warn' as const };
  }
  if (best) {
    return { text: `+${fixed0(et.total - best.total)}`, kind: 'diff' as const };
  }
  return undefined;
}

// 点击卡片选定该交易所；再点一次当前已选中的卡片则取消单市场，回到最优混合。
function pickExchange(code: string) {
  if (singleMarketMode.value && chosenSingleExchange.value === code) {
    singleMarketMode.value = false;
    forcedExchange.value = '';
    return;
  }
  singleMarketMode.value = true;
  forcedExchange.value = code;
}

// 按"单市场"或"混合最优"分组的 selectedByExchange。
// 单市场模式：所有配件统一从 chosenSingleExchange（卡片指定或最优）买。
// 混合模式（默认）：每个配件按各自最优交易所买。
const actGroups = computed(() => {
  if (singleMarketMode.value) {
    const code = chosenSingleExchange.value;
    if (!code) {
      return new Map<string, Record<string, number>>();
    }
    const bucket: Record<string, number> = {};
    for (const c of components.value) {
      if (!selectedTickers.value.has(c.ticker)) {
        continue;
      }
      bucket[c.ticker] = (bucket[c.ticker] ?? 0) + c.amount;
    }
    // 一个配件都没勾时不能返回「单市场 + 空清单」：Map.size 为 1 会让「生成 ACT」
    // 保持可点，生成出 materials 为空的包。
    return Object.keys(bucket).length === 0
      ? new Map<string, Record<string, number>>()
      : new Map([[code, bucket]]);
  }
  return selectedByExchange.value;
});

// 抵扣把整张表都满足时没有可采购的行；此时仍按库存生成只含 MTRA 的搬运包。
const transferRequests = computed<CxTransferRequest[]>(() => {
  if (!deductionActive.value) {
    return [];
  }
  const requests: CxTransferRequest[] = [];
  for (const [code, materials] of actGroups.value) {
    for (const [ticker, amount] of Object.entries(materials)) {
      requests.push({ ticker, remaining: amount, buyExchange: code });
    }
  }
  // 完全由库存满足的配件没有表格行、无法勾选，但它们的库存同样要搬到飞船 / 基地。
  for (const need of needs.value) {
    if (deductions.value.get(need.ticker)?.remaining === 0) {
      requests.push({ ticker: need.ticker, remaining: 0 });
    }
  }
  return requests;
});

const canGenerateActOptions = computed(
  () => actGroups.value.size > 0 || (allCoveredByInventory.value && transferToShip.value),
);

function generateAct() {
  const transferOnly = actGroups.value.size === 0;
  if (transferOnly && !canGenerateActOptions.value) {
    return;
  }
  const groups: UserData.MaterialGroupData[] = [];
  const actions: UserData.ActionData[] = [];
  for (const [exchangeCode, materials] of actGroups.value) {
    const groupName = `BPC_${exchangeCode}`;
    groups.push({ type: 'Manual', name: groupName, materials });
    actions.push({
      type: 'CX Buy',
      name: `Buy_${exchangeCode}`,
      group: groupName,
      exchange: exchangeCode,
      priceLimits: {},
      buyPartial: false,
      allowUnfilled: false,
      // 抵扣开启时组内已是扣掉四家 CX 仓库后的剩余量，再让 ACT 扣一次
      // useCXInv 会二次抵扣（与 cbuy-inventory.ts 的约定一致）。
      useCXInv: !deductionActive.value,
    });
  }
  // 抵扣只减少采购量，不会让料自己到飞船：转移组仍按完整需求生成，
  // 抵扣掉的库存从它所在的仓库搬，剩余采购量从购买市场搬（同 CART 的 _TRANSFER 组）。
  if (transferToShip.value) {
    const transferGroups = deductionActive.value
      ? collectCxTransfers(transferRequests.value, deductions.value)
      : actGroups.value;
    for (const [exchangeCode, materials] of transferGroups) {
      let groupName = `BPC_${exchangeCode}`;
      if (deductionActive.value) {
        groupName = `BPC_${exchangeCode}_TRANSFER`;
        groups.push({ type: 'Manual', name: groupName, materials });
      }
      actions.push({
        type: 'MTRA',
        name: `Transfer_${exchangeCode}`,
        group: groupName,
        origin: getWarehouseName(exchangeCode),
        dest: configurableValue,
      });
    }
  }
  // 包名用 blueprint.naturalId（必为 ASCII ID 如 BP-DHEZ-4037）做前缀，
  // 配合 blueprint.name 做完整可读名（如 "BP-DHEZ-4037 HWS Defense Missile Buy"）。
  // 这样既避开了 PrUn 对非 ASCII 参数解析失败的问题，
  // 又让 ACT 列表里包名可读。
  const bp = actionBlueprint.value;
  const bpId = bp?.naturalId ?? 'Blueprint';
  // 包名仅保留 ASCII 字母 / 数字 / hyphen（兼容 BP-DHEZ-4037 这类 naturalId）。
  // 中文 / 括号 / 引号 / & 等符号都会被 strip 掉，避免 PrUn XIT 参数解析失败。
  // 连续符号 / 空白折叠为单个空格，给后续命令名拼接留可读结构。
  const asciiName = (bp?.name ?? '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[^A-Za-z0-9-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 只有搬运（全部由库存满足）时用 Move 后缀，避免覆盖同蓝图的购买包。
  // 升级模式按目标蓝图命名，并与普通采购包区分。
  const suffix = isUpgrade.value
    ? transferOnly
      ? 'UpgradeMove'
      : 'Upgrade'
    : transferOnly
      ? 'Move'
      : 'Buy';
  const name = asciiName ? `${bpId} ${asciiName} ${suffix}` : `${bpId} ${suffix}`;
  const pkg: UserData.ActionPackageData = { global: { name }, groups, actions };
  // 与 CART.generateAct 一致：若同名包已存在则覆盖，避免重复建包。
  const existing = userData.actionPackages.findIndex(p => p.global.name === name);
  if (existing >= 0) {
    userData.actionPackages[existing] = pkg;
  } else {
    userData.actionPackages.push(pkg);
  }
  const commandName = name.replace(/\s+/g, '_');
  showBuffer(`XIT ACT_${commandName}`);
}

// 已选配件（如未选则全部）按 ticker:amount 序列化为顶层 materials 形态
// 的 JSON，写到 'contgen-import' workspace key，然后打开 CONTGEN 缓冲窗。
// CONTGEN 在 onMounted 消费一次后立即清空该 key，避免下次刷新又触发。
//
// 价格字段不传递——BPC 算的是最优买入价，与合同 / BUY/SELL 价格无关；
// CONTGEN 会按顶部 BUY/SELL 的缺单价规则标红，由玩家手动填写。
function sendToContgen() {
  if (components.value.length === 0) {
    return;
  }
  const tickersToSend =
    selectedTickers.value.size > 0
      ? new Set(selectedTickers.value)
      : new Set(components.value.map(c => c.ticker));
  const materials: Record<string, number> = {};
  for (const c of components.value) {
    if (!tickersToSend.has(c.ticker)) {
      continue;
    }
    materials[c.ticker] = (materials[c.ticker] ?? 0) + c.amount;
  }
  if (Object.keys(materials).length === 0) {
    return;
  }
  // 用 blueprint.name 作合同名——CONTGEN 收到后写到顶部「合同名称」字段。
  // 与下方 generateAct 用同一段 ASCII 净化（XIT 参数仅吃 ASCII）：
  //   1. 去非 ASCII 字符；
  //   2. 把非 [A-Za-z0-9-] 折叠为单个空格；
  //   3. 收敛尾随 / 重复空白。
  // BPC 的 generateAct 拼的是 ${bpId} ${asciiName} Buy；这里只给单
  // 个 name，免得污染用户后续手动改名的空间。
  const bp = actionBlueprint.value;
  const asciiName = (bp?.name ?? '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[^A-Za-z0-9-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const contractName = isUpgrade.value && asciiName.length > 0 ? `${asciiName} Upgrade` : asciiName;
  const payload: { materials: Record<string, number>; name?: string } = { materials };
  if (contractName.length > 0) {
    payload.name = contractName;
  }
  const ws = getTileState<{ json?: string }>('contgen-import');
  ws.json = JSON.stringify(payload);
  showBuffer('XIT CONTGEN');
}

const canSendToContgen = computed(() => components.value.length > 0);

// 与 ARB 一致：对当前可见的所有 (ticker, 交易所) 打开 CXOB 缓冲窗，
// 拉取实时订单簿（cxobStore 收到数据后 bp-utils.ts 会自动切换到 live 价格）。
function refreshPrices() {
  const requested = new Set<string>();
  for (const component of components.value) {
    for (const exchange of exchanges) {
      const key = `${component.ticker}.${exchange.code}`;
      if (requested.has(key) || cxobStore.getByTicker(key) !== undefined) {
        continue;
      }
      requested.add(key);
      showBuffer(`CXOB ${key}`, {
        autoClose: true,
        closeWhen: computed(() => cxobStore.getByTicker(key) !== undefined),
      });
    }
  }
}

function localized(component: { ticker: string; name: string }): string {
  const material = materialsStore.getByTicker(component.ticker);
  return getMaterialName(material) ?? component.name ?? component.ticker;
}

// 需求列的悬停明细：原始需求 / 各 CX 仓库抵扣 / 剩余采购量。
function deductionTip(component: { ticker: string }) {
  if (!deductionActive.value) {
    return undefined;
  }
  const deduction = deductions.value.get(component.ticker);
  if (!deduction || deduction.deducted <= 0) {
    return undefined;
  }
  return [
    `需求 ${fixed0(deduction.gross)}`,
    ...deduction.byExchange.map(x => `${x.code} −${fixed0(x.amount)}`),
    `剩余 ${fixed0(deduction.remaining)}`,
  ].join(' · ');
}

function upgradeOriginAmount(component: { ticker: string }): number {
  return upgradeNeedByTicker.value.get(component.ticker)?.originAmount ?? 0;
}

function upgradeTargetAmount(component: { ticker: string }): number {
  return upgradeNeedByTicker.value.get(component.ticker)?.targetAmount ?? 0;
}

const filtered = computed(() => {
  const query = search.value.trim().toLowerCase();
  if (!query) {
    return components.value;
  }
  return components.value.filter(c =>
    `${c.ticker} ${c.name} ${localized(c)}`.toLowerCase().includes(query),
  );
});

const emptyMessage = computed(() =>
  getBpcEmptyMessage({
    isUpgrade: isUpgrade.value,
    needsCount: needs.value.length,
    allCoveredByInventory: allCoveredByInventory.value,
    transferToShip: transferToShip.value,
    shipsFetched: shipsFetched.value,
    hasShips: originShipOptions.value.length > 0,
    hasSelectedShip: selectedOriginShip.value !== undefined,
    hasOriginBlueprint: originBlueprint.value !== undefined,
    hasTargetBlueprint: targetBlueprint.value !== undefined,
    sameBlueprint:
      originBlueprint.value !== undefined &&
      targetBlueprint.value !== undefined &&
      originBlueprint.value.naturalId === targetBlueprint.value.naturalId,
  }),
);

function priceOf(
  component: { prices: Map<string, { price: number; amount: number; live: boolean }> },
  code: string,
) {
  return component.prices.get(code);
}

function currencyOf(code: string): string {
  return exchanges.find(x => x.code === code)?.currency ?? '';
}

function isBest(component: { bestExchange?: string }, code: string) {
  return component.bestExchange === code;
}
</script>

<template>
  <div :class="$style.page">
    <div :class="$style.controls">
      <BpcTabs v-model="mode" :tabs="modeTabs" :dom-id-prefix="domIdPrefix" aria-label="模式" />
      <template v-if="isUpgrade">
        <label :class="$style.control">
          <span :class="$style.controlLabel">现有舰船</span>
          <select
            :id="`${domIdPrefix}-origin-ship`"
            v-model="originShipId"
            name="bpc-origin-ship"
            :class="$style.select"
            style="width: 275px">
            <option v-if="originShipOptions.length === 0" value="" disabled>
              {{ shipsFetched ? '当前没有可用舰船' : '没有可用舰船（舰船数据未加载）' }}
            </option>
            <option v-for="ship in originShipOptions" :key="ship.value" :value="ship.value">
              {{ ship.label }}
            </option>
          </select>
        </label>
        <label :class="$style.control">
          <span :class="$style.controlLabel">新蓝图</span>
          <select
            :id="`${domIdPrefix}-target-blueprint`"
            v-model="targetBlueprintId"
            name="bpc-target-blueprint"
            :class="$style.select"
            style="width: 205px">
            <option v-for="opt in blueprintOptions" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
        </label>
      </template>
      <label v-else :class="$style.control">
        <span :class="$style.controlLabel">蓝图</span>
        <select
          id="bpc-blueprint"
          v-model="selectedBlueprintId"
          name="bpc-blueprint"
          :class="$style.select"
          style="width: 260px">
          <option v-for="opt in blueprintOptions" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
      </label>
      <SearchInput
        id="bpc-search"
        v-model="search"
        name="bpc-search"
        :class="$style.input"
        :placeholder="isUpgrade ? '搜索需补物料' : '搜索配件 ticker 或名称'" />
      <PrunButton primary @click="refreshPrices">更新价格</PrunButton>
      <label
        v-floating-tip.bottom="'汇总 AI1/CI1/IC1/NC1 仓库已有的配件；满足的部分不再计入需求并隐藏'"
        :class="$style.control">
        <input
          id="bpc-deduct-inventory"
          v-model="deductInventory"
          name="bpc-deduct-inventory"
          type="checkbox" />
        <span :class="$style.controlLabel">扣除 CX 仓库库存</span>
      </label>
      <label
        v-floating-tip.bottom="'整单统一从指定交易所采购；不勾选则按各配件最优价分市场购买'"
        :class="$style.control">
        <input
          id="bpc-single-market"
          v-model="singleMarketMode"
          name="bpc-single-market"
          type="checkbox"
          :disabled="!cheapestSingleExchange" />
        <span :class="$style.controlLabel">单市场购买</span>
      </label>
      <label :class="$style.control">
        <input
          id="bpc-transfer-ship"
          v-model="transferToShip"
          name="bpc-transfer-ship"
          type="checkbox" />
        <span :class="$style.controlLabel">转移到飞船</span>
      </label>
      <PrunButton primary :disabled="!canGenerateActOptions" @click="generateAct"
        >生成 ACT</PrunButton
      >
      <PrunButton
        v-floating-tip.bottom="'把当前已选配件清单发送到 CONTGEN 用于起草合同'"
        primary
        :disabled="!canSendToContgen"
        @click="sendToContgen"
        >导入到 CONTGEN</PrunButton
      >
    </div>
    <div v-if="isUpgrade" :class="$style.upgradeNote">
      {{ originDisplayName }} → {{ targetDisplayName }} · 升级需补 = 新蓝图 BOM
      相对现有舰船当前蓝图的正差额。本模式只读本地蓝图，不会进入 SHY，也不会锁定蓝图。
    </div>

    <div v-if="noBlueprints" :class="$style.empty">
      尚未加载到任何蓝图（请先打开 BLU 命令，或在 BLU 里恢复被隐藏的蓝图）。
    </div>
    <div v-else-if="noData" :class="$style.empty">正在加载 FIO 价格数据，请稍候…</div>
    <template v-else>
      <div :class="$style.summaryBar">
        <span :class="$style.summaryItem">
          {{ isUpgrade ? '需补物料' : '配件' }} · <strong>{{ components.length }}</strong> 种
          <span v-if="selectedTickers.size > 0" :class="$style.summaryProfit">
            · 已选 <strong>{{ selectedTickers.size }}</strong> 种</span
          >
          <span v-if="deductionActive && satisfiedCount > 0" :class="$style.summaryProfit">
            · CX 仓库已满足 <strong>{{ satisfiedCount }}</strong> 种</span
          >
          <span v-if="deductInventory && !inventoryReady" :class="$style.summaryWarn">
            · 仓库库存数据未就绪</span
          >
          <span v-if="totals.mixedMissing > 0" :class="$style.summaryWarn">
            · {{ totals.mixedMissing }} 种无报价</span
          >
        </span>
        <span :class="$style.summaryItem">
          最便宜单交易所 ·
          <strong v-if="totals.cheapestSingle">
            {{ totals.cheapestSingle.code }}
            {{ fixed0(totals.cheapestSingle.total) }}
            {{ totals.cheapestSingle.currency }}</strong
          >
          <span v-else :class="$style.summaryWarn">无交易所凑齐全部配件</span>
        </span>
        <span :class="[$style.summaryItem, $style.summaryProfit]">
          最优混合总价 ·
          <strong>{{ fixed0(totals.mixedTotal) }}</strong>
          <span :class="$style.summaryNote">（1:1 不含汇率）</span>
        </span>
        <span :class="$style.summaryItem">
          <template v-if="singleMarketMode">
            点击卡片指定单市场 · 当前
            <strong :class="$style.currentMarket">{{ chosenSingleExchange || '无' }}</strong>
          </template>
          <template v-else>按各配件最优价混合采购 · 点击卡片可指定单市场</template>
        </span>
      </div>

      <!-- 交易所卡片紧跟汇总栏：默认只作比价，点击可指定任意单市场；
           右上角标「最优」或相对最优的差价，卡片内保留「已指定」标记。
           与 XIT CBUY 的卡片区保持同一套结构与外观。 -->
      <div :class="$style.exchangeTotals">
        <div
          v-for="et in totals.exchanges"
          :key="et.code"
          :class="[
            $style.exchangeCard,
            totals.cheapestSingle && totals.cheapestSingle.code === et.code
              ? $style.exchangeCardBest
              : '',
            !et.complete ? $style.exchangeCardIncomplete : '',
            singleMarketMode && chosenSingleExchange === et.code ? $style.exchangeCardChosen : '',
            $style.exchangeCardClickable,
          ]"
          :title="
            !singleMarketMode
              ? '当前为混合采购；点击卡片即切到该交易所单市场购买'
              : chosenSingleExchange === et.code
                ? '当前选中；再点一次可回到按最优价分市场购买'
                : '点击选定该交易所为单市场购买的市场'
          "
          @click="pickExchange(et.code)">
          <span
            v-if="exchangeBadge(et)"
            :class="[
              $style.exchangeBadge,
              exchangeBadge(et)?.kind === 'best' ? $style.exchangeBadgeBest : '',
              exchangeBadge(et)?.kind === 'warn' ? $style.exchangeBadgeWarn : '',
            ]">
            {{ exchangeBadge(et)?.text }}
          </span>
          <div :class="$style.exchangeCardHead">
            <strong>{{ et.code }}</strong>
            <span :class="$style.exchangeCurrency">{{ et.currency }}</span>
          </div>
          <div :class="$style.exchangeTotal">{{ fixed0(et.total) }}</div>
          <div :class="$style.exchangeMeta">
            <span v-if="et.complete" :class="$style.completeTag">凑齐</span>
            <span v-else :class="$style.incompleteTag">缺 {{ et.missing }} 种</span>
            <span
              v-if="singleMarketMode && forcedExchange === et.code"
              :class="$style.chosenMark"
              :style="{
                backgroundColor: 'var(--rp-cc-chosen-bg, #33566f)',
                color: 'var(--rp-cc-chosen-fg, #ffffff)',
              }">
              ✓ 已指定
            </span>
          </div>
        </div>
      </div>

      <div :class="$style.tableWrap">
        <table :class="$style.table">
          <thead>
            <tr>
              <th :class="$style.checkCol">
                <input
                  type="checkbox"
                  :checked="allSelected"
                  :indeterminate.prop="partialSelected"
                  @change="toggleAll" />
              </th>
              <th :class="$style.materialCol">{{ isUpgrade ? '物料' : '配件' }}</th>
              <th v-if="isUpgrade" :class="$style.numCol">现有舰船</th>
              <th v-if="isUpgrade" :class="$style.numCol">新蓝图</th>
              <th :class="$style.numCol">{{ isUpgrade ? '需补' : '需求' }}</th>
              <th :class="$style.priceCol" title="AI1 · ICA">AI1</th>
              <th :class="$style.priceCol" title="CI1 · ICA">CI1</th>
              <th :class="$style.priceCol" title="IC1 · ICA">IC1</th>
              <th :class="$style.priceCol" title="NC1 · NCA">NC1</th>
              <th :class="$style.bestPriceCol">最优价</th>
              <th :class="$style.sourceCol">最优来源</th>
            </tr>
          </thead>
          <tbody v-if="filtered.length === 0">
            <tr>
              <td colspan="100" :class="$style.empty">{{ emptyMessage }}</td>
            </tr>
          </tbody>
          <tbody v-else>
            <tr v-for="c in filtered" :key="c.ticker">
              <td :class="$style.checkCell">
                <input
                  type="checkbox"
                  :checked="selectedTickers.has(c.ticker)"
                  @change="toggleTicker(c.ticker)" />
              </td>
              <td :class="$style.materialCell">
                <MaterialIcon :ticker="c.ticker" size="inline-table" />
                <span
                  v-floating-tip="`${c.ticker} · ${localized(c)}`"
                  :class="$style.materialName"
                  >{{ localized(c) }}</span
                >
              </td>
              <td v-if="isUpgrade" :class="$style.numCell">{{ fixed0(upgradeOriginAmount(c)) }}</td>
              <td v-if="isUpgrade" :class="$style.numCell">{{ fixed0(upgradeTargetAmount(c)) }}</td>
              <td v-floating-tip="deductionTip(c)" :class="$style.numCell">{{
                fixed0(c.amount)
              }}</td>
              <td :class="[$style.priceCell, isBest(c, 'AI1') ? $style.best : '']">
                <PrunLink v-if="priceOf(c, 'AI1')" inline :command="`CXPO ${c.ticker}.AI1`">
                  {{ fixed2(priceOf(c, 'AI1')!.price) }}
                  <span :class="$style.currencyTag">{{ currencyOf('AI1') }}</span>
                </PrunLink>
                <span v-else :class="$style.muted">--</span>
              </td>
              <td :class="[$style.priceCell, isBest(c, 'CI1') ? $style.best : '']">
                <PrunLink v-if="priceOf(c, 'CI1')" inline :command="`CXPO ${c.ticker}.CI1`">
                  {{ fixed2(priceOf(c, 'CI1')!.price) }}
                  <span :class="$style.currencyTag">{{ currencyOf('CI1') }}</span>
                </PrunLink>
                <span v-else :class="$style.muted">--</span>
              </td>
              <td :class="[$style.priceCell, isBest(c, 'IC1') ? $style.best : '']">
                <PrunLink v-if="priceOf(c, 'IC1')" inline :command="`CXPO ${c.ticker}.IC1`">
                  {{ fixed2(priceOf(c, 'IC1')!.price) }}
                  <span :class="$style.currencyTag">{{ currencyOf('IC1') }}</span>
                </PrunLink>
                <span v-else :class="$style.muted">--</span>
              </td>
              <td :class="[$style.priceCell, isBest(c, 'NC1') ? $style.best : '']">
                <PrunLink v-if="priceOf(c, 'NC1')" inline :command="`CXPO ${c.ticker}.NC1`">
                  {{ fixed2(priceOf(c, 'NC1')!.price) }}
                  <span :class="$style.currencyTag">{{ currencyOf('NC1') }}</span>
                </PrunLink>
                <span v-else :class="$style.muted">--</span>
              </td>
              <td :class="[$style.numCell, $style.bestPrice]">
                <span v-if="c.bestPrice !== undefined">
                  {{ fixed2(c.bestPrice) }}
                  <span :class="$style.currencyTag">{{ currencyOf(c.bestExchange!) }}</span>
                </span>
                <span v-else :class="$style.muted">--</span>
              </td>
              <td :class="$style.sourceCell">
                <template v-if="c.bestExchange">
                  <PrunLink inline :command="`CXPO ${c.ticker}.${c.bestExchange}`">
                    <span :class="$style.sourceBadge">{{ c.bestExchange }}</span>
                  </PrunLink>
                  <span
                    v-if="c.bestAmount !== undefined && c.bestAmount > 0"
                    v-floating-tip="'该价位挂单量'"
                    :class="$style.sourceQty"
                    >×{{ fixed0(c.bestAmount) }}</span
                  >
                  <span
                    v-if="c.bestLive"
                    v-floating-tip="'实时订单簿'"
                    :class="$style.liveDot"></span>
                </template>
                <span v-else :class="$style.muted">--</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<style module>
.page {
  overflow-x: hidden;
}

.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding-bottom: 8px;
}

.input {
  box-sizing: border-box;
  width: 160px;
  padding: 4px 6px;
  border: 1px solid rgb(61, 74, 84);
  background: rgb(26, 33, 38);
  color: rgb(226, 230, 233);
  font: inherit;
  outline: none;
}

.input:focus {
  border-color: rgb(var(--rp-accent-rgb));
  box-shadow: inset 0 0 0 1px rgb(var(--rp-accent-rgb));
  background: rgb(30, 38, 44);
}

.input::placeholder {
  color: rgb(148, 158, 166);
}

.select {
  box-sizing: border-box;
  padding: 3px 6px;
  border: 1px solid rgb(61, 74, 84);
  background: rgb(26, 33, 38);
  color: rgb(226, 230, 233);
  font: inherit;
  outline: none;
}

.select:focus {
  border-color: rgb(var(--rp-accent-rgb));
  box-shadow: inset 0 0 0 1px rgb(var(--rp-accent-rgb));
  background: rgb(30, 38, 44);
}

.control {
  display: flex;
  align-items: center;
  gap: 4px;
}

.controlLabel {
  color: rgb(200, 208, 214);
  white-space: nowrap;
}

.upgradeNote {
  padding: 4px 8px;
  margin-bottom: 6px;
  border-left: 3px solid rgb(var(--rp-accent-rgb));
  background: rgba(var(--rp-accent-rgb), 0.06);
  color: rgb(167, 176, 183);
  font-size: 11px;
  line-height: 1.5;
}

.summaryBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 6px 8px;
  margin-bottom: 6px;
  border: 1px solid rgb(61, 74, 84);
  background: rgba(var(--rp-accent-rgb), 0.06);
  border-radius: 4px;
}

.summaryItem {
  color: rgb(200, 208, 214);
  font-size: 12px;
}

.summaryItem strong {
  color: rgb(var(--rp-accent-rgb));
  font-size: 13px;
  padding: 0 2px;
}

.summaryWarn {
  color: rgb(229, 115, 115);
}

.summaryProfit strong {
  color: rgb(126, 217, 87);
}

.summaryNote {
  color: rgb(148, 158, 166);
  font-size: 11px;
}

.currentMarket {
  color: rgb(var(--rp-accent-rgb));
  font-weight: 700;
}

.tableWrap {
  min-width: 0;
  overflow-x: auto;
}

.table {
  width: 100%;
  border-collapse: collapse;
  /* auto：列宽按内容+min-width 自动分配；表格自动占满父容器宽度。 */
  table-layout: auto;
}

.table th,
.table td {
  padding: 4px 8px;
  vertical-align: middle;
}

.table td {
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.table th {
  color: rgb(200, 208, 214);
  font-weight: normal;
  border-bottom: 1px solid rgb(61, 74, 84);
  white-space: nowrap;
}

.table tbody tr:hover {
  background: rgb(40, 49, 56);
}

.checkCol {
  text-align: center;
  padding: 2px 4px;
}

.checkCol input {
  cursor: pointer;
  accent-color: rgb(var(--rp-accent-rgb));
}

.checkCell {
  text-align: center;
  padding: 2px 4px;
  border-bottom: 1px solid rgb(36, 44, 52);
}

.checkCell input {
  cursor: pointer;
  accent-color: rgb(var(--rp-accent-rgb));
}

.materialCol {
  /* 表头与单元格同向左对齐（.materialCell 是左对齐 flex），
     与 XIT CBUY 的 BuyTable 保持一致。 */
  text-align: left;
  min-width: 60px;
}

.materialCell {
  display: flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid rgb(36, 44, 52);
}

/* 参照 XIT CBUY：图标右边跟物料中文名，列宽不够时省略号截断，完整名在悬停提示里。 */
.materialName {
  display: inline-block;
  max-width: 96px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  opacity: 0.9;
}

.numCol {
  text-align: center;
  min-width: 60px;
}

.numCell {
  text-align: center;
  font-variant-numeric: tabular-nums;
  border-bottom: 1px solid rgb(36, 44, 52);
}

.priceCol {
  text-align: center;
  min-width: 100px;
}

.priceCell {
  text-align: center;
  font-variant-numeric: tabular-nums;
  border-bottom: 1px solid rgb(36, 44, 52);
}

.priceCell.best {
  background: rgba(129, 199, 132, 0.14);
  border-left: 2px solid rgb(129, 199, 132);
  color: rgb(129, 199, 132);
  font-weight: 600;
}

.bestPriceCol {
  text-align: center;
  min-width: 110px;
}

.bestPrice {
  color: rgb(126, 217, 87);
  font-weight: 600;
  text-align: center;
}

.sourceCol {
  text-align: center;
  min-width: 72px;
}

.sourceCell {
  white-space: nowrap;
  border-bottom: 1px solid rgb(36, 44, 52);
  text-align: center;
}

.sourceBadge {
  display: inline-block;
  min-width: 28px;
  padding: 0 4px;
  border-radius: 2px;
  background: rgba(126, 217, 87, 0.2);
  color: rgb(126, 217, 87);
  font-size: 11px;
  font-weight: 600;
  text-align: center;
}

.sourceQty {
  color: rgb(148, 158, 166);
  font-size: 11px;
  margin-left: 4px;
}

.liveDot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 3px;
  border-radius: 50%;
  background: rgb(129, 199, 132);
  vertical-align: middle;
}

.muted {
  color: rgb(120, 130, 138);
}

.currencyTag {
  color: rgb(148, 158, 166);
  font-size: calc(10px + 1px * var(--rp-font-enlargement));
  margin-left: 3px;
  font-weight: normal;
}

.empty {
  padding: 16px 8px;
  text-align: center;
  color: rgb(167, 176, 183);
}

.exchangeTotals {
  display: grid;
  /* 132px 是「金额不换行」的最低卡宽：15px 数字的千万级金额 + 左右 8px 内边距
     也放得下。配合 BPC 的 700px 窗口，4 个交易所卡片稳定排成一行不折行。 */
  grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
  gap: 6px;
  margin: 2px 0 8px;
}

.exchangeCard {
  position: relative;
  padding: 6px 8px;
  border: 1px solid rgb(61, 74, 84);
  border-radius: 4px;
  background: rgb(26, 33, 38);
}

.exchangeCardBest {
  border-color: rgb(126, 217, 87);
  background: rgba(126, 217, 87, 0.08);
}

.exchangeCardIncomplete {
  opacity: 0.7;
}

/* 交易所卡片可直接点选。选中态必须压过主题注入的单类 !important 规则：
   用 .exchangeTotals 前缀把特异性提到 0-2-0，并全程 !important；
   颜色走 var()，主题引擎解析不了颜色值，不会二次改写。 */
.exchangeCardClickable {
  cursor: pointer;
}

.exchangeTotals .exchangeCardChosen {
  border: 2px solid var(--rp-skin-selection, #33566f) !important;
  background-color: rgba(var(--rp-accent-rgb), 0.16) !important;
  box-shadow: inset 3px 0 0 var(--rp-skin-selection, #33566f) !important;
  opacity: 1 !important;
}

/* 右上角角标：最优市场标绿色「最优」，其余标橙色差价，缺报价标红色 */
.exchangeBadge {
  position: absolute;
  top: 4px;
  right: 6px;
  color: rgb(var(--rp-accent-rgb));
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.exchangeBadgeBest {
  color: rgb(126, 217, 87);
}

.exchangeBadgeWarn {
  color: rgb(229, 115, 115);
}

/* 「已指定」实心徽章，和 2px 选中框一起明确指向当前市场。
   与 XIT CBUY 同一套做法：配色由各主题的 --rp-cc-chosen-bg / -fg 提供，
   只写在模板内联 :style 里；样式表里不写任何颜色声明，避免被主题引擎改写
   （引擎会把 background-color 改成 accent 16% 透明并加 !important，压过内联）。 */
.exchangeTotals .chosenMark {
  margin-left: auto;
  padding: 2px 6px !important;
  border-radius: 3px;
  font-size: 11px !important;
  font-weight: 700 !important;
  letter-spacing: 0.3px;
  line-height: 1.35;
  white-space: nowrap;
}

.exchangeCardHead {
  display: flex;
  align-items: baseline;
  gap: 4px;
}

.exchangeCardHead strong {
  color: rgb(var(--rp-accent-rgb));
}

.exchangeCurrency {
  color: rgb(148, 158, 166);
  font-size: 11px;
}

.exchangeTotal {
  color: rgb(226, 230, 233);
  font-size: 15px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  margin-top: 2px;
}

.exchangeMeta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  font-size: 11px;
}

.completeTag {
  color: rgb(126, 217, 87);
}

.incompleteTag {
  color: rgb(229, 115, 115);
}
</style>
