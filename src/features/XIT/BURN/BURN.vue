<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import filterToolbarStyle from '@src/components/filter-toolbar.module.css';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { BurnValues, getPlanetBurn, MaterialBurn } from '@src/core/burn';
import { comparePlanets } from '@src/core/game-lookups';
import BurnSection from '@src/features/XIT/BURN/BurnSection.vue';
import { useBurnTileState, useBurnFilters } from '@src/features/XIT/BURN/burn-state';
import Tooltip from '@src/components/Tooltip.vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import MaterialRow from '@src/features/XIT/BURN/MaterialRow.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { countDays, type BurnReportSection } from '@src/features/XIT/BURN/utils';
import { filterBurnValues, mergeBurnValues } from '@src/features/XIT/BURN/burn-totals';
import { useExchangeBurn } from '@src/features/XIT/BURN/use-exchange-burn';
import {
  exchangeBurnParameters,
  openExchangeBurnGenerator,
  pendingExchangeBurnQuote,
} from '@src/features/XIT/BURN/exchange-burn-actions';
import InlineFlex from '@src/components/InlineFlex.vue';
import { querySites } from '@src/features/XIT/shared/site-query';

const parameters = useXitParameters();
const isExchange = parameters[0]?.toUpperCase() === 'CX';
const {
  section: exchangeSection,
  needs: exchangeNeeds,
  notice: exchangeNotice,
} = useExchangeBurn(isExchange ? parameters[1] : undefined, filterBurn);

// 用于整体消耗的虚拟基地。
const overall: PrunApi.Site = {} as PrunApi.Site;

const queryResult = computed(() => {
  if (!sitesStore.all.value) {
    return undefined;
  }

  return querySites(parameters, {
    includeOverall: true,
    overallSite: overall,
  });
});

const red = useBurnTileState('red');
const yellow = useBurnTileState('yellow');
const green = useBurnTileState('green');
const inf = useBurnTileState('inf');
const prod = useBurnTileState('prod');
const wf = useBurnTileState('wf');
const io = useBurnTileState('io');
const filters = useBurnFilters();

function filterBurn(burn: BurnValues): BurnValues {
  return filterBurnValues(burn, filters.value.prod, filters.value.wf);
}

const planetBurn = computed(() => {
  if (queryResult.value === undefined) {
    return undefined;
  }

  const filtered = queryResult.value.sites
    .filter(x => x !== overall)
    .map(getPlanetBurn)
    .filter(x => x !== undefined)
    .map(x => ({ ...x, burn: filterBurn(x.burn) }));
  if (filtered.length <= 1) {
    return filtered;
  }

  filtered.sort((a, b) => {
    const daysA = countDays(a.burn);
    const daysB = countDays(b.burn);
    if (daysA !== daysB) {
      return daysA - daysB;
    }
    return comparePlanets(a.naturalId, b.naturalId);
  });

  const overallSection = {
    burn: mergeBurnValues(filtered.map(x => x.burn)),
    planetName: '总览',
    naturalId: '',
    storeId: '',
    siteId: '',
  };

  if (queryResult.value.overallOnly) {
    return [overallSection];
  }
  const sections = filtered.slice();
  if (queryResult.value.includeOverall) {
    sections.push(overallSection);
  }
  return sections;
});

const showPlanetActButtons = computed(
  () => (planetBurn.value?.filter(x => x.naturalId).length ?? 0) > 1,
);

const sections = computed<BurnReportSection[] | undefined>(() => {
  if (!isExchange) {
    return planetBurn.value;
  }
  const section = exchangeSection.value;
  return section === undefined || Object.keys(section.burn).length === 0 ? [] : [section];
});

const fakeBurn: MaterialBurn = {
  dailyAmount: -100000,
  daysLeft: 10,
  inventory: 100000,
  type: 'input',
  input: 100000,
  output: 100000,
  workforce: 0,
  remainingAllocation: 0,
};

const rat = materialsStore.getByTicker('RAT')!;

const expand = useBurnTileState('expand');

const anyExpanded = computed(() => expand.value.length > 0);

function onExpandAllClick() {
  if (expand.value.length > 0) {
    expand.value = [];
  } else {
    expand.value = sections.value?.map(x => x.naturalId) ?? [];
  }
}

// 单星球比价用 XIT CBUY <星球编码>。
const trialNaturalId = computed(() => {
  if (isExchange) {
    return undefined;
  }
  const planets = planetBurn.value;
  if (!planets || planets.length !== 1 || !planets[0].naturalId) {
    return undefined;
  }
  return planets[0].naturalId;
});

function onTrialClick() {
  const code = exchangeSection.value?.exchangeCode;
  if (isExchange && code !== undefined && exchangeNeeds.value !== undefined) {
    const command = exchangeBurnParameters(code, prod.value, wf.value);
    pendingExchangeBurnQuote.value = command;
    void showBuffer(`XIT CBUY ${command}`);
    return;
  }
  if (trialNaturalId.value) {
    showBuffer(`XIT CBUY ${trialNaturalId.value}`);
  }
}

// ACT 与「比价」同条件：只有单星球或 CX BURN 才有明确的目标基地 / 仓库。
function onActClick() {
  const code = exchangeSection.value?.exchangeCode;
  if (isExchange && code !== undefined) {
    openExchangeBurnGenerator(code, prod.value, wf.value);
    return;
  }
  const planet = trialNaturalId.value ? planetBurn.value?.[0] : undefined;
  if (planet !== undefined) {
    showBuffer(`XIT BURNGEN ${planet.planetName}`);
  }
}
</script>

<template>
  <div v-if="isExchange && exchangeSection === undefined">{{ exchangeNotice }}</div>
  <LoadingSpinner v-else-if="sections === undefined" />
  <template v-else>
    <div :class="[C.ComExOrdersPanel.filter, filterToolbarStyle.toolbar, $style.burnFilter]">
      <RadioItem v-model="red" horizontal>红色</RadioItem>
      <RadioItem v-model="yellow" horizontal>黄色</RadioItem>
      <RadioItem v-model="green" horizontal>绿色</RadioItem>
      <RadioItem v-model="inf" horizontal>无限</RadioItem>
      <div :class="$style.separator" />
      <RadioItem
        v-model="prod"
        horizontal
        :class="$style.radioItemWithTooltip"
        data-tooltip="切换生产消耗的材料。关闭时，仅隐藏生产中使用的材料。"
        data-tooltip-position="bottom">
        生产
      </RadioItem>
      <RadioItem
        v-model="wf"
        horizontal
        :class="$style.radioItemWithTooltip"
        data-tooltip="切换劳动力消耗的材料。关闭时，仅隐藏劳动力消耗的材料。"
        data-tooltip-position="bottom">
        劳动力
      </RadioItem>
      <div :class="$style.separator" />
      <RadioItem v-model="io" horizontal>I/O</RadioItem>
      <div :class="$style.spacer" />
      <PrunButton
        v-if="isExchange || trialNaturalId"
        dark
        :disabled="isExchange && exchangeSection === undefined"
        @click="onActClick"
        >ACT</PrunButton
      >
      <PrunButton
        v-if="isExchange || trialNaturalId"
        primary
        :class="$style.compareButton"
        :disabled="isExchange && (exchangeNeeds === undefined || (!prod && !wf))"
        :data-tooltip="
          isExchange
            ? '按需要量对比各交易所实时采购成本'
            : '按需要量对比各交易所实时采购成本，可在比价页选择是否按限仓购买'
        "
        data-tooltip-position="top"
        @click="onTrialClick"
        >比价购买</PrunButton
      >
    </div>
    <p v-if="isExchange && exchangeNotice" role="status">{{ exchangeNotice }}</p>
    <table>
      <thead>
        <tr>
          <th v-if="sections.length > 1" :class="$style.expand" @click="onExpandAllClick">
            {{ anyExpanded ? '-' : '+' }}
          </th>
          <th v-else />
          <th>库存</th>
          <template v-if="io">
            <th>输入</th>
            <th>输出</th>
            <th>净变化</th>
          </template>
          <th v-else>
            <InlineFlex>
              消耗
              <Tooltip position="bottom" tooltip="每天消耗的材料量。" />
            </InlineFlex>
          </th>
          <th>
            <InlineFlex>
              需要
              <Tooltip
                position="bottom"
                tooltip="补足到设定天数的缺口。受基地仓储上限约束时，另显示限仓量。" />
            </InlineFlex>
          </th>
          <th>天数</th>
        </tr>
      </thead>
      <tbody :class="$style.fakeRow">
        <MaterialRow always-visible :burn="fakeBurn" :material="rat" />
      </tbody>
      <BurnSection
        v-for="burn in sections"
        :key="burn.planetName"
        :can-minimize="sections.length > 1"
        :show-act="showPlanetActButtons"
        :burn="burn" />
    </table>
  </template>
</template>

<style module>
/* 「比价」被 .spacer 推到工具栏最右。原来留 16px 时按钮比下方表格右缘
   缩进一大截，视觉不统一。但窗口宽度不同时，6px 的自定义垂直滚动条轨道
   （ScrollView__track-vertical）会横向压进内容区最多约 9px：留 4px 时
   实测按钮最右 5px 正好被轨道盖住并截走点击（轨道在更高层 stacking
   context，单靠按钮 z-index 提不上去）。10px 是在最窄实测窗口下也能让
   按钮整体停在轨道左侧的最小留白，同时比原来的 16px 右移了 6px。 */
.burnFilter {
  padding-right: 10px !important;
  box-sizing: border-box;
}

/* 按钮抬到轨道之上作为附加保险：宽窗口下轨道不压进内容区时，按钮中心
   与右缘都能稳定命中；窄窗口下则由上面的 10px 留白从几何上避开。 */
.compareButton {
  position: relative;
  z-index: 3;
}

.fakeRow {
  visibility: collapse;
}

.spacer {
  flex: 1;
}

.separator {
  width: 1px;
  align-self: stretch;
  background-color: #2b485a;
  margin: 0 0.25rem;
}

.expand {
  text-align: center;
  cursor: pointer;
  user-select: none;
  font-size: 12px;
  padding-left: 18px;
  font-weight: bold;
}

.radioItemWithTooltip {
  padding: 0;
}

/* 悬浮说明的指示三角已由 refined-prun.css 的全局 [data-tooltip]::after
   规则统一隐藏（覆盖 ⓘ 图标、比价按钮、生产/劳动力等所有触发元素），
   这里不再逐处打补丁；::before 说明文字框保持原样。 */
</style>
