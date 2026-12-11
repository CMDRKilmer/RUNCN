<script setup lang="ts">
import BuildingIcon from '@src/components/BuildingIcon.vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import PrunButton from '@src/components/PrunButton.vue';
import PrunLink from '@src/components/PrunLink.vue';
import RowExpandButton from '@src/components/RowExpandButton.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import {
  type ProductionLineProfitDetail,
  type SiteProfitabilityDetail,
} from '@src/core/profitability';
import { userData } from '@src/store/user-data';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import {
  fixed0,
  fixed02,
  fixed1,
  formatCurrency,
  percent0,
  percent1,
  percent2,
} from '@src/utils/format';
import FinHeader from '../FinHeader.vue';
import EmptyState from '../parts/EmptyState.vue';
import StackBar, { type StackSegment } from '../parts/StackBar.vue';
import StatCard from '../parts/StatCard.vue';
import fin from '../fin.module.css';
import { useTier } from '../fin-context';

export interface SiteOption {
  siteId: string;
  label: string;
}

const { detail, siteOptions } = defineProps<{
  detail: SiteProfitabilityDetail;
  siteOptions: SiteOption[];
}>();

const emit = defineEmits<{
  back: [];
  select: [siteId: string];
}>();

const tier = useTier();
const wide = computed(() => tier.value === 'm' || tier.value === 'l');
const narrow = computed(() => tier.value === 'xs');

const selectedSiteId = computed({
  get: () => detail.siteId,
  set: value => {
    if (value && value !== detail.siteId) {
      emit('select', value);
    }
  },
});

const selectOptions = computed(() => siteOptions.map(x => ({ label: x.label, value: x.siteId })));

const pricingLabel = computed(() => {
  const pricing = userData.settings.pricing;
  return `${pricing.exchange} · ${pricing.method}`;
});

const totalCost = computed(() => detail.cost + detail.repairs);

const marginText = computed(() => (detail.revenue !== 0 ? percent2(detail.margin) : '—'));

const profitPerAreaText = computed(() =>
  detail.profitPerArea !== undefined ? fixed02(detail.profitPerArea) : '—',
);

const areaSub = computed(
  () => `${detail.usedArea} / ${detail.totalArea} 面积 · ${detail.investedPermits} 许可`,
);

const paybackText = computed(() =>
  detail.paybackDays !== undefined ? `${fixed1(detail.paybackDays)} 天` : '—',
);

const paybackSub = computed(() => `建筑净值 ${fixed0(detail.buildingsNetValue)}`);

const costBreakdownSub = computed(
  () =>
    `料 ${fixed0(detail.materialCost)} · 人 ${fixed0(detail.workforceCost)} · 修 ${fixed0(detail.repairs)}`,
);

const stackSegments = computed<StackSegment[]>(() => {
  const base: StackSegment[] = [
    { label: '原料', value: detail.materialCost, text: fixed0(detail.materialCost) },
    { label: '劳动力', value: detail.workforceCost, text: fixed0(detail.workforceCost) },
    { label: '维修', value: detail.repairs, text: fixed0(detail.repairs) },
  ];
  if (detail.profit > 0) {
    base.push({ label: '净利', value: detail.profit, text: fixed0(detail.profit) });
  }
  return base;
});

function profitClass(value: number | undefined) {
  if (value === undefined) {
    return undefined;
  }
  return {
    [C.ColoredValue.positive]: value > 0,
    [C.ColoredValue.negative]: value < 0,
  };
}

// 产线展开状态
const expandedLines = reactive(new Set<string>());

function isLineExpanded(id: string) {
  return expandedLines.has(id);
}

function toggleLine(id: string) {
  if (expandedLines.has(id)) {
    expandedLines.delete(id);
  } else {
    expandedLines.add(id);
  }
}

const maxLineContribution = computed(() =>
  Math.max(...detail.lines.map(x => Math.abs(x.contribution)), 0),
);

function barStyle(ratio: number) {
  const clamped = Math.max(0, Math.min(1, ratio));
  return { '--share': `${(clamped * 100).toFixed(1)}%` };
}

function lineBarStyle(line: ProductionLineProfitDetail) {
  const max = maxLineContribution.value;
  return max > 0 ? barStyle(Math.abs(line.contribution) / max) : undefined;
}

const FACTOR_LABELS: Record<string, string> = {
  EXPERTS: '专家',
  COGC_PROGRAM: 'CoGC',
  PRODUCTION_LINE_CONDITION: '建筑状况',
};

function efficiencyTip(line: ProductionLineProfitDetail) {
  const parts = [`总效率 ${percent1(line.efficiency)}`, `平均状况 ${percent0(line.condition)}`];
  for (const factor of line.efficiencyFactors) {
    const label = FACTOR_LABELS[factor.type] ?? factor.type;
    const sign = factor.value > 0 ? '+' : '';
    parts.push(`${label} ${sign}${percent1(factor.value)}`);
  }
  return parts.join(' · ');
}

function formatRecipeSide(items: { ticker: string; dailyAmount: number }[]) {
  if (items.length === 0) {
    return '—';
  }
  return items.map(x => `${x.ticker} ${fixed02(x.dailyAmount)}`).join(' + ');
}

// 物料现金流视图模式
const flowMode = ref<'gross' | 'net'>('gross');

const WORKFORCE_LABELS: Record<string, string> = {
  PIONEER: '先驱者',
  SETTLER: '定居者',
  TECHNICIAN: '技工',
  ENGINEER: '工程师',
  SCIENTIST: '科学家',
};

function workforceLabel(level: string) {
  return WORKFORCE_LABELS[level] ?? level;
}

function signedAmount(value: number) {
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${fixed02(value)}`;
}

function signedMoney(value: number) {
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${fixed0(value)}`;
}
</script>

<template>
  <div :class="fin.section">
    <div :class="$style.headerBar">
      <div :class="$style.navGroup">
        <PrunButton dark @click="emit('back')">← 返回列表</PrunButton>
        <SelectInput
          v-if="selectOptions.length > 1"
          v-model="selectedSiteId"
          :options="selectOptions"
          aria-label="切换基地" />
        <strong v-else :class="$style.title">{{ detail.name }}</strong>
      </div>
      <div :class="$style.links">
        <template v-if="detail.naturalId">
          <PrunLink inline :command="`BS ${detail.naturalId}`">BS</PrunLink>
          <PrunLink inline :command="`PROD ${detail.naturalId}`">PROD</PrunLink>
          <PrunLink inline :command="`WF ${detail.naturalId}`">WF</PrunLink>
          <PrunLink inline :command="`BRA ${detail.naturalId}`">BRA</PrunLink>
          <PrunLink inline :command="`XIT BURN ${detail.naturalId}`">BURN</PrunLink>
        </template>
        <PrunLink inline command="XIT SET FIN" :class="$style.pricingLink">
          {{ pricingLabel }}
        </PrunLink>
      </div>
    </div>

    <p v-if="detail.unpricedTickers.length > 0" :class="$style.warnNote">
      以下物料当前计价为 0（缺报价或已忽略）：{{ detail.unpricedTickers.join('、') }}
    </p>
    <p v-if="detail.productionFees.length > 0" :class="fin.note">
      本地生产费参考（未计入日利润）：
      <span v-for="(fee, i) in detail.productionFees" :key="fee.currency">
        <template v-if="i > 0"> · </template>
        {{ fixed0(fee.dailyAmount) }} {{ fee.currency }}/日
      </span>
      <template v-if="detail.naturalId">
        （<PrunLink inline :command="`LR ${detail.naturalId}`">查看本地规则</PrunLink>）
      </template>
    </p>

    <FinHeader>基地收益概览 · {{ detail.name }}</FinHeader>
    <div :class="fin.grid">
      <StatCard
        hero
        label="估算日利润"
        :value="formatCurrency(detail.profit)"
        :value-class="profitClass(detail.profit)" />
      <StatCard
        label="日利润率"
        :value="marginText"
        :value-class="profitClass(detail.revenue !== 0 ? detail.margin : undefined)" />
      <StatCard label="每日收入" :value="formatCurrency(detail.revenue)" />
      <StatCard label="每日总成本" :value="formatCurrency(totalCost)" :sub="costBreakdownSub" />
      <StatCard
        label="单位面积日利润"
        :value="profitPerAreaText"
        :sub="areaSub"
        :value-class="profitClass(detail.profitPerArea)" />
      <StatCard
        label="静态回本周期"
        :value="paybackText"
        :sub="paybackSub"
        tooltip="按全部建筑重建市价 ÷ 估算日利润；日利润 ≤ 0 时不计算。" />
    </div>
    <StackBar :segments="stackSegments" />

    <FinHeader>
      生产线贡献
      <template #right>
        <span :class="fin.note">
          产线贡献 = 收入 − 原料 − 该类建筑维修；配方行仅计收入 − 原料（均不含共用劳动力）
        </span>
      </template>
    </FinHeader>
    <EmptyState v-if="detail.lines.length === 0">该基地暂无生产线。</EmptyState>
    <div v-else :class="fin.tableWrap">
      <table :class="fin.table">
        <thead>
          <tr>
            <th>产线</th>
            <th :class="fin.num">效率</th>
            <template v-if="wide">
              <th :class="fin.num">收入</th>
              <th :class="fin.num">原料</th>
              <th :class="fin.num">维修</th>
            </template>
            <th :class="fin.num">贡献毛利</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="line in detail.lines" :key="line.id">
            <tr
              :class="line.recipes.length > 0 && fin.clickable"
              @click="line.recipes.length > 0 && toggleLine(line.id)">
              <td>
                <div :class="$style.lineCell">
                  <RowExpandButton
                    v-if="line.recipes.length > 0"
                    :model-value="isLineExpanded(line.id)"
                    @click.stop="toggleLine(line.id)" />
                  <span v-else :class="$style.expandSpacer" />
                  <BuildingIcon
                    :ticker="line.ticker"
                    :amount="line.capacity"
                    :class="$style.buiIcon" />
                  <span :class="$style.lineMeta">
                    <span>{{ line.ticker }} ×{{ line.capacity }}</span>
                    <span v-if="line.idle" :class="fin.tag">空闲</span>
                    <span v-if="line.haltedCount > 0" :class="[$style.haltTag]">
                      停产 ×{{ line.haltedCount }}
                    </span>
                  </span>
                </div>
              </td>
              <td v-floating-tip="efficiencyTip(line)" :class="fin.num">
                {{ percent0(line.efficiency) }}
              </td>
              <template v-if="wide">
                <td :class="fin.num">{{ fixed0(line.revenue) }}</td>
                <td :class="fin.num">{{ fixed0(line.materialCost) }}</td>
                <td :class="fin.num">{{ fixed0(line.repairs) }}</td>
              </template>
              <td
                v-floating-tip="
                  wide
                    ? undefined
                    : `收入 ${fixed0(line.revenue)} · 原料 ${fixed0(line.materialCost)} · 维修 ${fixed0(line.repairs)}`
                "
                :class="[fin.num, fin.dataBar, profitClass(line.contribution)]"
                :style="lineBarStyle(line)">
                {{ signedMoney(line.contribution) }}
              </td>
            </tr>
            <template v-if="isLineExpanded(line.id)">
              <tr v-for="recipe in line.recipes" :key="recipe.id" :class="$style.recipeRow">
                <td colspan="2" :class="fin.indent">
                  <div :class="$style.recipeDesc">
                    <span :class="$style.recipeOut">{{ formatRecipeSide(recipe.outputs) }}</span>
                    <span :class="fin.note">← {{ formatRecipeSide(recipe.inputs) }}</span>
                    <span v-if="recipe.orderCount > 1" :class="fin.note">
                      （×{{ recipe.orderCount }} 单）
                    </span>
                  </div>
                </td>
                <template v-if="wide">
                  <td :class="fin.num">{{ fixed0(recipe.revenue) }}</td>
                  <td :class="fin.num">{{ fixed0(recipe.materialCost) }}</td>
                  <td :class="fin.num">—</td>
                </template>
                <td :class="[fin.num, profitClass(recipe.contribution)]">
                  {{ signedMoney(recipe.contribution) }}
                </td>
              </tr>
            </template>
          </template>
        </tbody>
      </table>
    </div>

    <FinHeader>
      物料现金流
      <template #right>
        <div :class="$style.modeSwitch">
          <PrunButton
            :primary="flowMode === 'gross'"
            :neutral="flowMode !== 'gross'"
            @click="flowMode = 'gross'">
            毛额
          </PrunButton>
          <PrunButton
            :primary="flowMode === 'net'"
            :neutral="flowMode !== 'net'"
            @click="flowMode = 'net'">
            净流量
          </PrunButton>
        </div>
      </template>
    </FinHeader>

    <template v-if="flowMode === 'gross'">
      <div :class="fin.split">
        <div :class="fin.section">
          <div :class="$style.subHead">产出收入（{{ formatCurrency(detail.revenue) }}）</div>
          <EmptyState v-if="detail.outputs.length === 0">无循环产出。</EmptyState>
          <div v-else :class="fin.tableWrap">
            <table :class="fin.table">
              <thead>
                <tr>
                  <th>物料</th>
                  <th :class="fin.num">日产量</th>
                  <th v-if="!narrow" :class="fin.num">单价</th>
                  <th :class="fin.num">日产值</th>
                  <th v-if="wide" :class="fin.num">占比</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in detail.outputs" :key="item.ticker">
                  <td>
                    <div :class="$style.matCell">
                      <MaterialIcon :ticker="item.ticker" size="medium" />
                      <span>{{ item.ticker }}</span>
                    </div>
                  </td>
                  <td :class="fin.num">{{ fixed02(item.dailyAmount) }}</td>
                  <td v-if="!narrow" :class="fin.num">{{ fixed02(item.unitPrice) }}</td>
                  <td
                    v-floating-tip="
                      narrow
                        ? `单价 ${fixed02(item.unitPrice)} · 占比 ${percent1(item.share)}`
                        : undefined
                    "
                    :class="[fin.num, fin.dataBar]"
                    :style="barStyle(item.share)">
                    {{ fixed0(item.dailyValue) }}
                  </td>
                  <td v-if="wide" :class="fin.num">{{ percent1(item.share) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div :class="fin.section">
          <div :class="$style.subHead">生产原料（{{ formatCurrency(detail.materialCost) }}）</div>
          <EmptyState v-if="detail.productionInputs.length === 0">无生产原料消耗。</EmptyState>
          <div v-else :class="fin.tableWrap">
            <table :class="fin.table">
              <thead>
                <tr>
                  <th>物料</th>
                  <th :class="fin.num">日耗量</th>
                  <th v-if="!narrow" :class="fin.num">单价</th>
                  <th :class="fin.num">日成本</th>
                  <th v-if="wide" :class="fin.num">占比</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in detail.productionInputs" :key="item.ticker">
                  <td>
                    <div :class="$style.matCell">
                      <MaterialIcon :ticker="item.ticker" size="medium" />
                      <span>{{ item.ticker }}</span>
                    </div>
                  </td>
                  <td :class="fin.num">{{ fixed02(item.dailyAmount) }}</td>
                  <td v-if="!narrow" :class="fin.num">{{ fixed02(item.unitPrice) }}</td>
                  <td
                    v-floating-tip="
                      narrow
                        ? `单价 ${fixed02(item.unitPrice)} · 占比 ${percent1(item.share)}`
                        : undefined
                    "
                    :class="[fin.num, fin.dataBar]"
                    :style="barStyle(item.share)">
                    {{ fixed0(item.dailyValue) }}
                  </td>
                  <td v-if="wide" :class="fin.num">{{ percent1(item.share) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </template>

    <template v-else>
      <p :class="fin.note">合并产出、生产原料与劳动力消耗后的净对外流量（抵消基地自产自用）。</p>
      <EmptyState v-if="detail.netMaterials.length === 0">暂无物料流量。</EmptyState>
      <div v-else :class="fin.tableWrap">
        <table :class="fin.table">
          <thead>
            <tr>
              <th>物料</th>
              <template v-if="wide">
                <th :class="fin.num">产出</th>
                <th :class="fin.num">原料</th>
                <th :class="fin.num">劳动力</th>
              </template>
              <th :class="fin.num">净流量</th>
              <th :class="fin.num">日净额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in detail.netMaterials" :key="item.ticker">
              <td>
                <div :class="$style.matCell">
                  <MaterialIcon :ticker="item.ticker" size="medium" />
                  <span>{{ item.ticker }}</span>
                </div>
              </td>
              <template v-if="wide">
                <td :class="fin.num">{{
                  item.outputAmount > 0 ? fixed02(item.outputAmount) : '—'
                }}</td>
                <td :class="fin.num">{{
                  item.inputAmount > 0 ? fixed02(item.inputAmount) : '—'
                }}</td>
                <td :class="fin.num">
                  {{ item.workforceAmount > 0 ? fixed02(item.workforceAmount) : '—' }}
                </td>
              </template>
              <td
                v-floating-tip="
                  wide
                    ? undefined
                    : `产出 ${fixed02(item.outputAmount)} · 原料 ${fixed02(item.inputAmount)} · 人工 ${fixed02(item.workforceAmount)}`
                "
                :class="[fin.num, profitClass(item.netAmount)]">
                {{ signedAmount(item.netAmount) }}
              </td>
              <td :class="[fin.num, profitClass(item.netValue)]">
                {{ signedMoney(item.netValue) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <div :class="fin.split">
      <div :class="fin.section">
        <FinHeader>劳动力成本（{{ formatCurrency(detail.workforceCost) }}）</FinHeader>
        <EmptyState v-if="detail.workforces.length === 0">暂无劳动力数据。</EmptyState>
        <template v-else>
          <div :class="fin.tableWrap">
            <table :class="fin.table">
              <thead>
                <tr>
                  <th>工种</th>
                  <th :class="fin.num">人口 / 需求</th>
                  <th :class="fin.num">满意度</th>
                  <th :class="fin.num">日成本</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="wf in detail.workforces" :key="wf.level">
                  <td>{{ workforceLabel(wf.level) }}</td>
                  <td
                    v-floating-tip="`住房容量 ${wf.capacity}`"
                    :class="[fin.num, wf.population < wf.required && C.ColoredValue.negative]">
                    {{ wf.population }} / {{ wf.required }}
                  </td>
                  <td :class="fin.num">{{ percent0(wf.satisfaction) }}</td>
                  <td :class="fin.num">{{ fixed0(wf.dailyCost) }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-if="detail.workforceNeeds.length > 0" :class="fin.tableWrap">
            <table :class="fin.table">
              <thead>
                <tr>
                  <th>消耗品</th>
                  <th :class="fin.num">日耗量</th>
                  <th v-if="!narrow" :class="fin.num">单价</th>
                  <th :class="fin.num">日成本</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="need in detail.workforceNeeds" :key="need.ticker">
                  <td>
                    <div :class="$style.matCell">
                      <MaterialIcon :ticker="need.ticker" size="medium" />
                      <span>{{ need.ticker }}</span>
                      <span v-if="!need.essential" :class="fin.note">奢</span>
                    </div>
                  </td>
                  <td :class="fin.num">{{ fixed02(need.dailyAmount) }}</td>
                  <td v-if="!narrow" :class="fin.num">{{ fixed02(need.unitPrice) }}</td>
                  <td
                    v-floating-tip="
                      `满意度 ${percent0(need.satisfaction)} · 占比 ${percent1(need.share)}`
                    "
                    :class="[fin.num, fin.dataBar]"
                    :style="barStyle(need.share)">
                    {{ fixed0(need.dailyCost) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>

      <div :class="fin.section">
        <FinHeader>建筑维修折旧（{{ formatCurrency(detail.repairs) }}）</FinHeader>
        <EmptyState v-if="detail.repairGroups.length === 0">无可维修生产/资源建筑。</EmptyState>
        <div v-else :class="fin.tableWrap">
          <table :class="fin.table">
            <thead>
              <tr>
                <th>建筑</th>
                <th :class="fin.num">状况</th>
                <th :class="fin.num">日折旧</th>
                <th v-if="wide" :class="fin.num">当前待修</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="group in detail.repairGroups" :key="group.ticker">
                <td>
                  <div :class="$style.matCell">
                    <BuildingIcon
                      :ticker="group.ticker"
                      :amount="group.count"
                      :class="$style.buiIcon" />
                    <span>{{ group.ticker }} ×{{ group.count }}</span>
                  </div>
                </td>
                <td
                  v-floating-tip="
                    `最低状况 ${percent0(group.minCondition)} · 单栋市价 ${fixed0(group.unitMarketValue)}`
                  "
                  :class="fin.num">
                  {{ percent0(group.avgCondition) }}
                </td>
                <td
                  v-floating-tip="wide ? undefined : `当前待修 ${fixed0(group.currentRepairCost)}`"
                  :class="fin.num">
                  {{ fixed0(group.dailyRepair) }}
                </td>
                <td v-if="wide" :class="fin.num">{{ fixed0(group.currentRepairCost) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p :class="fin.note">
          全部建筑原值 {{ formatCurrency(detail.buildingsMarketValue) }} · 当前净值
          {{ formatCurrency(detail.buildingsNetValue) }}（含核心、住房与仓库）
        </p>
      </div>
    </div>
  </div>
</template>

<style module>
.headerBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
}

.navGroup {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.title {
  font-size: 1.05em;
}

.links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 0.9em;
}

.pricingLink {
  opacity: 0.85;
}

.warnNote {
  margin: 0;
  font-size: 0.9em;
  color: var(--fin-warn);
}

.subHead {
  font-weight: 600;
  opacity: 0.9;
}

.modeSwitch {
  display: inline-flex;
  gap: 4px;
}

.lineCell {
  display: flex;
  align-items: center;
  gap: 6px;
}

.expandSpacer {
  display: inline-block;
  width: 12px;
  flex: none;
}

.buiIcon {
  width: 24px !important;
  height: 24px !important;
  font-size: 9px !important;
  flex: none;
}

.lineMeta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.haltTag {
  display: inline-block;
  padding: 0 4px;
  font-size: 0.75em;
  line-height: 1.5;
  border: 1px solid var(--fin-danger);
  border-radius: 3px;
  color: var(--fin-danger);
  white-space: nowrap;
}

.recipeRow {
  background-image: linear-gradient(var(--fin-fill), var(--fin-fill));
}

.recipeDesc {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 6px;
  font-size: 0.9em;
}

.recipeOut {
  font-weight: 600;
}

.matCell {
  display: flex;
  align-items: center;
  gap: 6px;
}
</style>
