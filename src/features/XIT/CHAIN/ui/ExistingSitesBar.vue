<script setup lang="ts">
import BaseAlias from '@src/components/BaseAlias.vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunButton from '@src/components/PrunButton.vue';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { fixed2 } from '@src/utils/format';
import type { ChainExistingSite } from '../domain/types';
import { useChainStoreContext } from '../state/use-chain-store';
import { cogcShortName, fmtProfit } from './formatters';
import s from './CHAIN.module.css';

const store = useChainStoreContext();
const { planetData, existingSiteIds, allowNewBases, allowExpandExisting, isPureRetrofit } = store;

// Collapsed by default into ONE compact strip
const expanded = ref(false);

const existingSites = computed(() => planetData.existingSites.value);

const selectedPreRetrofitAvgProfit = computed<number | undefined>(() => {
  if (existingSiteIds.value.length === 0) {
    return undefined;
  }
  const idSet = new Set(existingSiteIds.value.map(id => id.toUpperCase()));
  const selected = existingSites.value.filter(site => idSet.has(site.planetId.toUpperCase()));
  if (selected.length === 0 || !selected.some(site => site.currentDailyProfit !== undefined)) {
    return undefined;
  }
  const total = selected.reduce(
    (sum, site) =>
      sum +
      (site.currentDailyProfit !== undefined && Number.isFinite(site.currentDailyProfit)
        ? site.currentDailyProfit
        : 0),
    0,
  );
  return total / selected.length;
});

function toggleExpanded() {
  expanded.value = !expanded.value;
  if (expanded.value && !sitesStore.fetched.value && !planetData.sitesBusy.value) {
    void store.loadExistingSites();
  }
}

const siteBuildingsText = (site: ChainExistingSite) =>
  site.buildings.length > 0
    ? site.buildings.map(b => `${b.ticker}×${b.count}`).join('、')
    : '无建筑';

const siteFertilityText = (site: ChainExistingSite) => {
  if (site.fertility === undefined) {
    return '未知';
  }
  return site.fertility <= -1 ? '不可耕' : fixed2(site.fertility);
};
</script>

<template>
  <section :class="[s.deck, existingSiteIds.length > 0 ? s.sitesBarActive : s.sitesBar]">
    <div :class="[s.deckRow, s.row, s.between]">
      <span :class="s.row">
        <template v-if="existingSiteIds.length === 0">
          <strong>现有基地：</strong>
          <span :class="s.muted">未勾选（纯新规划）</span>
        </template>
        <template v-else>
          <strong>现有基地：</strong>
          <span :class="[s.pill, s.tGood]">
            已选 {{ existingSiteIds.length }}
            <template v-if="existingSites.length > 0"> / {{ existingSites.length }}</template> 座
          </span>
          <span :class="[s.pill, isPureRetrofit ? s.tWarn : s.tAccent]">
            {{ isPureRetrofit ? '纯改造' : '混合扩展' }}
          </span>
          <span v-if="selectedPreRetrofitAvgProfit !== undefined" :class="s.pill">
            改造前均利 {{ fmtProfit(selectedPreRetrofitAvgProfit) }}/天
          </span>
          <label
            :class="s.check"
            title="开启后：已选现有基地与候选新星按统一经济标尺同台竞争，不足时自动新建补齐；关闭后：严格仅在已选现有基地内改造并按基地数上限剪枝">
            <input v-model="allowNewBases" type="checkbox" />
            允许自动新建补齐
          </label>
          <label
            :class="s.check"
            title="关闭时既有基地按当前面积装箱；开启后允许增购许可扩地至 500m²">
            <input v-model="allowExpandExisting" type="checkbox" />
            允许扩地至 500m²
          </label>
        </template>
      </span>
      <span :class="s.row">
        <PrunButton dark @click="toggleExpanded">
          {{ expanded ? '收起' : existingSiteIds.length === 0 ? '选择现有基地' : '展开选择' }}
        </PrunButton>
      </span>
    </div>

    <div v-if="expanded" :class="[s.deckRow, s.col]">
      <div :class="[s.row, s.between]">
        <span :class="s.muted">
          {{
            existingSiteIds.length === 0
              ? '勾选现有基地以参与改造或混合竞争选星；不勾选则为纯新规划。'
              : isPureRetrofit
                ? '当前为纯改造模式：仅使用所选现有基地，超出基地数上限的低价值上游将自动转为外购。'
                : '当前为混合扩展模式：所选现有基地与候选新星同台按日利润与建材节省竞争，其余基地自动推荐新星。'
          }}
        </span>
        <span :class="s.row">
          <PrunButton
            v-if="existingSites.length > 0 && existingSiteIds.length < existingSites.length"
            dark
            @click="store.selectAllExistingSites()">
            全选
          </PrunButton>
          <PrunButton v-if="existingSiteIds.length > 0" dark @click="store.clearExistingSites()">
            清空
          </PrunButton>
          <PrunButton
            dark
            :disabled="planetData.sitesBusy.value"
            @click="store.loadExistingSites()">
            {{ planetData.sitesBusy.value ? '读取中…' : '重新读取现有基地' }}
          </PrunButton>
        </span>
      </div>

      <div v-if="planetData.sitesBusy.value" :class="s.row">
        <LoadingSpinner />
        <span :class="s.muted">正在读取现有基地与星球环境…</span>
      </div>
      <div v-else-if="planetData.sitesErr.value" :class="[s.banner, s.tDanger]">
        {{ planetData.sitesErr.value }}
      </div>
      <div v-else-if="existingSites.length === 0" :class="[s.banner, s.tWarn]">
        未读取到现有基地数据。请确认已登录并打开基地列表后重试。
      </div>
      <div v-else :class="s.siteGrid">
        <button
          v-for="site in existingSites"
          :key="site.siteId"
          type="button"
          :aria-pressed="store.isExistingSiteSelected(site.planetId)"
          :class="[s.siteChip, store.isExistingSiteSelected(site.planetId) && s.siteChipActive]"
          @click="store.toggleExistingSite(site.planetId)">
          <span :class="[s.siteLine, s.row, s.between]">
            <span :class="s.row">
              <strong>{{ site.planetId }}</strong>
              <span v-if="site.planetName && site.planetName !== site.planetId">
                {{ site.planetName }}
              </span>
              <BaseAlias :site-id="site.siteId" />
            </span>
            <span :class="s.row">
              <span
                v-if="site.currentDailyProfit !== undefined"
                :class="[
                  s.pill,
                  site.currentDailyProfit > 0
                    ? s.tGood
                    : site.currentDailyProfit < 0
                      ? s.tDanger
                      : '',
                ]">
                现利 {{ fmtProfit(site.currentDailyProfit) }}/天
              </span>
              <span :class="[s.pill, site.cogcIndustries.length > 0 ? s.tGood : '']">
                CoGC
                {{
                  site.cogcIndustries.length > 0
                    ? site.cogcIndustries.map(cogcShortName).join('/')
                    : '无'
                }}
              </span>
              <span :class="[s.pill, store.isExistingSiteSelected(site.planetId) ? s.tGood : '']">
                {{ store.isExistingSiteSelected(site.planetId) ? '已选' : '可选' }}
              </span>
            </span>
          </span>
          <span :class="[s.siteLine, s.row]">
            <span>面积 {{ site.usedArea }}/{{ site.area }}㎡</span>
            <span>许可 {{ site.investedPermits }}/{{ site.maximumPermits }}</span>
            <span>建筑 {{ siteBuildingsText(site) }}</span>
          </span>
          <span :class="[s.siteLine, s.muted]">
            肥力 {{ siteFertilityText(site) }} · 矿藏 {{ site.resources.join('、') || '无' }}
          </span>
        </button>
      </div>
    </div>
  </section>
</template>
