import { reactive } from 'vue';
import { userData } from '@src/store/user-data';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { planetToken } from './plan-naming';

export type PlanActKind = 'GOUCAI' | 'BUJI';

export interface PlanActLaunchEntry {
  plan: UserData.BasePlan;
  version: number;
}

interface StoredPlanets {
  plans: Record<string, UserData.BasePlan>;
}

const STORAGE_KEY = 'runcn-plan-act-planets';
const LEGACY_STORAGE_KEY = 'runcn-plan-act-launches';
const MAX_ENTRIES = 200;

const entries = reactive(new Map<string, PlanActLaunchEntry>());
let versionSequence = 0;

function loadStoredPlanets(): StoredPlanets {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Partial<StoredPlanets>;
      if (stored.plans !== undefined && typeof stored.plans === 'object') {
        return { plans: stored.plans as Record<string, UserData.BasePlan> };
      }
    }
  } catch {
    // sessionStorage 不可用时仅使用内存缓存。
  }
  return { plans: {} };
}

function loadLegacyPlans(): Record<string, UserData.BasePlan> {
  try {
    const raw = sessionStorage.getItem(LEGACY_STORAGE_KEY);
    if (raw) {
      const stored = JSON.parse(raw) as { plans?: Record<string, UserData.BasePlan> };
      if (stored.plans !== undefined && typeof stored.plans === 'object') {
        return stored.plans;
      }
    }
  } catch {
    // 旧窗口的会话快照读不到时按计划 ID 回退。
  }
  return {};
}

function saveStoredPlanets() {
  try {
    const plans = Object.fromEntries([...entries].map(([key, entry]) => [key, entry.plan]));
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ plans }));
  } catch {
    // 配额或存储权限问题不影响当前会话内的窗口。
  }
}

function planSuffix(plan: UserData.BasePlan) {
  return planetToken(plan.planet) || 'NOPLAN';
}

function launchKey(kind: PlanActKind, suffix: string) {
  return `${kind}:${suffix}`;
}

function loadPersistedEntries() {
  for (const [key, plan] of Object.entries(loadStoredPlanets().plans)) {
    if (plan !== null && typeof plan === 'object') {
      entries.set(key, { plan, version: 0 });
    }
  }
}
loadPersistedEntries();

function savedPlanForSuffix(suffix: string) {
  if (suffix.toUpperCase() === 'NOPLAN') {
    return undefined;
  }
  let latest: UserData.BasePlan | undefined;
  for (const plan of userData.basePlans) {
    if (planSuffix(plan).toUpperCase() !== suffix.toUpperCase()) {
      continue;
    }
    if (latest === undefined || (plan.savedAt ?? 0) > (latest.savedAt ?? 0)) {
      latest = plan;
    }
  }
  return latest;
}

function legacyPlanFor(parameters: string[]) {
  const plans = loadLegacyPlans();
  const token = parameters[0];
  if (token && Object.hasOwn(plans, token)) {
    return plans[token];
  }
  const planId = parameters[1];
  if (planId) {
    return userData.basePlans.find(plan => plan.id === planId);
  }
  return undefined;
}

export function resolvePlanActLaunchEntry(
  kind: PlanActKind,
  parameters: string[],
): PlanActLaunchEntry | undefined {
  const suffix = parameters[0];
  if (!suffix) {
    return undefined;
  }
  const existing = entries.get(launchKey(kind, suffix));
  if (existing) {
    return existing;
  }
  const saved = savedPlanForSuffix(suffix);
  if (saved) {
    return { plan: saved, version: 0 };
  }
  const legacy = legacyPlanFor(parameters);
  if (legacy) {
    return { plan: legacy, version: 0 };
  }
  return undefined;
}

export function openPlanActWindow(kind: PlanActKind, plan: UserData.BasePlan) {
  const suffix = planSuffix(plan);
  const key = launchKey(kind, suffix);
  const snapshot = JSON.parse(JSON.stringify(plan)) as UserData.BasePlan;
  entries.delete(key);
  entries.set(key, { plan: snapshot, version: ++versionSequence });
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    entries.delete(oldest);
  }
  saveStoredPlanets();
  void showBuffer(`XIT ${kind} ${suffix}`);
}
