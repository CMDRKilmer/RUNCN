<script setup lang="ts">
import { useId } from 'vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import PrunButton from '@src/components/PrunButton.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import { EXPERT_BONUSES } from '@src/core/experts';
import { corporationProjectsStore } from '@src/infrastructure/prun-api/data/corporation';
import { percent1 } from '@src/utils/format';
import { resolveConfigAddedPermits } from '../domain/efficiency';
import { DEFAULT_EXPERTS } from '../domain/types';
import { useChainStoreContext } from '../state/use-chain-store';
import {
  clampInt,
  fmtHqSummary,
  MARKET_SHARE_OPTIONS,
  MODE_OPTIONS,
  PRICE_MODE_OPTIONS,
} from './formatters';
import s from './CHAIN.module.css';

const store = useChainStoreContext();
const {
  uiConfig,
  exchangeOptions,
  termRows,
  quickAdd,
  targets,
  knownTickers,
  ready,
  showAdv,
  hasAnyOverride,
  savedChainPlans,
  savedChainPlan,
  restorePlanId,
  companyHq,
  autoCorpHqId,
  manualCorpHqPlanet,
  corpHqPlanetId,
  corpHqPlanetMatch,
  corpHqSummary,
  existingSiteIds,
  allowNewBases,
  isPureRetrofit,
  plan,
  planningBusy,
  activeCfg,
  planetData,
} = store;

const tickerListId = `rp-chain-tickers-${useId()}`;

const advChecks = [
  ['mergeMine', '开采与原矿处理可合并基地', '允许将原料采矿与原矿加工合并到同一座基地'],
  [
    'preferDedicatedBuildings',
    '同厂优先（不混建无关建筑）',
    '开启后仅将相同建筑或垂直上下游产线放在同一座基地，不把无关建筑混建到一起（可能增加基地数）',
  ],
  ['fillSto', '边角空地零成本补 STO', '用剩余面积自动补充仓库以延长库存周期'],
  ['normalOnly', '仅三正常星', '仅筛选重力/气压/温度全正常的岩石星'],
  ['allowGas', '允许气态星', '允许推荐气态行星（需额外环境建材）'],
  ['reqUnemp', '要求失业人口充足', '仅筛选当前失业人口满足基地需求的星球'],
] as const;

const cogcPolicyBadge = computed(() => {
  if (isPureRetrofit.value) {
    return { text: 'CoGC 按现有基地实际加成', cls: s.tWarn };
  }
  if (existingSiteIds.value.length > 0 && allowNewBases.value) {
    return { text: 'CoGC 现有固定 / 新星自动匹配', cls: s.tGood };
  }
  return { text: 'CoGC 自动匹配 (+25%)', cls: s.tGood };
});

function readInt(e: Event, min: number, max: number, prev: number): number {
  const el = e.target as HTMLInputElement;
  const v = clampInt(el.value, min, max, prev);
  el.value = String(v);
  return v;
}

function onBaseCountInput(r: { baseCount: number }, e: Event) {
  const raw = (e.target as HTMLInputElement).value.trim();
  if (!raw) {
    return;
  }
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1) {
    r.baseCount = clampInt(n, 1, 64, r.baseCount);
  }
}
</script>

<template>
  <section :class="s.deck">
    <div :class="[s.deckRow, s.row]">
      <label :class="s.field">
        <span :class="s.lbl">优化策略</span>
        <SelectInput v-model="uiConfig.mode" :options="MODE_OPTIONS" :width="134" />
      </label>
      <label :class="s.field">
        <span :class="s.lbl">交易所</span>
        <SelectInput v-model="uiConfig.exchange" :options="exchangeOptions" :width="92" />
      </label>
      <label :class="s.field">
        <span :class="s.lbl">行情口径</span>
        <SelectInput v-model="uiConfig.priceMode" :options="PRICE_MODE_OPTIONS" :width="144" />
      </label>
      <label :class="[s.field, s.numMd]" title="低于此日净利润的上游基地直接剪枝为外购">
        <span :class="s.lbl">单基最低利/天</span>
        <NumberInput v-model="uiConfig.minSingle" :min="0" />
      </label>
      <label :class="s.field" title="非终端多余产物最多按交易所日均成交量的该比例计入有效外销收入">
        <span :class="s.lbl">余量吃货上限</span>
        <SelectInput v-model="uiConfig.mktShare" :options="MARKET_SHARE_OPTIONS" :width="138" />
      </label>
      <span :class="s.row">
        <PrunButton primary :disabled="!ready" @click="store.startPlanning()">
          {{ planningBusy ? '计算中…' : '规划' }}
        </PrunButton>
        <span v-if="planningBusy && plan" :class="[s.pill, s.tAccent]">计算中…</span>
        <PrunButton
          dark
          :disabled="targets.length === 0"
          title="将整套产业链规划（目标产物、参数、微调与选星）保存至 XIT JH，下次可重新读取"
          @click="store.saveToJH($event)">
          保存规划至 JH
        </PrunButton>
        <select
          v-if="savedChainPlans.length > 0"
          v-model="restorePlanId"
          :class="[s.sel, s.selSaved]"
          title="选择已保存在 XIT JH 中的产业链规划">
          <option v-for="p in savedChainPlans" :key="p.id" :value="p.id">
            {{ p.name }}
          </option>
        </select>
        <PrunButton
          dark
          :disabled="savedChainPlans.length === 0 || !restorePlanId"
          :title="
            savedChainPlans.length === 0
              ? '尚未保存产业链规划，点击左侧「保存规划至 JH」后即可在此或 XIT JH 中恢复'
              : '读取选中的已保存产业链规划并恢复全部参数、微调与选星'
          "
          @click="store.restoreFromJH()">
          恢复规划
        </PrunButton>
        <PrunButton dark @click="showAdv = !showAdv">
          {{ showAdv ? '收起参数' : '高级参数' }}
        </PrunButton>
        <PrunButton v-if="hasAnyOverride" dark @click="store.resetAllOverrides()">
          重置微调
        </PrunButton>
        <span
          v-if="savedChainPlan"
          :class="[s.pill, s.tGood]"
          :title="`已关联 XIT JH 产业链规划：${savedChainPlan.name}`">
          方案：{{ savedChainPlan.name }}
        </span>
      </span>
    </div>

    <div :class="[s.deckRow, s.col]">
      <datalist :id="tickerListId">
        <option v-for="t in knownTickers" :key="t" :value="t" />
      </datalist>
      <div :class="[s.row, s.between]">
        <span :class="s.lbl">
          <strong>终端产物基地</strong>（已设 {{ targets.length }} 个 ·
          低于单基最低利的上游基地直接剪枝）
        </span>
        <span :class="s.row">
          <input
            v-model="quickAdd"
            :class="s.tickerInput"
            :list="tickerListId"
            placeholder="新增如 HCB"
            @keydown.enter="store.addRow(quickAdd, true)" />
          <PrunButton dark @click="store.addRow(quickAdd)">+ 添加终端基地</PrunButton>
        </span>
      </div>
      <div :class="s.row">
        <div v-for="r in termRows" :key="r.uid" :class="s.termChip">
          <MaterialIcon v-if="r.ticker" :ticker="r.ticker" size="inline" />
          <input
            :value="r.draft"
            :class="s.tickerInput"
            :list="tickerListId"
            placeholder="物料如 HCB"
            @input="store.onRowIn(r, ($event.target as HTMLInputElement).value)"
            @keydown.enter="store.commitRow(r)"
            @change="store.commitRow(r)" />
          <select v-model="r.mode" :class="[s.sel, s.selMode]" @change="store.onRowModeChange(r)">
            <option value="bases">按基地数</option>
            <option value="output">按日产量</option>
          </select>
          <span v-if="r.mode === 'bases'" :class="s.row">
            <PrunButton dark @click="r.baseCount = clampInt(r.baseCount - 1, 1, 64, r.baseCount)">
              -
            </PrunButton>
            <input
              :class="s.miniInput"
              type="number"
              min="1"
              max="64"
              :value="r.baseCount"
              @input="onBaseCountInput(r, $event)"
              @change="r.baseCount = readInt($event, 1, 64, r.baseCount)" />
            <PrunButton dark @click="r.baseCount = clampInt(r.baseCount + 1, 1, 64, r.baseCount)">
              +
            </PrunButton>
            <span :class="s.muted">座</span>
          </span>
          <span v-else :class="[s.row, s.numSm]">
            <NumberInput v-model="r.dailyOutput" optional :min="0" placeholder="日产量" />
            <span :class="s.muted">/天</span>
          </span>
          <PrunButton dark title="移除此终端产物" @click="store.delRow(r.uid)">×</PrunButton>
        </div>
      </div>
    </div>

    <div :class="[s.deckRow, s.deckSub, s.row]">
      <strong :class="s.lbl">效率加成：</strong>
      <label
        :class="s.check"
        title="全链生效：按个人公司总部所在派系行业与许可证比例作用于全部基地">
        <input v-model="uiConfig.useHq" type="checkbox" />
        公司总部（全链）
        <span v-if="uiConfig.useHq" :class="[s.pill, companyHq ? s.tGood : '']">
          {{
            fmtHqSummary(
              companyHq,
              plan?.plannedAddedPermits ?? resolveConfigAddedPermits(activeCfg),
            )
          }}
        </span>
      </label>
      <label
        :class="s.check"
        title="单星生效：自动读取所在集团总部星球，仅对落在该星球的基地提供 +10% 全行业效率，与全链生效的公司总部不同">
        <input v-model="uiConfig.useCorpHq" type="checkbox" />
        集团总部（单星）
        <span
          v-if="uiConfig.useCorpHq"
          :class="[
            s.pill,
            corpHqPlanetId !== undefined
              ? corpHqPlanetMatch !== undefined || manualCorpHqPlanet.length === 0
                ? s.tGood
                : s.tWarn
              : '',
          ]">
          {{ corpHqSummary }}
        </span>
      </label>
      <span v-if="uiConfig.useCorpHq" :class="s.row">
        <input
          v-model="uiConfig.corpHqPlanet"
          :class="s.tickerInput"
          :placeholder="autoCorpHqId !== undefined ? `自动 ${autoCorpHqId}` : '手动填星球ID'"
          title="留空自动跟随玩家所在集团的总部星球；填写星球ID可临时覆写试算" />
        <PrunButton
          v-if="
            manualCorpHqPlanet.length === 0 &&
            !corporationProjectsStore.loading.value &&
            !corporationProjectsStore.fetched.value
          "
          dark
          title="重新向游戏服务端请求集团总部星球"
          @click="planetData.retryCorpHq()">
          重试
        </PrunButton>
        <PrunButton
          v-if="uiConfig.corpHqPlanet.trim().length > 0"
          dark
          title="恢复自动识别集团总部星球"
          @click="uiConfig.corpHqPlanet = ''">
          ×
        </PrunButton>
      </span>
      <span :class="[s.pill, s.tGood]">
        专家 {{ DEFAULT_EXPERTS }} 名 (+{{ percent1(EXPERT_BONUSES[DEFAULT_EXPERTS]) }})
      </span>
      <span :class="[s.pill, cogcPolicyBadge.cls]">{{ cogcPolicyBadge.text }}</span>
      <span :class="s.pill">肥力 / 矿产丰度跟随星球</span>
    </div>

    <div v-if="showAdv" :class="[s.deckRow, s.advRow, s.row]">
      <label :class="[s.field, s.numMd]">
        <span :class="s.lbl">均利底线/基·天</span>
        <NumberInput v-model="uiConfig.minAvg" :min="0" />
      </label>
      <label :class="[s.field, s.numSm]">
        <span :class="s.lbl">目标库存周期(天)</span>
        <NumberInput v-model="uiConfig.minDays" :min="0" />
      </label>
      <label
        :class="[s.field, s.numSm]"
        title="FIN 的产线效率包含建筑状况；新建基地默认 100%，对照现有 FIN 基地时填入其平均状况（如 93%）">
        <span :class="s.lbl">建筑平均状况(%)</span>
        <NumberInput v-model="uiConfig.buildingCondition" integer :min="1" :max="100" />
      </label>
      <label
        :class="[s.field, s.numSm]"
        title="非终端开采物料需求量低于满编基地日产量的该比例时直接外购，不再自建低负荷基地">
        <span :class="s.lbl">小需求外购阈值(%)</span>
        <NumberInput v-model="uiConfig.minSelfShare" integer :min="0" :max="100" />
      </label>
      <label :class="[s.field, s.numSm]">
        <span :class="s.lbl">最大距CX跳数</span>
        <NumberInput v-model="uiConfig.maxJumps" integer optional :min="0" placeholder="不限" />
      </label>
      <label v-for="[k, lbl, tip] in advChecks" :key="k" :class="s.check" :title="tip">
        <input v-model="uiConfig[k]" type="checkbox" />
        {{ lbl }}
      </label>
    </div>
  </section>
</template>
