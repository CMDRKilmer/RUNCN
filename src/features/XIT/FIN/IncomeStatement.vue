<script setup lang="ts">
import {
  EXPENSE_GROUPS,
  expenseGroupOf,
  type ExpenseGroup,
} from '@src/core/accounting/account-labels';
import {
  estimatedDailyProfit,
  netProfit,
  statement,
  type Statement,
} from '@src/core/finance/model';
import RowExpandButton from '@src/components/RowExpandButton.vue';
import Tooltip from '@src/components/Tooltip.vue';
import EmptyState from './parts/EmptyState.vue';
import StatCard from './parts/StatCard.vue';
import FinHeader from './FinHeader.vue';
import fin from './fin.module.css';
import { money } from './format';
import { useFinContext } from './fin-context';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import { percent1 } from '@src/utils/format';

const context = useFinContext();

// 列顺序固定为「选中期 → 上一期 → 上上期」，与原生利润表的阅读方向一致。
const MAX_COLUMNS = 3;
const COLUMN_LABELS = ['本期', '上期', '上上期'];

interface Column {
  period: number;
  header: string;
  revenue: Statement;
  expense: Statement;
  net: number | undefined;
}

const columns = computed<Column[]>(() => {
  const all = context.available.value;
  const selected = context.period.value;
  const start = selected === undefined ? all.length - 1 : all.indexOf(selected);
  if (start < 0) {
    return [];
  }
  const result: Column[] = [];
  for (let i = start; i >= 0 && result.length < MAX_COLUMNS; i--) {
    const period = all.at(i);
    if (period === undefined) {
      continue;
    }
    result.push({
      period,
      header: `${COLUMN_LABELS[result.length]}（P${period}）`,
      revenue: statement(period, 'revenue'),
      expense: statement(period, 'expense'),
      net: netProfit(period).value,
    });
  }
  return result;
});

// 窄屏降列：XS 只留本期 + 占比，S 加上期，M 及以上全显示并带合计。
const tier = context.tier;
const visibleCount = computed(() => (tier.value === 'xs' ? 1 : tier.value === 's' ? 2 : 3));
const shown = computed(() => columns.value.slice(0, visibleCount.value));
const showTotal = computed(() => tier.value === 'm' || tier.value === 'l');
const showShare = computed(() => tier.value === 'xs');
const colCount = computed(
  () => 1 + shown.value.length + (showTotal.value ? 1 : 0) + (showShare.value ? 1 : 0),
);

interface Row {
  type: number;
  name: string;
  hint?: string;
  group: ExpenseGroup;
  values: (number | undefined)[];
  total: number;
}

// 各期的科目集合不一定相同，按科目类型取并集；某期没发生就是 undefined，
// 不能填 0——那会把「没有数据」显示成零。
function buildRows(statements: Statement[], groupOf: (type: number) => ExpenseGroup): Row[] {
  const rows = new Map<number, Row>();
  for (let i = 0; i < statements.length; i++) {
    for (const line of statements[i].lines) {
      const row = rows.get(line.type) ?? {
        type: line.type,
        name: line.name,
        hint: line.hint,
        group: groupOf(line.type),
        values: statements.map(() => undefined),
        total: 0,
      };
      row.values[i] = line.value.value;
      row.total += line.value.value ?? 0;
      rows.set(line.type, row);
    }
  }
  return [...rows.values()].sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
}

const revenueRows = computed(() =>
  buildRows(
    columns.value.map(x => x.revenue),
    () => 'other',
  ),
);

const expenseRows = computed(() =>
  buildRows(
    columns.value.map(x => x.expense),
    expenseGroupOf,
  ),
);

interface Group {
  id: ExpenseGroup;
  name: string;
  hint?: string;
  rows: Row[];
  totals: (number | undefined)[];
}

// 期间存在但整组没有发生额时小计是 0；期间不存在时保持 undefined。
const revenueExists = computed(() => columns.value.map(x => x.revenue.period !== undefined));
const expenseExists = computed(() => columns.value.map(x => x.expense.period !== undefined));

const revenueTotals = computed(() =>
  columns.value.map((column, i) =>
    revenueExists.value[i] ? column.revenue.total.value : undefined,
  ),
);

const expenseTotals = computed(() =>
  columns.value.map((column, i) =>
    expenseExists.value[i] ? column.expense.total.value : undefined,
  ),
);

function groupTotals(rows: Row[]): (number | undefined)[] {
  return columns.value.map((_, i) => {
    if (!expenseExists.value[i]) {
      return undefined;
    }
    let total = 0;
    for (const row of rows) {
      total += row.values[i] ?? 0;
    }
    return total;
  });
}

const expenseGroups = computed<Group[]>(() => {
  const buckets = new Map<ExpenseGroup, Row[]>();
  for (const row of expenseRows.value) {
    const bucket = buckets.get(row.group) ?? [];
    bucket.push(row);
    buckets.set(row.group, bucket);
  }
  return EXPENSE_GROUPS.filter(x => buckets.has(x.id)).map(group => {
    const rows = buckets.get(group.id) ?? [];
    return { id: group.id, name: group.name, hint: group.hint, rows, totals: groupTotals(rows) };
  });
});

// 分组默认：窄屏折叠成「分组名 + 小计」，其余展开；玩家点过之后以玩家为准。
const overrides = ref(new Map<ExpenseGroup, boolean>());

function isOpen(id: ExpenseGroup) {
  return overrides.value.get(id) ?? tier.value !== 'xs';
}

function toggle(id: ExpenseGroup, open: boolean) {
  const next = new Map(overrides.value);
  next.set(id, open);
  overrides.value = next;
}

/** 跨期合计：跳过缺失期，全缺则 undefined。 */
function sumColumns(values: readonly (number | undefined)[]): number | undefined {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length === 0 ? undefined : present.reduce((a, b) => a + b, 0);
}

// 数据条与占比都只看选中期（第一列）：值占该大类合计的比例，负数取绝对值。
function shareOf(value: number | undefined, total: number | undefined) {
  if (value === undefined || total === undefined || total === 0) {
    return undefined;
  }
  return Math.min(Math.abs(value / total), 1);
}

function barStyle(value: number | undefined, total: number | undefined) {
  const share = shareOf(value, total);
  return share === undefined ? undefined : { '--share': `${share * 100}%` };
}

function shareText(value: number | undefined, total: number | undefined) {
  const share = shareOf(value, total);
  return share === undefined ? '—' : percent1(share);
}

function netClass(value: number | undefined) {
  if (value === undefined) {
    return undefined;
  }
  return { [C.ColoredValue.positive]: value > 0, [C.ColoredValue.negative]: value < 0 };
}

// 对照只针对选中期：估算日利润是当前速率，没有历史期口径。
const selectedColumn = computed(() => columns.value.at(0));
const estimatedValue = computed(() => estimatedDailyProfit().value);
const revenueNow = computed(() => revenueTotals.value.at(0));
const expenseNow = computed(() => expenseTotals.value.at(0));
const margin = computed(() => {
  const net = selectedColumn.value?.net;
  const revenue = revenueNow.value;
  return net === undefined || revenue === undefined || revenue === 0 ? undefined : net / revenue;
});

const COMPARE_TIP =
  '两者口径不同：已入账利润是游戏结转到会计期间的数据；估算日利润是按当前基地产量与价格模型推的日速率。' +
  '缺少劳动力或价格数据的基地无法估算，估算值只含可估算的基地。这里只并排展示，不解释差额。';
</script>

<template>
  <div :class="fin.page">
    <EmptyState v-if="columns.length === 0">
      正在获取会计期间数据…（若长时间为空，可点顶部「刷新数据」或打开一次原生 <b>FIN</b>）
    </EmptyState>
    <template v-else-if="selectedColumn">
      <div :class="fin.grid">
        <StatCard
          hero
          :label="`已入账利润（P${selectedColumn.period}）`"
          :value="money(selectedColumn.net)"
          :value-class="netClass(selectedColumn.net)" />
        <StatCard label="收入" :value="money(revenueNow)" />
        <StatCard label="支出" :value="money(expenseNow)" />
        <StatCard
          label="利润率"
          :value="margin === undefined ? '—' : percent1(margin)"
          :value-class="netClass(margin)" />
      </div>

      <div :class="fin.tableWrap">
        <table :class="fin.table">
          <thead>
            <tr>
              <th>科目</th>
              <th v-for="column in shown" :key="column.period" :class="fin.num">
                {{ column.header }}
              </th>
              <th v-if="showShare" :class="fin.num">占比</th>
              <th v-if="showTotal" :class="fin.num">合计</th>
            </tr>
          </thead>
          <tbody>
            <tr :class="fin.tableSection">
              <td :colspan="colCount">收入</td>
            </tr>
            <tr v-for="row in revenueRows" :key="row.type">
              <td v-floating-tip="row.hint">{{ row.name }}</td>
              <td
                v-for="(value, i) in row.values.slice(0, visibleCount)"
                :key="i"
                :class="[fin.num, i === 0 && fin.dataBar]"
                :style="i === 0 ? barStyle(value, revenueNow) : undefined">
                {{ money(value) }}
              </td>
              <td v-if="showShare" :class="fin.num">{{ shareText(row.values[0], revenueNow) }}</td>
              <td v-if="showTotal" :class="fin.num">{{ money(row.total) }}</td>
            </tr>
            <tr :class="fin.tableSubtotal">
              <td>收入合计</td>
              <td
                v-for="(value, i) in revenueTotals.slice(0, visibleCount)"
                :key="i"
                :class="fin.num">
                {{ money(value) }}
              </td>
              <td v-if="showShare" :class="fin.num">—</td>
              <td v-if="showTotal" :class="fin.num">{{ money(sumColumns(revenueTotals)) }}</td>
            </tr>

            <tr :class="fin.tableSection">
              <td :colspan="colCount">支出</td>
            </tr>
            <template v-for="group in expenseGroups" :key="group.id">
              <tr
                :class="[fin.tableGroup, fin.clickable]"
                @click="toggle(group.id, !isOpen(group.id))">
                <td v-floating-tip="group.hint">
                  <RowExpandButton
                    :model-value="isOpen(group.id)"
                    @update:model-value="toggle(group.id, $event ?? false)"
                    @click.stop />
                  {{ group.name }}
                </td>
                <td
                  v-for="(value, i) in group.totals.slice(0, visibleCount)"
                  :key="i"
                  :class="fin.num">
                  {{ money(value) }}
                </td>
                <td v-if="showShare" :class="fin.num">{{
                  shareText(group.totals[0], expenseNow)
                }}</td>
                <td v-if="showTotal" :class="fin.num">{{ money(sumColumns(group.totals)) }}</td>
              </tr>
              <template v-if="isOpen(group.id)">
                <tr v-for="row in group.rows" :key="row.type">
                  <td v-floating-tip="row.hint" :class="fin.indent">{{ row.name }}</td>
                  <td
                    v-for="(value, i) in row.values.slice(0, visibleCount)"
                    :key="i"
                    :class="[fin.num, i === 0 && fin.dataBar]"
                    :style="i === 0 ? barStyle(value, expenseNow) : undefined">
                    {{ money(value) }}
                  </td>
                  <td v-if="showShare" :class="fin.num">
                    {{ shareText(row.values[0], expenseNow) }}
                  </td>
                  <td v-if="showTotal" :class="fin.num">{{ money(row.total) }}</td>
                </tr>
              </template>
            </template>
            <tr :class="fin.tableSubtotal">
              <td>支出合计</td>
              <td
                v-for="(value, i) in expenseTotals.slice(0, visibleCount)"
                :key="i"
                :class="fin.num">
                {{ money(value) }}
              </td>
              <td v-if="showShare" :class="fin.num">—</td>
              <td v-if="showTotal" :class="fin.num">{{ money(sumColumns(expenseTotals)) }}</td>
            </tr>
            <tr :class="fin.tableTotal">
              <td>已入账利润</td>
              <td
                v-for="column in shown"
                :key="column.period"
                :class="[fin.num, netClass(column.net)]">
                {{ money(column.net) }}
              </td>
              <td v-if="showShare" :class="fin.num">—</td>
              <td v-if="showTotal" :class="fin.num">
                {{ money(sumColumns(columns.map(x => x.net))) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div :class="fin.sectionHead">
        <FinHeader>已入账与估算对照（{{ selectedColumn.header }}）</FinHeader>
        <Tooltip :tooltip="COMPARE_TIP" position="bottom" />
      </div>
      <div :class="$style.compare">
        <StatCard
          label="已入账利润（会计账）"
          :value="money(selectedColumn.net)"
          :value-class="netClass(selectedColumn.net)" />
        <span :class="$style.unequal" aria-hidden="true">≠</span>
        <StatCard
          :class="fin.estimate"
          label="估算日利润（模型估算）"
          :value="money(estimatedValue)"
          :value-class="netClass(estimatedValue)" />
      </div>
      <p :class="fin.note">
        收入与支出为游戏会计期间余额（科目期末余额即当期发生额）；未收录的科目显示为「科目 #编号」。
      </p>
    </template>
  </div>
</template>

<style module>
.compare {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 8px;
}

.unequal {
  font-size: 1.4em;
  opacity: 0.6;
}
</style>
