import { EXPERTISE_LABELS } from '@src/core/experts';
import { INDUSTRY_EXPERT_LIMIT } from '@src/features/XIT/IND/industry-efficiency';
import { extractBaseKeyGroup, formatBaseKey, parseBaseKey } from '../domain/base-key';
import { aggregateProductionFlows } from '../domain/economics';
import {
  collectBuildingWorkforceCogcs,
  resolveConfigAddedPermits,
  resolvePlanetBaseCogc,
  resolveSiteCorporateHq,
} from '../domain/efficiency';
import {
  getConfigTargetTickers,
  subtractIntraDemand,
  summarizeSiteReq,
  type SiteReqSummary,
} from '../domain/evaluator';
import { createEmptyWorkforce } from '../domain/housing';
import type {
  BasePackingConstraints,
  ChainBaseManualEdit,
  ChainBaseProductionGroup,
  ChainBaseSiteSpec,
  ChainPlannedBase,
} from '../domain/types';
import {
  applySiteToTasks,
  calcFinancials,
  cloneBase,
  fitsQueueSlots,
  getBuildingEfficiency,
  minBuildingSpecs,
  packAndFillSingleBase,
  resolvePackingMaxArea,
  solveMinAreaHousing,
  type PackerContext,
  type PackingTask,
} from './base-packer';
import { applyManualBaseEdit, hasManualBaseEdit } from './manual-edits';

const DAY_MS = 86_400_000;
const EPS = 1e-8;

const safeInt = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
const hasPos = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v) && v > 0;
const addMap = (m: Map<string, number>, k: string, v: number) => {
  if (k && Math.abs(v) >= EPS) {
    m.set(k, (m.get(k) ?? 0) + v);
  }
};
const getOr = <T>(m: Map<string, T>, k: string, make: () => T): T => {
  let v = m.get(k);
  if (v === undefined) {
    v = make();
    m.set(k, v);
  }
  return v;
};

export interface PackGroupOptions {
  groupKey: string;
  labelPrefix: string;
  industry: string;
  isHybridMining: boolean;
  cogcIndustry: string;
  experts: Record<string, number>;
  expandMode: 'profit' | 'output';
  startIndex: number;
  siteSpec?: ChainBaseSiteSpec;
  reservedKeys?: ReadonlySet<string>;
  /** 可选显式面积上限（优先于默认 MAX_BASE_AREA，低于 siteSpec.maxArea）。 */
  maxArea?: number;
  constraints?: Partial<BasePackingConstraints>;
}

interface PackingUnit {
  tasks: PackingTask[];
  vertical: boolean;
  id?: string;
}

interface FullBaseTemplate {
  tasks: PackingTask[];
  count: number;
  base: ChainPlannedBase;
  site?: ChainBaseSiteSpec;
  mode: 'profit' | 'output';
  vertical: boolean;
  anchorId: string;
}

interface BinProfile {
  industry: string;
  isHybridMining: boolean;
  cogcIndustry: string;
  experts: Record<string, number>;
  labelPrefix: string;
}

interface ResolvedSiteResult {
  req: SiteReqSummary;
  site: ChainBaseSiteSpec | undefined;
  missing: boolean;
}

interface GroupPackRuntime {
  ctx: PackerContext;
  options: PackGroupOptions;
  hasReserved: boolean;
  preferDedicated: boolean;
  cfgTargets: Set<string>;
  slotKey(slot: number): string;
  nextSeq(from: number): number;
  resolveSite(key: string, bin: readonly PackingTask[]): ResolvedSiteResult;
  resolveMaxArea(site?: ChainBaseSiteSpec): number;
  binProf(bin: readonly PackingTask[], site?: ChainBaseSiteSpec): BinProfile;
  packBin(
    key: string,
    idx: number,
    bin: readonly PackingTask[],
    site: ChainBaseSiteSpec | undefined,
    mode: 'profit' | 'output',
    label: string | number,
  ): { adapted: PackingTask[]; base: ChainPlannedBase | undefined };
  applyEdit(b: ChainPlannedBase): ChainPlannedBase;
}

function formatGroupSlotKey(groupKey: string, slot: number): string {
  const parsed = parseBaseKey(groupKey);
  if (parsed) {
    return formatBaseKey({ kind: parsed.kind, scope: parsed.scope, slot });
  }
  return `${groupKey}#${slot}`;
}

function belongsToGroup(key: string, groupKey: string): boolean {
  return key !== groupKey && extractBaseKeyGroup(key) === groupKey;
}

function taskOutputs(list: readonly PackingTask[]): Set<string> {
  const outs = new Set<string>();
  for (const t of list) {
    outs.add(t.option.outputTicker);
    for (const o of t.option.recipe.Outputs) {
      if (o.CommodityTicker && o.Amount > 0) {
        outs.add(o.CommodityTicker);
      }
    }
  }
  return outs;
}

function hasVerticalLink(a: readonly PackingTask[], b: readonly PackingTask[]): boolean {
  const aOuts = taskOutputs(a);
  const bOuts = taskOutputs(b);
  for (const t of a) {
    if (
      t.option.recipe.Inputs.some(
        i => i.CommodityTicker && i.Amount > 0 && bOuts.has(i.CommodityTicker),
      )
    ) {
      return true;
    }
  }
  for (const t of b) {
    if (
      t.option.recipe.Inputs.some(
        i => i.CommodityTicker && i.Amount > 0 && aOuts.has(i.CommodityTicker),
      )
    ) {
      return true;
    }
  }
  return false;
}

function createGroupRuntime(ctx: PackerContext, options: PackGroupOptions): GroupPackRuntime {
  const hasReserved = (options.reservedKeys?.size ?? 0) > 0;
  const slotKey = (slot: number) => formatGroupSlotKey(options.groupKey, slot);
  const nextSeq = (from: number) => {
    let s = from + 1;
    while (options.reservedKeys?.has(slotKey(s))) {
      s++;
    }
    return s;
  };
  const resolveSite = (key: string, bin: readonly PackingTask[]): ResolvedSiteResult => {
    const req = summarizeSiteReq(bin);
    if (!ctx.planetConstraints) {
      return { req, site: options.siteSpec, missing: false };
    }
    const s = ctx.planetConstraints.resolveSite({
      extractsResources: req.extractsResources,
      resourceTypes: Object.keys(req.resourceTypes).length > 0 ? req.resourceTypes : undefined,
      hasFarming: req.hasFarming,
      cogcIndustry: options.cogcIndustry,
      baseKey: key || undefined,
    });
    const needs = req.extractsResources.length > 0 || req.hasFarming;
    const site = s ?? (needs ? undefined : options.siteSpec);
    return { req, site, missing: needs && !site };
  };
  const resolveMaxArea = (site?: ChainBaseSiteSpec): number =>
    resolvePackingMaxArea(
      options.maxArea,
      site,
      options.constraints,
      ctx.config.allowExpandExisting === true,
    );
  const binProf = (bin: readonly PackingTask[], site?: ChainBaseSiteSpec): BinProfile => {
    const inds = new Set(bin.map(t => t.option.expertise).filter(e => e !== '' && e !== 'GENERAL'));
    const wfCogcs = collectBuildingWorkforceCogcs(bin.map(t => t.option.building));
    const retrofitMode = ctx.config.planMode === 'retrofit';
    const fixedCogc = options.constraints?.fixedCogc;
    // 已解析到具体星球时，改造现有基地按该星球实际可生效的 CoGC 计算；
    // 普通模式下双行业基地可以在本星现有行业 CoGC 中切换，单行业基地则保留目标 CoGC。
    const resolveCogc = (requested: string, isDual: boolean) =>
      fixedCogc !== undefined
        ? fixedCogc
        : site?.cogcIndustries !== undefined
          ? resolvePlanetBaseCogc(requested, site, inds, wfCogcs, isDual, retrofitMode)
          : requested;
    const hybrid =
      options.isHybridMining &&
      bin.some(t => t.option.isExtraction) &&
      bin.some(t => !t.option.isExtraction) &&
      inds.size > 1;
    if (options.isHybridMining && !hybrid && inds.size === 1) {
      const only = [...inds][0];
      const exp = Math.min(INDUSTRY_EXPERT_LIMIT, safeInt(ctx.config.defaultExperts));
      return {
        industry: only,
        isHybridMining: false,
        cogcIndustry: resolveCogc(only, false),
        experts: exp > 0 ? { [only]: exp } : {},
        labelPrefix: EXPERTISE_LABELS[only] ?? options.labelPrefix,
      };
    }
    const isDual = options.isHybridMining || inds.size > 1;
    const cogcIndustry = resolveCogc(options.cogcIndustry, isDual);
    return {
      industry: options.industry,
      isHybridMining: hybrid,
      cogcIndustry,
      experts: options.experts,
      labelPrefix: options.labelPrefix,
    };
  };
  const packBin = (
    key: string,
    idx: number,
    bin: readonly PackingTask[],
    site: ChainBaseSiteSpec | undefined,
    mode: 'profit' | 'output',
    label: string | number,
  ) => {
    const req = summarizeSiteReq(bin);
    const adapted = applySiteToTasks(bin, site);
    const prof = binProf(adapted, site);
    const maxArea = resolveMaxArea(site);
    const base = packAndFillSingleBase(
      ctx,
      adapted,
      {
        key,
        index: idx,
        label:
          typeof label === 'string'
            ? label
            : label === 0
              ? prof.labelPrefix
              : `${prof.labelPrefix} #${label}`,
        industry: prof.industry,
        isHybridMining: prof.isHybridMining,
        cogcIndustry: prof.cogcIndustry,
        experts: prof.experts,
        fertilityOverride: req.hasFarming ? site?.fertility : undefined,
        plannedResourceFactors: site?.resourceFactors,
        hasCorporateHq: resolveSiteCorporateHq(ctx.config, site),
        maxArea,
      },
      mode,
    );
    return { adapted, base };
  };
  const applyEdit = (b: ChainPlannedBase) => {
    const e = ctx.config.baseEdits?.[b.key];
    return hasManualBaseEdit(e) ? applyManualBaseEdit(ctx, b, e!) : b;
  };
  return {
    ctx,
    options,
    hasReserved,
    preferDedicated: ctx.config.preferDedicatedBuildings === true,
    cfgTargets: getConfigTargetTickers(ctx.config),
    slotKey,
    nextSeq,
    resolveSite,
    resolveMaxArea,
    binProf,
    packBin,
    applyEdit,
  };
}

function areTasksConnectedForDedicatedMode(tasks: readonly PackingTask[]): boolean {
  const bldSet = new Set(tasks.map(t => t.option.building.Ticker));
  if (bldSet.size <= 1) {
    return true;
  }
  const byOut = new Map<string, number[]>();
  for (let i = 0; i < tasks.length; i++) {
    const addOut = (ticker: string) => {
      if (!ticker) {
        return;
      }
      const arr = byOut.get(ticker);
      if (arr) {
        arr.push(i);
      } else {
        byOut.set(ticker, [i]);
      }
    };
    addOut(tasks[i].option.outputTicker);
    for (const o of tasks[i].option.recipe.Outputs) {
      if (o.CommodityTicker && o.Amount > 0) {
        addOut(o.CommodityTicker);
      }
    }
  }
  const adj: number[][] = tasks.map(() => []);
  const link = (i: number, j: number) => {
    if (i !== j) {
      adj[i].push(j);
      adj[j].push(i);
    }
  };
  for (let i = 0; i < tasks.length; i++) {
    for (const inp of tasks[i].option.recipe.Inputs) {
      if (inp.CommodityTicker && inp.Amount > 0) {
        for (const j of byOut.get(inp.CommodityTicker) ?? []) {
          link(i, j);
        }
      }
    }
    for (let j = i + 1; j < tasks.length; j++) {
      if (
        tasks[i].option.building.Ticker === tasks[j].option.building.Ticker ||
        (tasks[i].verticalBundleId !== undefined &&
          tasks[i].verticalBundleId === tasks[j].verticalBundleId)
      ) {
        link(i, j);
      }
    }
  }
  const seen = new Set<number>([0]);
  const q = [0];
  for (let head = 0; head < q.length; head++) {
    for (const nxt of adj[q[head]]) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  return seen.size === tasks.length;
}

function canUseSingleBaseFastPath(
  tasks: readonly PackingTask[],
  options: PackGroupOptions,
  singleEdit: ChainBaseManualEdit | undefined,
  hasOtherGroupEdit: boolean,
  preferDedicated: boolean,
): boolean {
  const baseCountTargets = tasks.filter(t => t.isTarget && hasPos(t.targetBaseCount));
  if (baseCountTargets.length > 0) {
    if (baseCountTargets.length > 1) {
      return false;
    }
    const bt = baseCountTargets[0];
    if (Math.floor(bt.targetBaseCount!) !== 1) {
      return false;
    }
    if (!options.isHybridMining) {
      const hasOtherUnit = bt.verticalBundleId
        ? tasks.some(t => t.verticalBundleId !== bt.verticalBundleId)
        : tasks.some(t => t.option.id !== bt.option.id);
      if (hasOtherUnit) {
        return false;
      }
    }
  }
  if (hasOtherGroupEdit) {
    return false;
  }
  if (hasManualBaseEdit(singleEdit)) {
    return true;
  }
  if (!preferDedicated) {
    return true;
  }
  // 同厂优先模式下，仅当所有任务通过相同建筑或垂直投入产出连通为一个整体时才直接单基地合并。
  return areTasksConnectedForDedicatedMode(tasks);
}

function trySingleBaseFastPath(
  rt: GroupPackRuntime,
  tasks: readonly PackingTask[],
  firstSeq: number,
  singleKey: string,
): ChainPlannedBase[] | undefined {
  const { ctx, options, preferDedicated } = rt;
  const singleEdit = ctx.config.baseEdits?.[singleKey];
  const hasOtherGroupEdit = Object.entries(ctx.config.baseEdits ?? {}).some(
    ([k, v]) => belongsToGroup(k, options.groupKey) && k !== singleKey && hasManualBaseEdit(v),
  );
  if (
    !canUseSingleBaseFastPath(tasks, options, singleEdit, hasOtherGroupEdit, preferDedicated) ||
    !fitsQueueSlots(tasks, ctx.config.queueSlots)
  ) {
    return undefined;
  }
  const rs = rt.resolveSite(singleKey, tasks);
  if (rs.missing) {
    return undefined;
  }
  const { adapted, base: single } = rt.packBin(
    singleKey,
    options.startIndex,
    tasks,
    rs.site,
    options.expandMode,
    firstSeq,
  );
  if (!single) {
    return undefined;
  }
  if (
    hasManualBaseEdit(singleEdit) &&
    (singleEdit?.productionGroups || singleEdit?.buildingCounts || singleEdit?.recipeRatios)
  ) {
    const byT = new Map(single.production.map(g => [g.building.Ticker, g]));
    for (const o of adapted) {
      const g = getOr(byT, o.option.building.Ticker, () => {
        const ng: ChainBaseProductionGroup = {
          building: o.option.building,
          count: 1,
          efficiency: 1,
          fertilityFactor: 1,
          lines: [],
        };
        single.production.push(ng);
        return ng;
      });
      const ex = g.lines.find(l => l.option.id === o.option.id);
      if (!ex) {
        g.lines.push({
          option: o.option,
          dailyBatches: 0,
          dailyNetOutput: 0,
          requiredDailyOutput: o.minDailyOutput,
          orderShare: 0,
        });
      }
    }
  }
  return [rt.applyEdit(single)];
}

function decomposeIntoUnitsAndTemplates(
  rt: GroupPackRuntime,
  tasks: readonly PackingTask[],
  singleKey: string,
): { templates: FullBaseTemplate[]; residuals: PackingUnit[] } {
  const { ctx } = rt;
  const units: PackingUnit[] = [];
  const byBundle = new Map<string, number>();
  for (const t of tasks) {
    if (t.verticalBundleId) {
      const idx = byBundle.get(t.verticalBundleId);
      if (idx !== undefined) {
        units[idx].tasks.push(t);
      } else {
        byBundle.set(t.verticalBundleId, units.length);
        units.push({ tasks: [t], vertical: true, id: t.verticalBundleId });
      }
    } else {
      units.push({ tasks: [t], vertical: false });
    }
  }
  for (const u of units) {
    if (u.vertical && u.tasks.length < 2) {
      u.vertical = false;
    }
  }

  const templates: FullBaseTemplate[] = [];
  const residuals: PackingUnit[] = [];
  for (const u of units) {
    const anchor = u.tasks.find(t => t.isTarget) ?? u.tasks[0];
    const pLabel = u.id ?? anchor.option.id;
    const targetCountInUnit = u.tasks.filter(t => t.isTarget).length;
    const exactTargetBases =
      targetCountInUnit === 1 && anchor.isTarget && hasPos(anchor.targetBaseCount)
        ? Math.min(64, Math.max(1, Math.floor(anchor.targetBaseCount)))
        : undefined;
    const probeKey = formatBaseKey({ kind: 'probe', scope: pLabel });
    let rs =
      exactTargetBases === 1
        ? rt.resolveSite(singleKey, u.tasks)
        : rt.resolveSite(probeKey, u.tasks);
    if (rs.missing) {
      rs =
        exactTargetBases === 1
          ? rt.resolveSite(probeKey, u.tasks)
          : rt.resolveSite(singleKey, u.tasks);
    }
    if (rs.missing) {
      continue;
    }
    const adapted = applySiteToTasks(u.tasks, rs.site);
    const aAnchor = adapted.find(t => t.isTarget) ?? adapted[0];
    const prof = rt.binProf(adapted, rs.site);
    const pMode: 'profit' | 'output' =
      u.vertical && ctx.config.mode !== 'output' ? 'profit' : 'output';
    const maxArea = rt.resolveMaxArea(rs.site);
    const pKey = JSON.stringify([
      adapted.map(t => [
        t.option.id,
        t.isTarget ? 1 : 0,
        (t.verticalBatchPerUnit ?? 0).toPrecision(5),
        t.option.isExtraction ? [t.option.recipe.DurationMs, t.option.netOutput] : 0,
      ]),
      pMode,
      prof.industry,
      prof.isHybridMining,
      prof.cogcIndustry,
      prof.experts,
      maxArea,
      rs.req.hasFarming ? (rs.site?.fertility ?? ctx.config.agricultureFertility ?? '') : '',
      resolveSiteCorporateHq(ctx.config, rs.site) ? 1 : 0,
      resolveConfigAddedPermits(ctx.config),
    ]);
    const probe = getOr(
      ctx.c.probe,
      pKey,
      () =>
        rt.packBin(
          probeKey,
          0,
          adapted.map(t => ({
            ...t,
            minDailyOutput: 0,
            isTarget: t.isTarget || (!u.vertical && t === aAnchor),
          })),
          rs.site,
          pMode,
          aAnchor.option.outputTicker,
        ).base ?? null,
    );
    const maxOut =
      probe?.production.flatMap(p => p.lines).find(l => l.option.id === aAnchor.option.id)
        ?.dailyNetOutput ?? 0;
    // 纯“按基地数”终端产物严格按设定座数创建模板基地，避免因集团总部/CoGC/STO 探针差异把 1 座拆成 2 座。
    if (exactTargetBases !== undefined && probe && maxOut > EPS) {
      templates.push({
        tasks: adapted,
        count: exactTargetBases,
        base: probe,
        site: rs.site,
        mode: pMode,
        vertical: u.vertical,
        anchorId: aAnchor.option.id,
      });
      continue;
    }
    const reqOut = aAnchor.minDailyOutput;
    if (
      !probe ||
      maxOut <= EPS ||
      (!u.vertical && reqOut <= maxOut) ||
      (u.vertical && reqOut < maxOut * (1 - 1e-4))
    ) {
      residuals.push({ tasks: adapted, vertical: u.vertical, id: u.id });
      continue;
    }
    const fullCount = Math.min(
      64,
      u.vertical
        ? Math.floor((reqOut + maxOut * 1e-4) / maxOut)
        : Math.floor((reqOut - EPS) / maxOut),
    );
    if (fullCount > 0) {
      templates.push({
        tasks: adapted,
        count: fullCount,
        base: probe,
        site: rs.site,
        mode: pMode,
        vertical: u.vertical,
        anchorId: aAnchor.option.id,
      });
    }
    const rem = Math.max(0, reqOut - fullCount * maxOut);
    // 终端垂直产线剩余需求极小（不足满基 1%）时直接接受整数建筑带来的微小缺口，
    // 不再为此额外建一座完整/残余终端基地。
    const negligibleTerminalRem =
      u.vertical && adapted.some(t => t.isTarget) && rem <= maxOut * 0.01;
    if (!negligibleTerminalRem && rem > maxOut * 1e-4 && rem > EPS) {
      const clamped = Math.min(maxOut, rem);
      const ratio = reqOut > EPS ? clamped / reqOut : 0;
      residuals.push(
        u.vertical
          ? {
              tasks: adapted.map(t => ({
                ...t,
                minDailyOutput: hasPos(t.verticalBatchPerUnit)
                  ? clamped * t.verticalBatchPerUnit * t.option.netOutput
                  : t.minDailyOutput * ratio,
              })),
              vertical: true,
              id: u.id,
            }
          : { tasks: [{ ...aAnchor, minDailyOutput: clamped }], vertical: false },
      );
    }
  }
  return { templates, residuals };
}

function estimateUnitArea(rt: GroupPackRuntime, u: PackingUnit): number {
  const { ctx } = rt;
  const prof = rt.binProf(u.tasks);
  return u.tasks.reduce((sum, t) => {
    const eff = Math.max(
      EPS,
      getBuildingEfficiency(
        ctx,
        t.option.building,
        prof.cogcIndustry,
        prof.experts,
        ctx.config.agricultureFertility,
        undefined,
        resolveSiteCorporateHq(ctx.config),
      ),
    );
    const opb = ((DAY_MS * eff) / Math.max(1, t.option.recipe.DurationMs)) * t.option.netOutput;
    const needBlds = opb > EPS ? Math.max(1, t.minDailyOutput / opb) : 1;
    return sum + needBlds * t.option.building.AreaCost;
  }, 0);
}

/** 先满足垂直产线束，再按实际所需建筑占地降序并以亲和度（垂直上下游 > 同建筑 > 紧致度）装箱。 */
function packResidualUnitsIntoBins(
  rt: GroupPackRuntime,
  residuals: readonly PackingUnit[],
): PackingTask[][] {
  const { ctx, preferDedicated } = rt;
  const sorted = [...residuals];
  const residualAreas = new Map(sorted.map(u => [u, estimateUnitArea(rt, u)]));
  sorted.sort((a, b) => {
    if (a.vertical !== b.vertical) {
      return a.vertical ? -1 : 1;
    }
    return (residualAreas.get(b) ?? 0) - (residualAreas.get(a) ?? 0);
  });

  const residualBins: PackingTask[][] = [];
  for (const u of sorted) {
    const uBlds = new Set(u.tasks.map(t => t.option.building.Ticker));
    let bestBinIdx = -1;
    let bestAffinity = -Infinity;
    for (let bi = 0; bi < residualBins.length; bi++) {
      const bin = residualBins[bi];
      const binBlds = new Set(bin.map(t => t.option.building.Ticker));
      const sharedBld = [...uBlds].some(bt => binBlds.has(bt));
      const addedNewBld = [...uBlds].some(bt => !binBlds.has(bt));
      const vertical = hasVerticalLink(bin, u.tasks);
      if (
        preferDedicated &&
        !vertical &&
        (!sharedBld || addedNewBld || binBlds.size > uBlds.size)
      ) {
        continue;
      }
      const comb = [...bin, ...u.tasks];
      if (!fitsQueueSlots(comb, ctx.config.queueSlots)) {
        continue;
      }
      const rs = rt.resolveSite('', comb);
      if (rs.missing) {
        continue;
      }
      const adapted = applySiteToTasks(comb, rs.site);
      const prof = rt.binProf(adapted, rs.site);
      const fert = rs.req.hasFarming
        ? (rs.site?.fertility ?? ctx.config.agricultureFertility)
        : ctx.config.agricultureFertility;
      const hasCorpHq = resolveSiteCorporateHq(ctx.config, rs.site);
      const trialMaxArea = rt.resolveMaxArea(rs.site);
      const trialSpecs = minBuildingSpecs(
        ctx,
        adapted,
        prof.cogcIndustry,
        prof.experts,
        fert,
        hasCorpHq,
      );
      let quickArea = ctx.coreArea;
      const reqWf = createEmptyWorkforce();
      let feasible = trialSpecs.length > 0;
      for (const sp of trialSpecs) {
        if (sp.count <= 0) {
          continue;
        }
        quickArea += sp.count * sp.building.AreaCost;
        reqWf.Pioneers += sp.building.Pioneers * sp.count;
        reqWf.Settlers += sp.building.Settlers * sp.count;
        reqWf.Technicians += sp.building.Technicians * sp.count;
        reqWf.Engineers += sp.building.Engineers * sp.count;
        reqWf.Scientists += sp.building.Scientists * sp.count;
      }
      if (!feasible || quickArea > trialMaxArea) {
        continue;
      }
      const trialHab = solveMinAreaHousing(ctx, reqWf, trialMaxArea);
      const trialArea = trialHab ? quickArea + trialHab.totalArea : Infinity;
      if (trialArea > trialMaxArea) {
        continue;
      }
      for (const sp of trialSpecs) {
        const eff = getBuildingEfficiency(
          ctx,
          sp.building,
          prof.cogcIndustry,
          prof.experts,
          fert,
          undefined,
          hasCorpHq,
        );
        let minTotal = 0;
        for (const task of sp.tasks) {
          const bpb = (DAY_MS * eff) / task.option.recipe.DurationMs;
          const minB = task.minDailyOutput > 0 ? task.minDailyOutput / task.option.netOutput : 0;
          minTotal += bpb > 0 ? minB / bpb : Infinity;
        }
        if (minTotal > sp.count + 1e-6) {
          feasible = false;
          break;
        }
      }
      if (!feasible) {
        continue;
      }
      const affinity =
        (vertical ? 10_000 : 0) +
        (sharedBld ? (addedNewBld ? 1_500 : 3_000) : 0) -
        (addedNewBld ? 500 : 0) +
        trialArea * 0.1;
      if (affinity > bestAffinity) {
        bestAffinity = affinity;
        bestBinIdx = bi;
      }
    }
    if (bestBinIdx >= 0) {
      residualBins[bestBinIdx].push(...u.tasks);
    } else {
      residualBins.push([...u.tasks]);
    }
  }
  return residualBins;
}

function assignDemandAndRecalc(
  ctx: PackerContext,
  b: ChainPlannedBase,
  rem: Map<string, number>,
  tSet: ReadonlySet<string>,
  tplIntraTickers?: ReadonlySet<string>,
): ChainPlannedBase {
  const c = cloneBase(b, b.index);
  const ext = new Map<string, number>();
  const { outputs: outs, inputs: ins } = aggregateProductionFlows(c.production);
  const intraRem = c.isManuallyEdited ? new Map(ins) : undefined;
  for (const g of c.production) {
    for (const l of g.lines) {
      const alloc = Math.min(rem.get(l.option.id) ?? 0, l.dailyNetOutput);
      rem.set(l.option.id, Math.max(0, (rem.get(l.option.id) ?? 0) - alloc));
      if (c.isManuallyEdited) {
        const ticker = l.option.outputTicker;
        const intra = intraRem?.get(ticker) ?? 0;
        if (intra > EPS) {
          intraRem!.set(ticker, 0);
        }
        // 模板需求本身仅对模板内互相消耗的物料包含站内消耗；其它产线的 alloc 是纯外部需求，
        // 不能再减一次手动编辑新增的站内消耗，同时保留站内需求展示。
        const extAlloc = tplIntraTickers?.has(ticker) === true ? Math.max(0, alloc - intra) : alloc;
        l.requiredDailyOutput = extAlloc + intra;
        if (extAlloc > EPS) {
          addMap(ext, ticker, extAlloc);
        }
      } else {
        l.requiredDailyOutput = alloc;
        if (l.requiredDailyOutput > EPS) {
          addMap(ext, l.option.outputTicker, l.requiredDailyOutput);
        }
      }
    }
  }
  if (hasPos(ctx.config.maxSurplusMarketShare)) {
    if (!c.isManuallyEdited) {
      subtractIntraDemand(ext, ins);
    }
    Object.assign(
      c,
      calcFinancials(
        ctx,
        outs,
        ins,
        c.workforceConsumption,
        ext,
        tSet,
        c.dailyRepairs,
        c.buildCost,
      ),
    );
  }
  return c;
}

function instantiateTemplates(
  rt: GroupPackRuntime,
  templates: readonly FullBaseTemplate[],
  totalCnt: number,
): { bases: ChainPlannedBase[]; templateEdited: Set<string>; seq: number } {
  const { ctx, options, cfgTargets } = rt;
  const bases: ChainPlannedBase[] = [];
  const templateEdited = new Set<string>();
  let seq = 0;

  for (const tpl of templates) {
    const rem = new Map<string, number>();
    const tSet = new Set(cfgTargets);
    const tplOutputs = new Set<string>();
    const tplIntraTickers = new Set<string>();
    for (const t of tpl.tasks) {
      addMap(rem, t.option.id, t.minDailyOutput);
      tplOutputs.add(t.option.outputTicker);
      if (t.isTarget) {
        tSet.add(t.option.outputTicker);
      }
    }
    for (const t of tpl.tasks) {
      for (const inp of t.option.recipe.Inputs) {
        if (inp.CommodityTicker && inp.Amount > 0 && tplOutputs.has(inp.CommodityTicker)) {
          tplIntraTickers.add(inp.CommodityTicker);
        }
      }
    }
    const targetOptionIds = tpl.tasks.filter(t => t.isTarget).map(t => t.option.id);
    const targetTickers = [
      ...new Set(tpl.tasks.filter(t => t.isTarget).map(t => t.option.outputTicker)),
    ];
    const hasExactBaseCountTarget = tpl.tasks.some(t => t.isTarget && hasPos(t.targetBaseCount));
    const tplMaxArea = rt.resolveMaxArea(tpl.site);
    const maxAttempts = tpl.count + 16;
    let fulfilled = 0;
    for (let attempt = 0; fulfilled < tpl.count && attempt < maxAttempts; attempt++) {
      // 手动编辑过的终端基地已能覆盖目标需求时，不再额外补建终端基地（仅适用于按日产量模式；按基地数模式需保留用户设定的座数）。
      if (
        fulfilled > 0 &&
        !hasExactBaseCountTarget &&
        templateEdited.size > 0 &&
        targetOptionIds.length > 0 &&
        targetOptionIds.every(id => (rem.get(id) ?? 0) <= EPS)
      ) {
        break;
      }
      const nSeq = rt.nextSeq(seq);
      const key = rt.slotKey(nSeq);
      const rs = rt.resolveSite(key, tpl.tasks);
      if (rs.missing) {
        fulfilled++;
        continue;
      }
      seq = nSeq;
      let custom =
        ctx.config.stoOverrides[key] !== undefined ||
        rs.site?.planetId !== tpl.site?.planetId ||
        rt.resolveMaxArea(rs.site) !== tplMaxArea ||
        resolveSiteCorporateHq(ctx.config, rs.site) !== resolveSiteCorporateHq(ctx.config, tpl.site)
          ? rt.packBin(
              key,
              options.startIndex + seq - 1,
              tpl.tasks.map(t => ({
                ...t,
                minDailyOutput: 0,
                isTarget: t.isTarget || (!tpl.vertical && t.option.id === tpl.anchorId),
              })),
              rs.site,
              tpl.mode,
              totalCnt === 1 ? 0 : seq,
            ).base
          : undefined;
      const prof = rt.binProf(tpl.tasks, rs.site);
      let raw = custom ?? {
        ...tpl.base,
        key,
        index: options.startIndex + seq - 1,
        label: totalCnt === 1 ? prof.labelPrefix : `${prof.labelPrefix} #${seq}`,
      };
      // 最后一座终端垂直基地如果只剩部分需求，按剩余需求量缩容，不再复制整座满编基地。
      if (targetOptionIds.length > 0) {
        const anchorId = targetOptionIds[0];
        const anchorTask = tpl.tasks.find(t => t.option.id === anchorId);
        const fullTargetOut =
          (custom ?? tpl.base).production.flatMap(g => g.lines).find(l => l.option.id === anchorId)
            ?.dailyNetOutput ?? 0;
        const remTarget = rem.get(anchorId) ?? 0;
        const isVerticalBundle =
          tpl.tasks.length > 0 &&
          tpl.tasks.every(
            t => t.verticalBundleId && t.verticalBundleId === tpl.tasks[0].verticalBundleId,
          );
        if (
          isVerticalBundle &&
          anchorTask &&
          !hasPos(anchorTask.targetBaseCount) &&
          fullTargetOut > EPS &&
          remTarget > EPS &&
          remTarget < fullTargetOut * (1 - 1e-4) &&
          anchorTask.minDailyOutput > EPS
        ) {
          const ratio = remTarget / anchorTask.minDailyOutput;
          const partialTasks = tpl.tasks.map(t => ({
            ...t,
            minDailyOutput: t.minDailyOutput * ratio,
          }));
          const partial = rt.packBin(
            key,
            options.startIndex + seq - 1,
            partialTasks,
            rs.site,
            tpl.mode,
            totalCnt === 1 ? 0 : seq,
          ).base;
          if (partial) {
            custom = partial;
            raw = partial;
          }
        }
      }
      // 先应用手动编辑再按实际产出扣减需求，避免手动改动后的终端基地仍按原计划扩产/补建。
      let isEditedOtherProduct = false;
      if (hasManualBaseEdit(ctx.config.baseEdits?.[key])) {
        raw = rt.applyEdit(raw);
        templateEdited.add(key);
        if (
          hasExactBaseCountTarget &&
          targetTickers.length > 0 &&
          !targetTickers.some(t => raw.producedTickers.includes(t))
        ) {
          // 该槽位被用户手动编辑成了同行业的其它产物（例如电子 #2 手编为 WAI），保留手编基地但不占用终端座数名额。
          isEditedOtherProduct = true;
        }
      }
      if (hasExactBaseCountTarget && !isEditedOtherProduct) {
        for (const id of targetOptionIds) {
          const lineOut =
            raw.production.flatMap(g => g.lines).find(l => l.option.id === id)?.dailyNetOutput ?? 0;
          if (lineOut > EPS && (rem.get(id) ?? 0) < lineOut) {
            rem.set(id, lineOut);
          }
        }
      }
      bases.push(assignDemandAndRecalc(ctx, raw, rem, tSet, tplIntraTickers));
      if (!isEditedOtherProduct) {
        fulfilled++;
      }
    }
  }
  return { bases, templateEdited, seq };
}

function packResidualBinsWithOverflowFallback(
  rt: GroupPackRuntime,
  residualBins: readonly PackingTask[][],
  startSeq: number,
  totalCnt: number,
  bases: ChainPlannedBase[],
): void {
  const { ctx, options, hasReserved, cfgTargets } = rt;
  let seq = startSeq;
  for (const bin of residualBins) {
    const nSeq = rt.nextSeq(seq);
    const key = rt.slotKey(nSeq);
    const rs = rt.resolveSite(key, bin);
    if (rs.missing) {
      continue;
    }
    const packed = rt.packBin(
      key,
      options.startIndex + nSeq - 1,
      bin,
      rs.site,
      options.expandMode,
      totalCnt === 1 && seq === 0 && !hasReserved ? 0 : nSeq,
    ).base;
    if (packed) {
      seq = nSeq;
      bases.push(packed);
      continue;
    }
    for (const task of bin) {
      let rem = task.minDailyOutput;
      const keepZeroOnce =
        task.isTarget || ctx.config.overrides[task.option.outputTicker]?.mode === 'produce';
      for (let g = 0; g < 16 && (rem > EPS || (g === 0 && keepZeroOnce)); g++) {
        const oSeq = rt.nextSeq(seq);
        const oKey = rt.slotKey(oSeq);
        const cur = { ...task, minDailyOutput: rem };
        const ors = rt.resolveSite(oKey, [cur]);
        if (ors.missing) {
          break;
        }
        const direct = rt.packBin(
          oKey,
          options.startIndex + oSeq - 1,
          [cur],
          ors.site,
          options.expandMode,
          oSeq,
        ).base;
        if (direct) {
          seq = oSeq;
          bases.push(direct);
          break;
        }
        const full = rt.packBin(
          oKey,
          options.startIndex + oSeq - 1,
          [{ ...cur, minDailyOutput: 0, isTarget: true }],
          ors.site,
          'output',
          oSeq,
        ).base;
        const prod =
          full?.production.flatMap(p => p.lines).find(l => l.option.id === cur.option.id)
            ?.dailyNetOutput ?? 0;
        if (!full || prod <= EPS) {
          break;
        }
        seq = oSeq;
        const tSet = new Set(cfgTargets);
        if (task.isTarget) {
          tSet.add(task.option.outputTicker);
        }
        bases.push(assignDemandAndRecalc(ctx, full, new Map([[cur.option.id, rem]]), tSet));
        rem -= prod;
      }
    }
  }
}

export function packGroupIntoBases(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  options: PackGroupOptions,
): ChainPlannedBase[] {
  if (tasks.length === 0) {
    return [];
  }
  const rt = createGroupRuntime(ctx, options);
  const firstSeq = rt.nextSeq(0);
  const singleKey = rt.slotKey(firstSeq);
  const hasManual =
    rt.hasReserved ||
    options.siteSpec !== undefined ||
    options.constraints !== undefined ||
    Boolean(ctx.config.corporateHqPlanetId) ||
    Object.entries(ctx.config.baseEdits ?? {}).some(
      ([k, v]) => belongsToGroup(k, options.groupKey) && hasManualBaseEdit(v),
    ) ||
    Object.keys(ctx.config.stoOverrides).some(k => belongsToGroup(k, options.groupKey));
  let cacheKey: string | undefined;
  if (!hasManual) {
    const previewSite = ctx.planetConstraints ? rt.resolveSite(singleKey, tasks).site : undefined;
    cacheKey = JSON.stringify([
      options.groupKey,
      options.labelPrefix,
      options.industry,
      options.cogcIndustry,
      options.expandMode,
      options.isHybridMining,
      ctx.config.preferDedicatedBuildings === true ? 1 : 0,
      resolveConfigAddedPermits(ctx.config),
      rt.resolveMaxArea(previewSite),
      previewSite
        ? [
            previewSite.planetId,
            previewSite.fertility ?? '',
            Object.entries(previewSite.resourceFactors).sort(([a], [b]) => a.localeCompare(b)),
            previewSite.cogcIndustries ?? '',
            previewSite.hasCorporateHq ? 1 : 0,
          ]
        : 0,
      Object.entries(options.experts)
        .filter(([, v]) => v > 0)
        .sort(([a], [b]) => a.localeCompare(b)),
      tasks.map(t => [
        t.option.id,
        t.option.isExtraction ? [t.option.recipe.DurationMs, t.option.netOutput] : 0,
        t.minDailyOutput.toPrecision(8),
        t.isTarget ? 1 : 0,
        t.targetBaseCount ?? 0,
        t.verticalBundleId ?? '',
        t.verticalBatchPerUnit?.toPrecision(6) ?? '',
      ]),
    ]);
    const hit = ctx.c.grp.get(cacheKey);
    if (hit) {
      return hit.map((b, i) => cloneBase(b, options.startIndex + i));
    }
  }
  const save = (res: ChainPlannedBase[]) =>
    !cacheKey
      ? res
      : (ctx.c.grp.set(cacheKey, res), res.map((b, i) => cloneBase(b, options.startIndex + i)));

  const fastPath = trySingleBaseFastPath(rt, tasks, firstSeq, singleKey);
  if (fastPath) {
    return save(fastPath);
  }

  const { templates, residuals } = decomposeIntoUnitsAndTemplates(rt, tasks, singleKey);
  const residualBins = packResidualUnitsIntoBins(rt, residuals);
  const totalCnt =
    templates.reduce((s, x) => s + x.count, 0) +
    residualBins.length +
    (options.reservedKeys?.size ?? 0);
  const { bases, templateEdited, seq } = instantiateTemplates(rt, templates, totalCnt);
  packResidualBinsWithOverflowFallback(rt, residualBins, seq, totalCnt, bases);

  return save(bases.map(b => (templateEdited.has(b.key) ? b : rt.applyEdit(b))));
}
