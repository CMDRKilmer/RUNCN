<script setup lang="ts">
import { useId } from 'vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import PrunButton from '@src/components/PrunButton.vue';
import PrunLink from '@src/components/PrunLink.vue';
import { getBaseAlias } from '@src/core/base-aliases';
import { showTileOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { fixed0, fixed02, fixed1, fixed2, percent2 } from '@src/utils/format';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import { calcRetrofitNetMaterialCost } from '../domain/economics';
import { BUILDING_TO_EXT_TYPE } from '../domain/recipes';
import {
  DEFAULT_BASE_STORAGE,
  STO_STORAGE_CAPACITY,
  type ChainBaseManualEdit,
  type ChainBaseRealEvaluation,
  type ChainManualProductionGroup,
  type ChainPlannedBase,
} from '../domain/types';
import { applyManualBaseEdit, hasManualBaseEdit } from '../solver/manual-edits';
import {
  buildManualPlanetCandidate,
  estimateResourceFactor,
  evaluateBaseOnPlanet,
  isFertilePlanet,
} from '../solver/planet-pool';
import { computeBaseRetrofitPlan, getChangedRetrofitBuildings } from '../solver/retrofit';
import { extractPositiveNetMaterials } from '../state/export';
import { useChainStoreContext, type BaseUiState } from '../state/use-chain-store';
import BaseInlineEditor from './BaseInlineEditor.vue';
import GenerateChainActDialog from './GenerateChainActDialog.vue';
import {
  bldgLabel,
  buildBonusPills,
  buildExtRecipes,
  buildHeaderPills,
  buildPlanetPills,
  buildProdRows,
  buildProfitView,
  clampInt,
  fmtDays,
  fmtMaterialBag,
  fmtPlanetOpt,
  fmtProfit,
  snapshotGroups,
  type Tone,
} from './formatters';
import s from './CHAIN.module.css';

const props = defineProps<{
  base: ChainPlannedBase;
  baseState?: BaseUiState;
  planetConflict: boolean;
  bldgOpts: readonly { ticker: string; label: string }[];
}>();

const store = useChainStoreContext();
const {
  plan,
  rec,
  settledPlanRequest,
  activeCfg,
  activeIsPureRetrofit,
  activeEconomics,
  activeExchange,
  activePriceMode,
  anchorExchangeActive,
  activeUseHq,
  activeCompanyHq,
  activeExchangeCurrency,
  bldMap,
  planCatalogMap,
  nonExtRec,
  extractable,
  selectedExistingSites,
  selectedSiteByPlanet,
  existingSiteByPlanet,
  planetData,
  draftCtx,
  busyExport,
} = store;

const planetListId = `rp-chain-planets-${useId()}`;

const toneClass = (t?: Tone) =>
  t === 'good'
    ? s.tGood
    : t === 'warn'
      ? s.tWarn
      : t === 'danger'
        ? s.tDanger
        : t === 'accent'
          ? s.tAccent
          : '';

// ── Per-base isolated reactive state ──
const isEd = computed(() => props.baseState?.editing === true);
const manEdit = computed(() => props.baseState?.edit);
const draft = computed(() => (isEd.value ? props.baseState?.draftEdit : undefined));
const manualPlanetId = computed(() => props.baseState?.manualPlanetId);
const planetDraftValue = computed(
  () => props.baseState?.planetDraft ?? props.baseState?.manualPlanetId ?? '',
);
const planetError = computed(() => props.baseState?.planetError);
const addPick = computed(() => props.baseState?.addBuildingPick ?? props.bldgOpts[0]?.ticker ?? '');

const hasMan = computed(
  () =>
    hasManualBaseEdit(manEdit.value) ||
    manEdit.value?.housingCounts !== undefined ||
    props.baseState?.stoCount !== undefined ||
    manualPlanetId.value !== undefined,
);

const hasStoOv = computed(() =>
  isEd.value
    ? draft.value?.stoCount !== undefined
    : props.baseState?.stoCount !== undefined || manEdit.value?.stoCount !== undefined,
);

// Resolve candidates & currently picked planet for THIS base only
const resolvedSelection = computed(() => {
  const recCands = rec.value?.candidatesByBase.get(props.base.key) ?? [];
  const pendingId = manualPlanetId.value;
  if (pendingId) {
    const upper = pendingId.toUpperCase();
    const hit = recCands.find(c => c.planet.id.toUpperCase() === upper);
    if (hit) {
      return { cands: recCands, picked: hit };
    }
    const planet = planetData.planetByIdUpper.value.get(upper);
    if (planet) {
      const manualCand = buildManualPlanetCandidate({
        base: props.base,
        planet,
        detail: planetData.details.value[planet.id],
        planetEnv: planetData.envOf(planet.id),
        liveCogcPrograms: planetData.liveCogcOf(planet.id),
        popr: planetData.popr.value[planet.id],
        anchorExchange: anchorExchangeActive.value,
        isExistingSite: existingSiteByPlanet.value.has(upper),
        corporateHqPlanetId: activeCfg.value.corporateHqPlanetId,
        retrofitMode: activeIsPureRetrofit.value,
      });
      return { cands: [manualCand, ...recCands], picked: manualCand };
    }
  }
  return { cands: recCands, picked: rec.value?.selectedByBase.get(props.base.key) };
});

const cands = computed(() => resolvedSelection.value.cands);
const picked = computed(() => resolvedSelection.value.picked);

const evalBaseOn = (base: ChainPlannedBase, planet: SearchPlanet): ChainBaseRealEvaluation =>
  evaluateBaseOnPlanet({
    base,
    planet,
    detail: planetData.details.value[planet.id],
    planetEnv: planetData.envOf(planet.id),
    liveCogcPrograms: planetData.liveCogcOf(planet.id),
    marketCurrency: activeExchangeCurrency.value,
    allowAnyFeeCurrency: activeExchange.value === 'UNIVERSE',
    buildingByTicker: bldMap.value,
    economics: activeEconomics.value,
    config: activeCfg.value,
    addedPermits: plan.value?.plannedAddedPermits,
    includeRealFertility: true,
  });

const sameLiveCogc = (a?: readonly string[], b?: readonly string[]) => {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) {
    return false;
  }
  for (let i = 0; i < lenA; i++) {
    if (a![i] !== b![i]) {
      return false;
    }
  }
  return true;
};

// Local live-edit preview + real planet evaluation (NEVER touches other cards!)
const liveEvaluation = computed(() => {
  const orig = props.base;
  const ed = isEd.value;
  const curDraft = draft.value;
  const curEdit = manEdit.value;
  const stoOvVal = !ed ? props.baseState?.stoCount : undefined;
  const hasStoOverride = stoOvVal !== undefined;

  const previewEdit = ed
    ? curDraft
    : hasStoOverride
      ? { ...(curEdit ?? {}), stoCount: stoOvVal }
      : curEdit;

  const wantsPreview = ed
    ? hasManualBaseEdit(curDraft) || curDraft?.housingCounts !== undefined || curEdit !== undefined
    : hasManualBaseEdit(curEdit) || curEdit?.housingCounts !== undefined || hasStoOverride;

  const curPicked = picked.value;
  if (wantsPreview && draftCtx.value) {
    const liveBase = applyManualBaseEdit(draftCtx.value, orig, previewEdit ?? {});
    if (curPicked) {
      const pickedEnv = planetData.envOf(curPicked.planet.id);
      const pickedDet = planetData.details.value[curPicked.planet.id];
      const incompatible =
        liveBase.extractsResources.some(
          r =>
            (estimateResourceFactor(
              curPicked.planet,
              r,
              pickedDet,
              pickedEnv,
              liveBase.extractResourceTypes?.[r],
            ) ?? 0) <= 0,
        ) ||
        (liveBase.hasFarming && !isFertilePlanet(curPicked.planet, pickedEnv));
      if (incompatible) {
        return { liveBase, realEval: undefined, planetShift: true };
      }
      return {
        liveBase,
        realEval: evalBaseOn(liveBase, curPicked.planet),
        planetShift: false,
      };
    }
    return { liveBase, realEval: undefined, planetShift: false };
  }

  if (curPicked) {
    const landedEvalByBase = (
      rec.value as { landedEvalByBase?: ReadonlyMap<string, ChainBaseRealEvaluation> } | undefined
    )?.landedEvalByBase;
    const precomputed = landedEvalByBase?.get(orig.key);
    const recPicked = rec.value?.selectedByBase.get(orig.key);
    const req = settledPlanRequest.value;
    const upper = curPicked.planet.id.toUpperCase();
    const curDetail = planetData.details.value[curPicked.planet.id];
    const curEnv = planetData.envOf(curPicked.planet.id);
    const curLiveCogc = planetData.liveCogcOf(curPicked.planet.id);
    const reqEnv = req?.planetEnvs[upper] ?? req?.planetEnvs[curPicked.planet.id];
    const reqLiveCogc = req?.liveCogcByPlanet[upper] ?? req?.liveCogcByPlanet[curPicked.planet.id];
    if (
      precomputed &&
      recPicked &&
      recPicked.planet.id.toUpperCase() === upper &&
      req &&
      curDetail === req.details[curPicked.planet.id] &&
      curEnv === reqEnv &&
      sameLiveCogc(curLiveCogc, reqLiveCogc)
    ) {
      return {
        liveBase: orig,
        realEval: precomputed,
        planetShift: false,
      };
    }
  }

  return {
    liveBase: orig,
    realEval: curPicked ? evalBaseOn(orig, curPicked.planet) : undefined,
    planetShift: false,
  };
});

const liveBase = computed(() => liveEvaluation.value.liveBase);
const realEval = computed(() => liveEvaluation.value.realEval);
const planetShift = computed(() => liveEvaluation.value.planetShift);

// Unified retrofit detection: triggers whenever THIS card's selected planet is an owned existing site
const matchedExistingSite = computed(() => {
  const pid = picked.value?.planet.id;
  return pid ? existingSiteByPlanet.value.get(pid.toUpperCase()) : undefined;
});

const aliasOfPlanet = (planetId: string): string | undefined => {
  const site = existingSiteByPlanet.value.get(planetId.toUpperCase());
  return site ? getBaseAlias(site.siteId) : undefined;
};

const matchedSiteAlias = computed(() =>
  matchedExistingSite.value ? getBaseAlias(matchedExistingSite.value.siteId) : undefined,
);

const retrofitMissing = computed(() => {
  if (!activeIsPureRetrofit.value) {
    return false;
  }
  const pid = picked.value?.planet.id;
  return !pid || !selectedSiteByPlanet.value.has(pid.toUpperCase());
});

const retrofitPlan = computed(() => {
  const existing = matchedExistingSite.value;
  if (!existing) {
    return undefined;
  }
  const curPicked = picked.value;
  const upper = existing.planetId.toUpperCase();
  const envKey = curPicked?.planet.id ?? upper;
  return computeBaseRetrofitPlan({
    base: liveBase.value,
    existing,
    planet: curPicked?.planet,
    planetEnv: planetData.envOf(envKey) ?? settledPlanRequest.value?.planetEnvs[upper],
    liveCogcPrograms: planetData.liveCogcOf(envKey),
    planetId: curPicked?.planet.id ?? existing.planetId,
    buildingByTicker: planCatalogMap.value,
  });
});

const changedBuildings = computed(() =>
  retrofitPlan.value ? getChangedRetrofitBuildings(retrofitPlan.value) : [],
);

const retrofitNetCost = computed(() =>
  retrofitPlan.value
    ? calcRetrofitNetMaterialCost(retrofitPlan.value.materials.net, activeEconomics.value)
    : undefined,
);

const constructionPlan = computed(() => {
  if (retrofitPlan.value) {
    return retrofitPlan.value;
  }
  const curPicked = picked.value;
  const upper = curPicked?.planet.id.toUpperCase();
  const envKey = curPicked?.planet.id ?? upper;
  return computeBaseRetrofitPlan({
    base: liveBase.value,
    existing: undefined,
    planet: curPicked?.planet,
    planetEnv: envKey
      ? (planetData.envOf(envKey) ??
        (upper ? settledPlanRequest.value?.planetEnvs[upper] : undefined))
      : undefined,
    liveCogcPrograms: envKey ? planetData.liveCogcOf(envKey) : undefined,
    planetId: curPicked?.planet.id,
    buildingByTicker: planCatalogMap.value,
  });
});

const positiveNetMaterials = computed(() =>
  extractPositiveNetMaterials(constructionPlan.value.materials.net),
);

const hasPositiveNetMaterials = computed(() => Object.keys(positiveNetMaterials.value).length > 0);

const baseActDisabled = computed(
  () =>
    isEd.value ||
    planetShift.value ||
    props.planetConflict ||
    retrofitMissing.value ||
    !hasPositiveNetMaterials.value,
);

const baseActTooltip = computed(() => {
  if (isEd.value) {
    return '请先完成或取消当前基地编辑';
  }
  if (props.planetConflict) {
    return '当前基地落点与其它基地冲突，请先解决冲突或点击「规划」重算';
  }
  if (retrofitMissing.value) {
    return '纯改造模式下未能落到所选现有基地，无法生成购材 ACT';
  }
  if (planetShift.value) {
    return '修改后的产线与当前落点星球不兼容，请先点击「规划」重算';
  }
  if (!hasPositiveNetMaterials.value) {
    return '当前基地无建材净需求（无需采购）';
  }
  return matchedExistingSite.value
    ? '按当前基地的改造建材净需求生成 XIT ACT 采购包'
    : '按当前基地的建材净需求生成 XIT ACT 采购包';
});

function openBaseMaterialsAct(ev: Event) {
  const curPicked = picked.value;
  const existing = matchedExistingSite.value;
  const planetId = curPicked?.planet.id ?? existing?.planetId;
  const upper = planetId?.toUpperCase();
  const planetEnv = upper
    ? (planetData.envOf(upper) ?? settledPlanRequest.value?.planetEnvs[upper])
    : undefined;
  const alias = matchedSiteAlias.value;
  const summaryLabel = `${liveBase.value.label}${planetId ? ` · ${planetId}` : ''}${alias ? `（${alias}）` : ''}${existing ? ' [改造净需求]' : ' [新建基地]'}`;
  showTileOverlay(ev, GenerateChainActDialog, {
    title: '生成单基地建材净需求 ACT 包',
    summaryLabel,
    defaultPackageName: `GOUCAI ${planetId || liveBase.value.label}`,
    defaultExchange: activeExchange.value,
    entries: [
      {
        baseKey: props.base.key,
        baseLabel: liveBase.value.label,
        planetId,
        isRetrofit: existing !== undefined,
        hasEnv: planetEnv !== undefined || curPicked?.planet !== undefined,
        netMaterials: constructionPlan.value.materials.net,
      },
    ],
    initialScope: 'all',
    isGlobal: false,
  });
}

const pv = computed(() => buildProfitView(liveBase.value, realEval.value, retrofitNetCost.value));
const storage = computed(() => realEval.value?.storage ?? liveBase.value.storage);

const retrofitProfitCompare = computed(() => {
  const existing = matchedExistingSite.value;
  if (
    !existing ||
    existing.currentDailyProfit === undefined ||
    !Number.isFinite(existing.currentDailyProfit)
  ) {
    return undefined;
  }
  const pre = existing.currentDailyProfit;
  const post = pv.value.effectiveDailyProfit;
  return { pre, post, delta: post - pre };
});

const previewSto = computed(() => (isEd.value ? draft.value?.stoCount : props.baseState?.stoCount));
const stoCnt = computed(() => previewSto.value ?? liveBase.value.stoCount);
const capW = computed(() =>
  previewSto.value !== undefined
    ? DEFAULT_BASE_STORAGE.weight + previewSto.value * STO_STORAGE_CAPACITY.weight
    : liveBase.value.storage.capacityWeight,
);
const capV = computed(() =>
  previewSto.value !== undefined
    ? DEFAULT_BASE_STORAGE.volume + previewSto.value * STO_STORAGE_CAPACITY.volume
    : liveBase.value.storage.capacityVolume,
);

const headPills = computed(() =>
  buildHeaderPills(liveBase.value, hasMan.value, pv.value, storage.value, activeCfg.value),
);

const bonusPills = computed(() =>
  buildBonusPills(
    liveBase.value,
    activeCfg.value,
    activeUseHq.value,
    activeCompanyHq.value,
    planetShift.value ? undefined : picked.value,
    realEval.value,
    plan.value?.plannedAddedPermits,
  ),
);

const planetPills = computed(() => [
  ...buildPlanetPills(picked.value),
  ...(props.planetConflict
    ? [{ text: '星球冲突：与其它基地重复（请点击「规划」重算）', tone: 'danger' as Tone }]
    : []),
]);

const prodRows = computed(() =>
  buildProdRows(liveBase.value, isEd.value, isEd.value ? draft.value : manEdit.value).map(row => {
    const landed = realEval.value?.lineOutputs?.[row.optionId];
    return landed !== undefined ? { ...row, dailyNetOutput: landed } : row;
  }),
);

const finItems = computed(() => [
  `收入 ${fixed0(pv.value.revenue)}`,
  `原料 ${fixed0(pv.value.materialCost)}`,
  `人口 ${fixed0(pv.value.workforceCost)}`,
  `日折旧 ${fixed0(pv.value.dailyRepairs)}`,
  ...(pv.value.revenue !== 0 ? [`利润率 ${percent2(pv.value.margin)}`] : []),
  `${retrofitNetCost.value !== undefined ? '改造净建材' : '建造'} ${fixed0(pv.value.buildCost)}（回本 ${fmtDays(pv.value.paybackDays)}）`,
]);

const logItems = computed(() => [
  `运入 ${fixed1(storage.value.importWeight)}t / ${fixed1(storage.value.importVolume)}m³`,
  `运出 ${fixed1(storage.value.exportWeight)}t / ${fixed1(storage.value.exportVolume)}m³`,
  `满仓 ${fmtDays(storage.value.fillDays)}`,
  `行情 ${activeExchange.value} · ${activePriceMode.value}`,
]);

// Memoized planet suggestions (replaces legacy inline template scan)
const planetSuggestions = computed<{ id: string; label: string }[]>(() => {
  const q = (props.baseState?.planetDraft ?? '').trim().toUpperCase();
  if (activeIsPureRetrofit.value) {
    return selectedExistingSites.value
      .filter(
        site =>
          !q ||
          site.planetId.toUpperCase().includes(q) ||
          (site.planetName?.toUpperCase().includes(q) ?? false),
      )
      .slice(0, 20)
      .map(site => ({
        id: site.planetId,
        label: `${site.planetId}${site.planetName && site.planetName !== site.planetId ? ` ${site.planetName}` : ''}`,
      }));
  }
  if (!q) {
    return planetData.ownedPlanetIds.value
      .slice(0, 20)
      .map(id => planetData.planetByIdUpper.value.get(id))
      .filter((p): p is SearchPlanet => p !== undefined)
      .map(p => ({ id: p.id, label: `${p.id}${p.name !== p.id ? ` ${p.name}` : ''} (已有基地)` }));
  }
  const out: { id: string; label: string }[] = [];
  for (const p of planetData.planets.value) {
    if (p.id.toUpperCase().includes(q) || p.name.toUpperCase().includes(q)) {
      out.push({ id: p.id, label: `${p.id}${p.name !== p.id ? ` ${p.name}` : ''}` });
      if (out.length >= 20) {
        break;
      }
    }
  }
  return out;
});

const exportDisabled = computed(
  () =>
    busyExport.value ||
    isEd.value ||
    planetShift.value ||
    props.planetConflict ||
    retrofitMissing.value,
);

// ── Inline editor mutation helpers ──
const recFor = (ticker: string) => {
  const planet = picked.value?.planet;
  return ticker in BUILDING_TO_EXT_TYPE
    ? buildExtRecipes(
        ticker,
        extractable.value,
        planet,
        planet ? planetData.details.value[planet.id] : undefined,
        planet ? planetData.envOf(planet.id) : undefined,
      )
    : (nonExtRec.value.get(ticker) ?? []);
};

const updGrps = (fn: (g: ChainManualProductionGroup[]) => ChainManualProductionGroup[]) =>
  store.mutEdit(props.base.key, d => {
    const c: ChainBaseManualEdit = {
      ...d,
      productionGroups: fn(snapshotGroups(liveBase.value, d)),
    };
    delete c.buildingCounts;
    delete c.recipeRatios;
    return c;
  });

const onSetCount = (gi: number, cnt: number) =>
  updGrps(gs => gs.map((g, i) => (i === gi ? { ...g, count: clampInt(cnt, 0, 60, g.count) } : g)));

const onChangeBuilding = (gi: number, ticker: string) => {
  const opt = recFor(ticker)[0]?.optionId;
  if (!opt) {
    return;
  }
  updGrps(gs => {
    const ex = gs.findIndex((g, i) => i !== gi && g.buildingTicker === ticker);
    return ex >= 0
      ? gs
          .map((g, i) =>
            i === ex ? { ...g, count: g.count + Math.max(1, gs[gi]?.count ?? 1) } : g,
          )
          .filter((_, i) => i !== gi)
      : gs.map((g, i) =>
          i === gi
            ? {
                buildingTicker: ticker,
                count: Math.max(1, g.count),
                lines: [{ optionId: opt, ratio: 1 }],
              }
            : g,
        );
  });
};

const onAddBuilding = () => {
  const ticker = addPick.value;
  const opt = ticker ? recFor(ticker)[0]?.optionId : undefined;
  if (!opt) {
    return;
  }
  updGrps(gs => {
    const idx = gs.findIndex(g => g.buildingTicker === ticker);
    return idx >= 0
      ? gs.map((g, i) => (i === idx ? { ...g, count: g.count + 1 } : g))
      : [...gs, { buildingTicker: ticker, count: 1, lines: [{ optionId: opt, ratio: 1 }] }];
  });
};

const onAddRecipe = (gi: number) =>
  updGrps(gs => {
    if (gi < 0 || gi >= gs.length) {
      return gs;
    }
    const next = recFor(gs[gi].buildingTicker).find(
      c => !gs[gi].lines.some(l => l.optionId === c.optionId),
    );
    return next
      ? gs.map((g, i) =>
          i === gi ? { ...g, lines: [...g.lines, { optionId: next.optionId, ratio: 1 }] } : g,
        )
      : gs;
  });

const onRemoveRecipe = (gi: number, li: number) =>
  updGrps(gs =>
    gs.flatMap((g, i) =>
      i !== gi
        ? [g]
        : g.lines.length > 1
          ? [{ ...g, lines: g.lines.filter((_, j) => j !== li) }]
          : [],
    ),
  );

const onSetLine = (gi: number, li: number, patch: { optionId?: string; ratio?: number }) =>
  updGrps(gs =>
    gs.map((g, i) => {
      if (i !== gi) {
        return g;
      }
      if (
        patch.optionId !== undefined &&
        g.lines.some((l, j) => j !== li && l.optionId === patch.optionId)
      ) {
        return g;
      }
      return { ...g, lines: g.lines.map((l, j) => (j === li ? { ...l, ...patch } : l)) };
    }),
  );

const onSetEditMap = (field: 'experts' | 'housingCounts', k: string, val: number) =>
  store.mutEdit(props.base.key, d => {
    const baseMap =
      field === 'experts'
        ? liveBase.value.experts
        : Object.fromEntries(liveBase.value.housing.map(h => [h.ticker, h.count]));
    const next = { ...(d[field] ?? baseMap) };
    if (val > 0) {
      next[k] = val;
    } else {
      delete next[k];
    }
    return { ...d, [field]: next };
  });

const onToggleHousing = (on: boolean) =>
  store.mutEdit(props.base.key, d => {
    if (on) {
      return {
        ...d,
        housingCounts: Object.fromEntries(liveBase.value.housing.map(h => [h.ticker, h.count])),
      };
    }
    const c = { ...d };
    delete c.housingCounts;
    return c;
  });
</script>

<template>
  <article :class="[s.baseCard, liveBase.isTerminal && s.baseCardTerm]">
    <header :class="[s.baseHead, s.row, s.between]">
      <div :class="s.row">
        <span :class="s.baseTitle">{{ liveBase.label }}</span>
        <span
          v-if="matchedSiteAlias"
          :class="[s.pill, s.tGood]"
          :title="`现有基地 ${matchedExistingSite?.planetId ?? ''} 别名`">
          {{ matchedSiteAlias }}
        </span>
        <span
          v-for="p in headPills"
          :key="p.text"
          :class="[s.pill, toneClass(p.tone)]"
          :title="p.title">
          {{ p.text }}
        </span>
      </div>
      <div :class="s.row">
        <PrunButton :primary="isEd" :dark="!isEd" @click="store.toggleEdit(liveBase)">
          {{ isEd ? '完成编辑' : '编辑配置' }}
        </PrunButton>
        <PrunButton v-if="isEd" dark @click="store.cancelEdit(base.key)">取消</PrunButton>
        <PrunButton v-if="hasMan" dark @click="store.resetBase(base.key)">还原自动</PrunButton>
        <PrunButton
          dark
          :disabled="exportDisabled"
          @click="store.exportPlansToBplanOrJh([liveBase], 'bplan')">
          打开 BPLAN
        </PrunButton>
        <PrunButton
          dark
          :disabled="exportDisabled"
          @click="store.exportPlansToBplanOrJh([liveBase], 'jh')">
          存至 JH
        </PrunButton>
        <PrunButton
          dark
          :disabled="baseActDisabled"
          :title="baseActTooltip"
          @click="openBaseMaterialsAct($event)">
          购材 ACT
        </PrunButton>
      </div>
    </header>

    <div :class="[s.strip, s.row]">
      <strong :class="s.lbl">加成：</strong>
      <span v-for="p in bonusPills" :key="p.text" :class="[s.pill, toneClass(p.tone)]">
        {{ p.text }}
      </span>
    </div>

    <div :class="s.bodyGrid">
      <div :class="s.pane">
        <BaseInlineEditor
          v-if="isEd"
          :base="liveBase"
          :draft="draft"
          :rows="prodRows"
          :picked-planet="picked?.planet"
          :planet-env="picked ? planetData.envOf(picked.planet.id) : undefined"
          :live-cogc-programs="picked ? planetData.liveCogcOf(picked.planet.id) : undefined"
          :is-existing-site="matchedExistingSite !== undefined"
          :planet-shift="planetShift"
          :is-pure-retrofit="activeIsPureRetrofit"
          :bld-map="bldMap"
          :bldg-opts="bldgOpts"
          :rec-for="recFor"
          :add-pick="addPick"
          @update-cogc="val => store.mutEdit(base.key, d => ({ ...d, cogcIndustry: val }))"
          @set-expert="(ind, cnt) => onSetEditMap('experts', ind, cnt)"
          @toggle-housing="onToggleHousing"
          @set-housing="(hab, cnt) => onSetEditMap('housingCounts', hab, cnt)"
          @change-building="onChangeBuilding"
          @add-recipe="onAddRecipe"
          @remove-group="gi => updGrps(gs => gs.filter((_, i) => i !== gi))"
          @set-count="onSetCount"
          @set-line="onSetLine"
          @remove-recipe="onRemoveRecipe"
          @update-add-pick="ticker => store.setAddBuildingPick(base.key, ticker)"
          @add-building="onAddBuilding" />

        <div v-else :class="s.tableWrap">
          <table :class="s.tbl">
            <thead>
              <tr>
                <th>建筑</th>
                <th :class="s.num">数量</th>
                <th>配方 / 目标产出</th>
                <th :class="s.num">配方比例</th>
                <th :class="s.num">日净产</th>
                <th :class="s.num">需求</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in prodRows" :key="row.key">
                <td>
                  <strong v-if="row.li === 0">{{ bldgLabel(row.bldg) }}</strong>
                </td>
                <td :class="s.num">
                  <template v-if="row.li === 0">{{ row.count }}</template>
                </td>
                <td>
                  <span :class="s.row">
                    <MaterialIcon
                      v-if="row.outputTicker"
                      :ticker="row.outputTicker"
                      size="inline" />
                    <span>{{ row.recipeName }}</span>
                    <span v-if="row.isByproduct" :class="s.pill">副产</span>
                  </span>
                </td>
                <td :class="s.num" :title="row.ratioTitle">{{ row.ratioText }}</td>
                <td
                  :class="s.num"
                  :title="
                    row.dailyNetOutput !== undefined ? fixed2(row.dailyNetOutput) : undefined
                  ">
                  {{ row.dailyNetOutput !== undefined ? fixed1(row.dailyNetOutput) : '—' }}
                </td>
                <td
                  :class="s.num"
                  :title="
                    row.requiredDailyOutput !== undefined
                      ? fixed2(row.requiredDailyOutput)
                      : undefined
                  ">
                  {{
                    row.requiredDailyOutput !== undefined ? fixed1(row.requiredDailyOutput) : '—'
                  }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div :class="[s.row, s.metaRow]">
          <span>
            <strong>住房：</strong>
            {{
              liveBase.housing.length === 0
                ? '无'
                : liveBase.housing.map(h => `${h.ticker}×${h.count}`).join('、')
            }}
          </span>
          <span :class="s.row">
            <strong>STO：</strong>{{ stoCnt }} 座（{{ fixed0(capW) }}t / {{ fixed0(capV) }}m³）
            <PrunButton dark @click="store.stepSto(liveBase, -1)">-</PrunButton>
            <PrunButton dark @click="store.stepSto(liveBase, 1)">+</PrunButton>
            <PrunButton v-if="hasStoOv" dark @click="store.resetSto(base.key)">自动</PrunButton>
          </span>
        </div>
        <div :class="[s.row, s.metaRow]">
          <span v-for="x in logItems" :key="x">{{ x }}</span>
        </div>
        <div :class="[s.strip, s.row, s.muted]">
          <span v-for="x in finItems" :key="x">{{ x }}</span>
        </div>
      </div>

      <div :class="[s.pane, s.planetPane]">
        <div :class="s.row">
          <strong>{{
            matchedExistingSite || activeIsPureRetrofit ? '改造落点：' : '推荐星球：'
          }}</strong>
          <template v-if="cands.length > 0">
            <select
              :class="s.sel"
              :value="manualPlanetId ?? picked?.planet.id ?? ''"
              @change="store.onSelectPlanet(base.key, ($event.target as HTMLSelectElement).value)">
              <option v-for="cand in cands" :key="cand.planet.id" :value="cand.planet.id">
                {{ fmtPlanetOpt(cand, aliasOfPlanet(cand.planet.id)) }}
              </option>
            </select>
          </template>
          <span v-else :class="s.muted">
            {{
              planetData.busy.idx
                ? '加载星图中…'
                : activeIsPureRetrofit
                  ? '所选现有基地不满足条件'
                  : '当前筛选条件下无匹配星球'
            }}
          </span>
          <PrunLink v-if="picked" inline :command="`PLI ${picked.planet.id}`" />
        </div>

        <div :class="s.row">
          <datalist :id="planetListId">
            <option v-for="sug in planetSuggestions" :key="sug.id" :value="sug.id">
              {{ sug.label }}
            </option>
          </datalist>
          <input
            :value="planetDraftValue"
            :class="s.planetInput"
            :list="planetListId"
            :placeholder="activeIsPureRetrofit ? '手动填已选基地' : '手动填星球ID/名'"
            title="输入星球自然 ID（如 UV-351a）或名称，回车或点「指定」立即生效"
            @input="store.setPlanetDraft(base.key, ($event.target as HTMLInputElement).value)"
            @change="store.applyManualPlanetInput(base.key)"
            @keydown.enter="store.applyManualPlanetInput(base.key)" />
          <PrunButton dark @click="store.applyManualPlanetInput(base.key)">指定</PrunButton>
          <PrunButton
            v-if="manualPlanetId !== undefined"
            dark
            @click="store.clearManualPlanet(base.key)">
            {{ activeIsPureRetrofit ? '恢复优先匹配' : '自动选星' }}
          </PrunButton>
          <span v-if="planetError" :class="[s.pill, s.tDanger]">{{ planetError }}</span>
        </div>

        <template v-if="picked">
          <div :class="s.row">
            <span v-for="p in planetPills" :key="p.text" :class="[s.pill, toneClass(p.tone)]">
              {{ p.text }}
            </span>
          </div>
          <div v-if="realEval" :class="s.row">
            <span>
              <strong>落地日净利：</strong>
              <span
                :class="
                  realEval.dailyProfit >= 0 ? C.ColoredValue.positive : C.ColoredValue.negative
                ">
                {{ fmtProfit(realEval.dailyProfit) }}
              </span>
              <span v-if="Math.abs(realEval.profitDelta) >= 1" :class="s.muted">
                ({{ fmtProfit(realEval.profitDelta) }})
              </span>
            </span>
            <span v-if="realEval.profitPerArea !== undefined">
              <strong>单面积：</strong>{{ fixed02(realEval.profitPerArea) }}/㎡
            </span>
            <span>
              <strong>{{ retrofitNetCost !== undefined ? '改造净建材' : '含环境建造' }}：</strong>
              {{ fixed0(pv.buildCost) }}
              <span :class="s.muted">(回本 {{ fmtDays(pv.paybackDays) }})</span>
            </span>
            <span><strong>落地周期：</strong>{{ fmtDays(realEval.storage.cycleDays) }}</span>
          </div>
          <div v-if="pv.productionFeesText" :class="s.feeNote">
            本地生产费参考（未计入日利润）：{{ pv.productionFeesText }}
          </div>
        </template>
      </div>
    </div>

    <!-- Retrofit Diff Panel: automatically shown whenever this card's planet is an owned existing site -->
    <div v-if="retrofitPlan || retrofitMissing" :class="[s.strip, s.col]">
      <div :class="s.row">
        <strong>改造方案：</strong>
        <template v-if="retrofitPlan">
          <span :class="[s.pill, s.tGood]">
            匹配现有基地 {{ retrofitPlan.planetId
            }}{{ matchedSiteAlias ? `（${matchedSiteAlias}）` : '' }}
          </span>
          <span>
            现有 {{ retrofitPlan.existingUsedArea }}/{{ retrofitPlan.existingArea }}㎡ → 目标
            {{ retrofitPlan.targetArea }}㎡
          </span>
          <span>
            许可 {{ retrofitPlan.existingPermits }} → {{ retrofitPlan.targetPermits }}
            <span v-if="retrofitPlan.addedPermits > 0" :class="[s.pill, s.tWarn]">
              +{{ retrofitPlan.addedPermits }}
            </span>
          </span>
          <span v-if="retrofitPlan.demolishedPlatformIds.length > 0" :class="[s.pill, s.tWarn]">
            拆除 {{ retrofitPlan.demolishedPlatformIds.length }} 个平台
          </span>
          <span :class="[s.pill, s.tAccent]"> 净建材成本 {{ fixed0(retrofitNetCost ?? 0) }} </span>
          <span
            v-if="retrofitProfitCompare"
            :class="[s.pill, retrofitProfitCompare.delta > 0 ? s.tGood : s.tDanger]">
            改造前日利 {{ fmtProfit(retrofitProfitCompare.pre) }} → 改造后日利
            {{ fmtProfit(retrofitProfitCompare.post) }}/天（Δ
            {{ fmtProfit(retrofitProfitCompare.delta) }}/天）
          </span>
        </template>
        <span v-else :class="[s.pill, s.tDanger]">未匹配现有基地</span>
      </div>

      <template v-if="retrofitPlan">
        <div v-if="retrofitPlan.warnings.length > 0" :class="s.row">
          <span v-for="w in retrofitPlan.warnings" :key="w" :class="[s.pill, s.tWarn]">
            {{ w }}
          </span>
        </div>
        <div v-if="changedBuildings.length > 0" :class="s.tableWrap">
          <table :class="s.tbl">
            <thead>
              <tr>
                <th>建筑</th>
                <th :class="s.num">现有</th>
                <th :class="s.num">目标</th>
                <th :class="s.num">保留</th>
                <th :class="s.num">拆除</th>
                <th :class="s.num">补建</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="d in changedBuildings" :key="d.ticker">
                <td>{{ bldgLabel(d.ticker) }}</td>
                <td :class="s.num">{{ d.existingCount }}</td>
                <td :class="s.num">{{ d.targetCount }}</td>
                <td :class="s.num">{{ d.keepCount }}</td>
                <td :class="s.num">{{ d.demolishCount }}</td>
                <td :class="s.num">{{ d.buildCount }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else :class="s.muted">当前建筑配置已与目标一致，无需拆改建筑。</div>
        <div :class="s.row">
          <span><strong>新建建材：</strong>{{ fmtMaterialBag(retrofitPlan.materials.build) }}</span>
        </div>
        <div :class="s.row">
          <span>
            <strong>拆旧回收：</strong>{{ fmtMaterialBag(retrofitPlan.materials.reclaim) }}
          </span>
        </div>
        <div :class="s.row">
          <span>
            <strong>建材净需求：</strong>{{ fmtMaterialBag(retrofitPlan.materials.net) }}
          </span>
          <PrunButton
            v-if="hasPositiveNetMaterials"
            dark
            :disabled="baseActDisabled"
            :title="baseActTooltip"
            @click="openBaseMaterialsAct($event)">
            购材 ACT
          </PrunButton>
        </div>
        <div :class="s.muted">
          BPLAN / JH 只导出竣工目标建筑，不包含拆旧动作；请在游戏内先拆旧再建造。
        </div>
      </template>
      <span v-else :class="s.muted">
        未能落到所选现有基地，BPLAN / JH
        导出已禁用；请增加所选基地、开启「允许自动新建补齐」或手工调整基地配置。
      </span>
    </div>
  </article>
</template>
