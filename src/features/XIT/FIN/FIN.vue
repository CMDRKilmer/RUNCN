<script setup lang="ts">
import { useId } from 'vue';
import PrunButton from '@src/components/PrunButton.vue';
import Tooltip from '@src/components/Tooltip.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import { cash, periods, ratios } from '@src/core/finance/model';
import {
  ensureAccountingPeriods,
  requestAccountingPeriods,
} from '@src/infrastructure/prun-api/data/accounting-periods';
import { isCompanyContext } from '@src/infrastructure/prun-api/data/context-guard';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { useTileState } from '@src/store/user-data-tiles';
import { hhmm } from '@src/utils/format';
import BalanceSheet from './BalanceSheet.vue';
import CashCalendar from './CashCalendar.vue';
import IncomeStatement from './IncomeStatement.vue';
import Operations from './Operations.vue';
import Overview from './Overview.vue';
import Trend from './Trend.vue';
import FinTabs, { type FinTab } from './parts/FinTabs.vue';
import fin from './fin.module.css';
import { finContextKey, finPanelId, finTabId, tierOf, type Tier } from './fin-context';

const TABS: (FinTab & { component: Component; usesPeriod?: boolean })[] = [
  { id: 'overview', label: '概览', group: 'done', component: Overview },
  { id: 'balance', label: '资产负债表', group: 'done', component: BalanceSheet },
  { id: 'income', label: '利润表', group: 'done', component: IncomeStatement, usesPeriod: true },
  { id: 'trend', label: '趋势', group: 'done', component: Trend },
  { id: 'ops', label: '经营', group: 'forecast', component: Operations, estimate: true },
  { id: 'calendar', label: '现金日历', group: 'forecast', component: CashCalendar, estimate: true },
];

// `XIT FIN <标签>` 直接打开某个标签；`XIT FIN TREND <图表标识>` 只渲染该图表（铺满窗口）。
const TAB_ALIASES: Record<string, string> = {
  OVERVIEW: 'overview',
  BS: 'balance',
  IS: 'income',
  TREND: 'trend',
  OPS: 'ops',
  CAL: 'calendar',
};

const parameters = useXitParameters();
// 图表标识可能含空格（`XIT FIN TREND TOTAL ASSETS`），要拼回完整标识。
const subParameter = computed(() => {
  const joined = parameters.slice(1).join(' ');
  return joined === '' ? undefined : joined;
});
const focusedTrend = computed(
  () => (parameters[0] ?? '').toUpperCase() === 'TREND' && Boolean(subParameter.value),
);

const storedTab = useTileState('tab', 'overview');
const requestedTab = TAB_ALIASES[(parameters[0] ?? '').toUpperCase()];
if (requestedTab !== undefined) {
  storedTab.value = requestedTab;
}
const activeTab = computed({
  get: () => (TABS.some(x => x.id === storedTab.value) ? storedTab.value : 'overview'),
  set: value => {
    storedTab.value = value;
  },
});
const active = computed(() => TABS.find(x => x.id === activeTab.value) ?? TABS[0]);

// 期间选择只对利润表生效：资产负债表是「当前 / 上周 / 再上周」，
// 概览与趋势读实时数据和本地历史，经营与现金日历是预测。
const available = computed(() => periods());
const picked = ref<number | undefined>(undefined);

const period = computed(() => {
  const list = available.value;
  if (picked.value !== undefined && list.includes(picked.value)) {
    return picked.value;
  }
  return list.at(-1);
});

const options = computed(() =>
  [...available.value].reverse().map(x => ({ label: `P${x}`, value: String(x) })),
);

const selectedOption = computed({
  get: () => (period.value === undefined ? '' : String(period.value)),
  set: value => {
    const parsed = Number(value);
    picked.value = Number.isFinite(parsed) ? parsed : undefined;
  },
});

const refreshing = ref(false);
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

function refresh() {
  requestAccountingPeriods(true);
  refreshing.value = true;
  if (refreshTimer !== undefined) {
    clearTimeout(refreshTimer);
  }
  refreshTimer = setTimeout(() => {
    refreshing.value = false;
  }, 1500);
}

const updatedAt = ref<number | undefined>(available.value.length > 0 ? Date.now() : undefined);
watch(available, list => {
  if (list.length > 0) {
    updatedAt.value = Date.now();
  }
});

const mismatchCount = computed(() => {
  const figures = [cash().total, ...Object.values(ratios())];
  return figures.filter(x => x.mismatch !== undefined).length;
});

const governmentView = computed(() => !isCompanyContext());

// 容器宽度档位：tile 内容区宽度由玩家拖拽决定，用 ResizeObserver 量，不用窗口尺寸。
const root = useTemplateRef<HTMLDivElement>('root');
const width = ref(640);
const height = ref(480);
const tier = computed<Tier>(() => tierOf(width.value));
const compact = computed(() => height.value < 320);

let observer: ResizeObserver | undefined;

onMounted(() => {
  ensureAccountingPeriods();
  const element = root.value;
  if (element === null) {
    return;
  }
  width.value = element.clientWidth;
  height.value = element.clientHeight;
  observer = new ResizeObserver(() => {
    width.value = element.clientWidth;
    height.value = element.clientHeight;
  });
  observer.observe(element);
});

onBeforeUnmount(() => observer?.disconnect());

// 同时开多个财务窗口时，标签与内容区的 DOM id 需要各窗口独立。
const domIdPrefix = useId();

provide(finContextKey, {
  period,
  available,
  subParameter,
  tier,
  domIdPrefix,
  refresh,
  refreshing,
});

const LEGEND =
  '圆点表示数据来源：实心 = 游戏原生会计账；空心 = 扩展估值；半实心 = 两者合并；琥珀色 = 两源不一致。';
</script>

<template>
  <div ref="root" :class="fin.root">
    <Trend v-if="focusedTrend" fill />
    <template v-else>
      <div :class="fin.toolbar">
        <label :class="fin.field">
          <template v-if="!compact">期间</template>
          <SelectInput
            v-model="selectedOption"
            :options="options"
            :disabled="options.length === 0 || !active.usesPeriod"
            width="80px"
            aria-label="会计期间" />
        </label>
        <PrunButton dark :disabled="refreshing" @click="refresh">
          {{ refreshing ? '请求中…' : '刷新数据' }}
        </PrunButton>
        <span v-if="!active.usesPeriod && !compact" :class="fin.note">该页不随期间变化</span>
        <span :class="fin.status">
          <button
            v-if="mismatchCount > 0"
            type="button"
            :class="fin.statusButton"
            @click="activeTab = 'overview'">
            ◐ {{ mismatchCount }}<template v-if="tier !== 'xs'"> 项两源不一致</template>
          </button>
          <span v-if="updatedAt !== undefined && tier !== 'xs'">更新于 {{ hhmm(updatedAt) }}</span>
          <Tooltip :tooltip="LEGEND" position="bottom" />
        </span>
      </div>
      <FinTabs v-model="activeTab" :tabs="TABS" />
      <div v-if="governmentView" :class="[fin.note, fin.page]">
        当前为政府视图：服务器不推公司会计数据，现金余额显示上次公司快照。
      </div>
      <div
        :id="finPanelId(domIdPrefix, active.id)"
        :class="[fin.content, refreshing && fin.refreshing]"
        role="tabpanel"
        :aria-labelledby="finTabId(domIdPrefix, active.id)">
        <component :is="active.component" :key="active.id" />
      </div>
    </template>
  </div>
</template>
