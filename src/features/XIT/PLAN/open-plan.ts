// 打开一份已保存的基地方案，或从星球打开对应界面。
//
// BPLAN 不认「方案 id」：它启动时从工作区 tileState（`bplan-workspace`）里读
// planet / buildings / 价格 等字段，所以「打开某个方案」= 把该方案写进 tileState
// 再开窗口。JH 的列表和 XIT PSEARCH 的星球行都走这里，避免两处各写一份。
import { computed, ref } from 'vue';
import { getTileState } from '@src/store/user-data-tiles';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import tiles from '@src/infrastructure/prun-ui/tiles';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { userData } from '@src/store/user-data';
import { sleep } from '@src/utils/sleep';
import {
  BPLAN_WORKSPACE_REQUEST_ID_KEY,
  BPLAN_WORKSPACE_TARGET_CMD_KEY,
  BPLAN_WORKSPACE_TARGET_EXISTING_KEY,
  BPLAN_WORKSPACE_TARGET_TILE_ID_KEY,
  canTileConsumeBplanWorkspace,
  normalizeBplanCommand,
} from './plan-workspace';

export {
  BPLAN_WORKSPACE_REQUEST_ID_KEY,
  BPLAN_WORKSPACE_TARGET_CMD_KEY,
  BPLAN_WORKSPACE_TARGET_EXISTING_KEY,
  BPLAN_WORKSPACE_TARGET_TILE_ID_KEY,
  canTileConsumeBplanWorkspace,
  normalizeBplanCommand,
};

function writeWorkspaceTarget(ws: Record<string, unknown>, command: string) {
  const normalized = normalizeBplanCommand(command);
  const existing = tiles.find(command, true).find(x => !x.docked && x.container.contains(x.frame));
  ws[BPLAN_WORKSPACE_TARGET_CMD_KEY] = normalized;
  ws[BPLAN_WORKSPACE_TARGET_TILE_ID_KEY] = existing?.id ?? '';
  ws[BPLAN_WORKSPACE_TARGET_EXISTING_KEY] = existing !== undefined;
  ws[BPLAN_WORKSPACE_REQUEST_ID_KEY] = crypto.randomUUID();
}

export function openBasePlan(plan: UserData.BasePlan) {
  const command = 'XIT BPLAN';
  const ws = getTileState('bplan-workspace') as Record<string, unknown>;
  for (const key of Object.keys(ws)) {
    delete ws[key];
  }
  ws.planet = plan.planet;
  ws.permits = plan.permits;
  ws.exchange = plan.exchange;
  ws.buildings = plan.buildings;
  ws.experts = plan.experts;
  ws.cogcIndustry = plan.cogcIndustry;
  ws.corporateHq = plan.corporateHq ?? false;
  ws.customInputPrices = plan.customInputPrices;
  ws.customOutputPrices = plan.customOutputPrices;
  ws.customWfPrices = plan.customWfPrices;
  ws.jhPlanId = plan.id;
  writeWorkspaceTarget(ws, command);
  showBuffer(command);
}

/**
 * 清空工作区，开一张空白方案；带星球时由 BPLAN 自己预填。
 * `cogcIndustry` 是星球当前 COGC 行业（如 AGRICULTURE），传了就作为下拉的默认值。
 */
export function openBlankPlan(planet?: string, cogcIndustry?: string) {
  const targetPlanet = planet?.trim();
  const command = targetPlanet ? `XIT BPLAN ${targetPlanet}` : 'XIT BPLAN';
  const ws = getTileState('bplan-workspace') as Record<string, unknown>;
  for (const key of Object.keys(ws)) {
    delete ws[key];
  }
  if (targetPlanet) {
    ws.planet = targetPlanet;
  }
  const industry = cogcIndustry?.trim();
  if (industry !== undefined && industry !== '') {
    ws.cogcIndustry = industry;
  }
  writeWorkspaceTarget(ws, command);
  showBuffer(command);
}

/**
 * 站点列表只在 BS 面板打开时才由服务端推送。PSEARCH 启动时静默开一个 BS 窗口拿数据，
 * 拿完（或超时）立刻关掉；force 保证不会抢用户已经开着的 BS 窗口。
 */
let sitesLoadPromise: Promise<void> | undefined;

export function ensureSitesLoaded() {
  if (sitesStore.fetched.value) {
    return Promise.resolve();
  }
  sitesLoadPromise ??= loadSites().finally(() => {
    sitesLoadPromise = undefined;
  });
  return sitesLoadPromise;
}

async function loadSites() {
  const done = ref(false);
  void showBuffer('BS', {
    force: true,
    autoClose: true,
    closeWhen: computed(() => done.value || sitesStore.fetched.value),
  }).catch(() => undefined);
  const deadline = Date.now() + 5000;
  while (!sitesStore.fetched.value && Date.now() < deadline) {
    await sleep(100);
  }
  done.value = true;
}

export function hasBase(planet: string): boolean {
  return sitesStore.getByPlanetNaturalId(planet.trim()) !== undefined;
}

/**
 * 星球搜索列表的点击入口：已有基地 → 原生 BS；有保存方案 → 打开该方案；
 * 都没有 → 带星球编码开一张空白规划。
 */
export async function openPlanet(planet: string, cogcIndustry?: string) {
  const target = planet.trim();
  if (!target) {
    return;
  }
  await ensureSitesLoaded();
  if (hasBase(target)) {
    showBuffer(`BS ${target}`);
    return;
  }
  const plan = latestPlanFor(target);
  if (plan !== undefined) {
    openBasePlan(plan);
    return;
  }
  openBlankPlan(target, cogcIndustry);
}

/**
 * 这颗星球上最近的方案（同一星球可能存过多份），没有则返回 undefined。
 * 取 `savedAt` 最新的那份：用户点星球多半是想接着改上次的方案。
 */
export function latestPlanFor(planet: string): UserData.BasePlan | undefined {
  const target = planet.trim().toUpperCase();
  if (target === '') {
    return undefined;
  }
  let best: UserData.BasePlan | undefined;
  for (const plan of userData.basePlans) {
    if ((plan.planet ?? '').trim().toUpperCase() !== target) {
      continue;
    }
    if (best === undefined || (plan.savedAt ?? 0) > (best.savedAt ?? 0)) {
      best = plan;
    }
  }
  return best;
}
