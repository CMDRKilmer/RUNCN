import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import {
  MAX_BASE_AREA,
  type ChainEconomics,
  type ChainNodeOverride,
  type ChainPlannedBase,
  type ChainRecipeOption,
} from '../domain/types';

const EPS = 1e-6;
const DAY_MS = 86_400_000;

export type VerticalBundleKind = 'terminal' | 'component';

export interface VerticalBundleMember {
  option: ChainRecipeOption;
  batchPerUnit: number;
  isTarget: boolean;
}

export interface VerticalBundle {
  bundleId: string;
  kind: VerticalBundleKind;
  terminalTicker: string;
  buildingTicker: string;
  industry: string;
  members: VerticalBundleMember[];
}

export interface VerticalBundleTask {
  option: ChainRecipeOption;
  minDailyOutput: number;
  isTarget: boolean;
  targetBaseCount?: number;
  verticalBundleId?: string;
  verticalBundleKind?: VerticalBundleKind;
  verticalBatchPerUnit?: number;
}

export interface VerticalBundleBuildContext {
  economics: ChainEconomics;
  overrides: Readonly<Record<string, ChainNodeOverride>>;
  coreArea: number;
  maxArea?: number;
}

interface IoItem {
  CommodityTicker: string;
  Amount: number;
}

const addMap = (map: Map<string, number>, key: string, delta: number) => {
  if (delta !== 0) {
    map.set(key, (map.get(key) ?? 0) + delta);
  }
};

const pushList = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
};

const eachIo = (
  items: readonly IoItem[],
  fn: (ticker: string, amount: number) => void,
  exclude?: string,
) => {
  for (const item of items) {
    if (item.CommodityTicker && item.Amount > 0 && item.CommodityTicker !== exclude) {
      fn(item.CommodityTicker, item.Amount);
    }
  }
};

const hashSig = (input: string): string => {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h = Math.imul(h ^ input.charCodeAt(i), 16777619);
  }
  return (h >>> 0).toString(36);
};

export function makeVerticalBundleId(kind: VerticalBundleKind, scope: string): string {
  return `${kind}:${scope}`;
}

export function isComponentVerticalBundle(
  task: Pick<VerticalBundleTask, 'verticalBundleKind'>,
): boolean {
  return task.verticalBundleKind === 'component';
}

export function isTerminalVerticalBundle(
  task: Pick<VerticalBundleTask, 'verticalBundleKind'>,
): boolean {
  return task.verticalBundleKind === 'terminal';
}

/**
 * Topological sort over recipe dependency nodes (consumers before their upstream inputs).
 * Optionally includes co-output links when ordering bundle members.
 */
export function topoSortRecipes(
  nodes: ReadonlySet<string>,
  recipes: ReadonlyMap<string, ChainRecipeOption>,
  includeOutputs: boolean,
  tie?: (a: string, b: string) => number,
): string[] {
  const inDeg = new Map([...nodes].map(t => [t, 0]));
  const adj = new Map<string, string[]>([...nodes].map(t => [t, []]));
  for (const ticker of nodes) {
    const opt = recipes.get(ticker);
    if (!opt) {
      continue;
    }
    const seen = new Set<string>();
    const link = (dep: string) => {
      if (dep !== ticker && nodes.has(dep) && !seen.has(dep)) {
        seen.add(dep);
        adj.get(ticker)!.push(dep);
        addMap(inDeg, dep, 1);
      }
    };
    eachIo(opt.recipe.Inputs, link, ticker);
    if (includeOutputs) {
      eachIo(opt.recipe.Outputs, link, ticker);
    }
  }
  const queue = [...inDeg.entries()].filter(([, d]) => d === 0).map(([node]) => node);
  const order: string[] = [];
  while (queue.length > 0) {
    if (tie && queue.length > 1) {
      queue.sort(tie);
    }
    const cur = queue.shift()!;
    order.push(cur);
    for (const dep of adj.get(cur) ?? []) {
      const nextDeg = (inDeg.get(dep) ?? 1) - 1;
      inDeg.set(dep, nextDeg);
      if (nextDeg === 0) {
        queue.push(dep);
      }
    }
  }
  for (const node of nodes) {
    if (!order.includes(node)) {
      order.push(node);
    }
  }
  return order;
}

/** BFS upstream dependency walk starting from a non-extraction terminal recipe. */
export function walkVerticalDeps(
  start: string,
  getOpt: (ticker: string) => ChainRecipeOption | undefined,
  onDep: (dep: string, termOpt: ChainRecipeOption) => boolean,
): void {
  const termOpt = getOpt(start);
  if (!termOpt || termOpt.isExtraction) {
    return;
  }
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curOpt = getOpt(cur);
    if (!curOpt) {
      continue;
    }
    eachIo(
      curOpt.recipe.Inputs,
      dep => {
        if (!seen.has(dep)) {
          seen.add(dep);
          if (onDep(dep, termOpt)) {
            queue.push(dep);
          }
        }
      },
      cur,
    );
  }
}

/**
 * Self-make margin per batch of an intermediate recipe inside a vertical line:
 * buy-cost avoided on primary output + sell-value of secondary outputs - buy-cost of inputs.
 */
export function calcVerticalSelfMakeMargin(
  option: ChainRecipeOption,
  economics: ChainEconomics,
): number | undefined {
  const buySelf = economics.getBuyPrice(option.outputTicker);
  if (buySelf === undefined) {
    return undefined;
  }
  let credit = buySelf * option.netOutput;
  let cost = 0;
  let missing = false;
  const accumulate = (items: readonly IoItem[], isBuy: boolean) => {
    eachIo(
      items,
      (ticker, amount) => {
        const price = isBuy ? economics.getBuyPrice(ticker) : economics.getSellPrice(ticker);
        if (price === undefined) {
          missing = true;
        } else if (isBuy) {
          cost += price * amount;
        } else {
          credit += price * amount;
        }
      },
      option.outputTicker,
    );
  };
  accumulate(option.recipe.Outputs, false);
  accumulate(option.recipe.Inputs, true);
  return missing ? undefined : credit - cost;
}

/** Compiles a set of vertically linked recipes into a typed `VerticalBundle`. */
export function compileVerticalBundle(
  terminalTicker: string,
  termOpt: ChainRecipeOption,
  memberSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  kind: VerticalBundleKind = 'terminal',
  bundleId?: string,
): VerticalBundle | undefined {
  if (memberSet.size < 2) {
    return undefined;
  }
  const need = new Map([[terminalTicker, 1]]);
  const byproducts = new Map<string, number>();
  const members: VerticalBundleMember[] = [];
  for (const ticker of topoSortRecipes(memberSet, activeRecipes, true)) {
    const opt = activeRecipes.get(ticker);
    const netNeed = Math.max(0, (need.get(ticker) ?? 0) - (byproducts.get(ticker) ?? 0));
    if (!opt || opt.netOutput <= EPS || netNeed <= EPS) {
      continue;
    }
    const batches = netNeed / opt.netOutput;
    members.push({ option: opt, batchPerUnit: batches, isTarget: ticker === terminalTicker });
    eachIo(opt.recipe.Outputs, (k, a) => addMap(byproducts, k, a * batches), ticker);
    eachIo(
      opt.recipe.Inputs,
      (k, a) => {
        if (memberSet.has(k)) {
          addMap(need, k, a * batches);
        }
      },
      ticker,
    );
  }
  if (members.length < 2) {
    return undefined;
  }
  return {
    bundleId: bundleId ?? makeVerticalBundleId(kind, terminalTicker),
    kind,
    terminalTicker,
    buildingTicker: termOpt.building.Ticker,
    industry: termOpt.expertise,
    members,
  };
}

/** Lower-bound area estimate for fitting 1 balanced unit of a vertical bundle on a single base. */
export function estimateBundleMinArea(
  bundle: VerticalBundle,
  termBuildingTicker: string,
  coreArea: number,
): number {
  const loadByBuilding = new Map<string, { building: FioBuilding; load: number }>();
  for (const member of bundle.members) {
    const existing = loadByBuilding.get(member.option.building.Ticker) ?? {
      building: member.option.building,
      load: 0,
    };
    existing.load += (member.batchPerUnit * Math.max(1, member.option.recipe.DurationMs)) / DAY_MS;
    loadByBuilding.set(member.option.building.Ticker, existing);
  }
  const termLoad = loadByBuilding.get(termBuildingTicker)?.load ?? 0;
  if (termLoad <= EPS) {
    return Infinity;
  }
  let area = coreArea;
  const pops = [0, 0, 0, 0, 0];
  for (const { building, load } of loadByBuilding.values()) {
    const count = Math.max(1, Math.ceil(load / termLoad - 1e-5));
    area += count * building.AreaCost;
    pops[0] += building.Pioneers * count;
    pops[1] += building.Settlers * count;
    pops[2] += building.Technicians * count;
    pops[3] += building.Engineers * count;
    pops[4] += building.Scientists * count;
  }
  return area + pops.reduce((sum, p) => sum + (p > 0 ? Math.ceil(p / 100) * 10 : 0), 0);
}

/**
 * Builds terminal vertical bundles (`kind: 'terminal'`) for every active non-extraction terminal,
 * first absorbing same-building intermediates and then same-industry cross-building intermediates
 * that fit within `maxArea`.
 */
export function buildTerminalVerticalBundles(
  ctx: VerticalBundleBuildContext,
  terminals: readonly { ticker: string }[],
  targetSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  selfSet: ReadonlySet<string>,
  queueSlots: number,
): Map<string, VerticalBundle> {
  const bundles = new Map<string, VerticalBundle>();
  const maxArea =
    ctx.maxArea !== undefined && Number.isFinite(ctx.maxArea) && ctx.maxArea > 0
      ? ctx.maxArea
      : MAX_BASE_AREA;

  for (const term of terminals) {
    const termOpt = selfSet.has(term.ticker) ? activeRecipes.get(term.ticker) : undefined;
    if (!termOpt || termOpt.isExtraction) {
      continue;
    }
    const termBld = termOpt.building.Ticker;
    const memberSet = new Set([term.ticker]);
    const bldSlots = new Map([[termBld, 1]]);

    for (const crossBuilding of [false, true]) {
      const queue = [...memberSet];
      const visited = new Set(memberSet);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const curOpt = activeRecipes.get(cur);
        if (!curOpt) {
          continue;
        }
        eachIo(
          curOpt.recipe.Inputs,
          dep => {
            if (visited.has(dep)) {
              return;
            }
            if (crossBuilding) {
              visited.add(dep);
            }
            const depOpt =
              !memberSet.has(dep) && !targetSet.has(dep) && selfSet.has(dep)
                ? activeRecipes.get(dep)
                : undefined;
            if (
              !depOpt ||
              depOpt.isExtraction ||
              (crossBuilding
                ? depOpt.expertise !== termOpt.expertise
                : depOpt.building.Ticker !== termBld)
            ) {
              return;
            }
            const margin =
              ctx.overrides[dep]?.mode === 'produce'
                ? 1
                : calcVerticalSelfMakeMargin(depOpt, ctx.economics);
            const depBld = depOpt.building.Ticker;
            const slots = bldSlots.get(depBld) ?? 0;
            if (
              margin === undefined ||
              margin <= EPS ||
              slots >= queueSlots ||
              (slots === 0 && bldSlots.size >= 6)
            ) {
              return;
            }
            if (crossBuilding) {
              const trial = compileVerticalBundle(
                term.ticker,
                termOpt,
                new Set([...memberSet, dep]),
                activeRecipes,
                'terminal',
              );
              if (!trial || estimateBundleMinArea(trial, termBld, ctx.coreArea) > maxArea) {
                return;
              }
            }
            memberSet.add(dep);
            visited.add(dep);
            bldSlots.set(depBld, slots + 1);
            queue.push(dep);
          },
          cur,
        );
      }
    }
    const compiled = compileVerticalBundle(
      term.ticker,
      termOpt,
      memberSet,
      activeRecipes,
      'terminal',
    );
    if (compiled) {
      bundles.set(term.ticker, compiled);
    }
  }
  return bundles;
}

/** Expands a `VerticalBundle` into typed `VerticalBundleTask[]` for a given terminal demand. */
export function toVerticalBundleTasks(
  bundle: VerticalBundle,
  terminalDailyOutput: number,
  targetBaseCount?: number,
): VerticalBundleTask[] {
  const safeOut = Math.max(0, terminalDailyOutput);
  return bundle.members.map(member => ({
    option: member.option,
    minDailyOutput: safeOut * member.batchPerUnit * member.option.netOutput,
    isTarget: member.isTarget,
    targetBaseCount: member.isTarget ? targetBaseCount : undefined,
    verticalBundleId: bundle.bundleId,
    verticalBundleKind: bundle.kind,
    verticalBatchPerUnit: member.batchPerUnit,
  }));
}

/** Collects intermediate non-extraction tickers produced and consumed inside terminal bases. */
export function collectVerticalTerminalIntermediates(
  bases: readonly ChainPlannedBase[],
  targetSet: ReadonlySet<string>,
): Set<string> {
  const result = new Set<string>();
  for (const base of bases) {
    const active =
      base.isTerminal === true
        ? base.production
            .filter(g => g.count > 0)
            .flatMap(g => g.lines.filter(l => l.dailyBatches > EPS))
        : [];
    if (active.length < 2) {
      continue;
    }
    const nonExt = new Set(
      active.filter(l => !l.option.isExtraction).map(l => l.option.outputTicker),
    );
    for (const line of active) {
      eachIo(
        line.option.recipe.Inputs,
        dep => {
          if (nonExt.has(dep) && !targetSet.has(dep)) {
            result.add(dep);
          }
        },
        line.option.outputTicker,
      );
    }
  }
  return result;
}

/**
 * Merges connected upstream/downstream tasks inside an industry group into balanced
 * component vertical bundles (`kind: 'component'`), eliminating ad-hoc `vcomp:` prefix conventions.
 * Existing single-bundle terminal components keep their `kind: 'terminal'` and exact ratios intact.
 */
export function bundleVerticalComponents<T extends VerticalBundleTask>(
  tasks: readonly T[],
  groupKey: string,
): T[] {
  if (tasks.length < 2) {
    return [...tasks];
  }
  const merged = new Map<string, T>();
  for (const task of tasks) {
    const key = `${task.option.id}|${task.verticalBundleId ?? ''}`;
    const prev = merged.get(key);
    if (prev) {
      prev.minDailyOutput += task.minDailyOutput;
      prev.isTarget = prev.isTarget || task.isTarget;
      prev.targetBaseCount = prev.targetBaseCount ?? task.targetBaseCount;
      prev.verticalBundleKind = prev.verticalBundleKind ?? task.verticalBundleKind;
    } else {
      merged.set(key, { ...task });
    }
  }
  const list = [...merged.values()];
  if (list.length < 2) {
    return list;
  }

  const bundledOptIds = new Set<string>();
  const byOutput = new Map<string, number[]>();
  for (let i = 0; i < list.length; i++) {
    pushList(byOutput, list[i].option.outputTicker, i);
    if (list[i].verticalBundleId) {
      bundledOptIds.add(`${list[i].option.id}|${list[i].verticalBundleId}`);
    }
  }

  const parent = list.map((_, i) => i);
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]];
      cur = parent[cur];
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent[rb] = ra;
    }
  };

  for (let i = 0; i < list.length; i++) {
    const opt = list[i].option;
    const iBundle = list[i].verticalBundleId;
    for (const inp of opt.recipe.Inputs) {
      if (!inp.CommodityTicker || inp.Amount <= 0) {
        continue;
      }
      for (const j of byOutput.get(inp.CommodityTicker) ?? []) {
        if (j === i) {
          continue;
        }
        // Preserve terminal vertical bundle ratio purity when cross-industry extra demand
        // arrives as an unbundled task for a recipe already inside that bundle.
        if (
          iBundle !== undefined &&
          list[j].verticalBundleId === undefined &&
          bundledOptIds.has(`${list[j].option.id}|${iBundle}`)
        ) {
          continue;
        }
        union(i, j);
      }
    }
  }

  const components = new Map<number, number[]>();
  for (let i = 0; i < list.length; i++) {
    pushList(components, find(i), i);
  }

  const output: T[] = [];
  for (const ids of components.values()) {
    const members = ids.map(i => list[i]);
    if (
      ids.length < 2 ||
      members.some(
        t =>
          !Number.isFinite(t.minDailyOutput) ||
          t.minDailyOutput <= EPS ||
          !Number.isFinite(t.option.netOutput) ||
          t.option.netOutput <= EPS,
      )
    ) {
      output.push(...members);
      continue;
    }

    const firstBundle = members[0].verticalBundleId;
    if (firstBundle && members.every(t => t.verticalBundleId === firstBundle)) {
      output.push(...members);
      continue;
    }

    const dedup = new Map<string, T>();
    for (const member of members) {
      const prev = dedup.get(member.option.id);
      if (prev) {
        prev.minDailyOutput += member.minDailyOutput;
        prev.isTarget = prev.isTarget || member.isTarget;
        prev.targetBaseCount = prev.targetBaseCount ?? member.targetBaseCount;
      } else {
        dedup.set(member.option.id, { ...member });
      }
    }
    const compTasks = [...dedup.values()];
    if (compTasks.length < 2) {
      output.push(...members);
      continue;
    }
    const anchor = compTasks.find(t => t.isTarget) ?? compTasks[0];
    const anchorOut = anchor.minDailyOutput;
    if (anchorOut <= EPS) {
      output.push(...members);
      continue;
    }
    const bundleId = makeVerticalBundleId(
      'component',
      `${groupKey}:${hashSig(compTasks.map(t => t.option.id).join('|'))}`,
    );
    const weights: number[] = [];
    let valid = true;
    for (const task of compTasks) {
      const weight = task.minDailyOutput / anchorOut / task.option.netOutput;
      if (!Number.isFinite(weight) || weight <= 0) {
        valid = false;
        break;
      }
      weights.push(weight);
    }
    if (!valid) {
      output.push(...members);
      continue;
    }
    for (let k = 0; k < compTasks.length; k++) {
      output.push({
        ...compTasks[k],
        verticalBundleId: bundleId,
        verticalBundleKind: 'component',
        verticalBatchPerUnit: weights[k],
      });
    }
  }
  return output;
}
