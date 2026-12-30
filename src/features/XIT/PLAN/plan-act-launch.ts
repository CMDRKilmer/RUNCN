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
const inFlightOpens = new Map<string, Promise<unknown>>();
let versionSequence = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function loadStoredPlanets(): StoredPlanets {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw) {
      const stored: unknown = JSON.parse(raw);
      if (isRecord(stored) && isRecord(stored.plans)) {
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
      const stored: unknown = JSON.parse(raw);
      if (isRecord(stored) && isRecord(stored.plans)) {
        return stored.plans as Record<string, UserData.BasePlan>;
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

function normalizeSuffixKey(suffix: string) {
  return (planetToken(suffix) || suffix.trim()).toUpperCase();
}

function launchKey(kind: PlanActKind, suffix: string) {
  return `${kind}:${normalizeSuffixKey(suffix)}`;
}

function normalizeStoredLaunchKey(rawKey: string) {
  const colonIndex = rawKey.indexOf(':');
  if (colonIndex <= 0) {
    return undefined;
  }
  const kind = rawKey.slice(0, colonIndex);
  const suffix = rawKey.slice(colonIndex + 1);
  if ((kind !== 'GOUCAI' && kind !== 'BUJI') || !suffix.trim()) {
    return undefined;
  }
  return launchKey(kind, suffix);
}

function loadPersistedEntries() {
  for (const [key, plan] of Object.entries(loadStoredPlanets().plans)) {
    if (isRecord(plan)) {
      const normalizedKey = normalizeStoredLaunchKey(key);
      if (normalizedKey) {
        entries.set(normalizedKey, { plan: plan as unknown as UserData.BasePlan, version: 0 });
      }
    }
  }
}
loadPersistedEntries();

function savedPlanForSuffix(suffix: string) {
  const normalized = normalizeSuffixKey(suffix);
  if (!normalized || normalized === 'NOPLAN') {
    return undefined;
  }
  let latest: UserData.BasePlan | undefined;
  for (const plan of userData.basePlans) {
    if (normalizeSuffixKey(planSuffix(plan)) !== normalized) {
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
  const suffix = parameters[0]?.trim();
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
  if (inFlightOpens.has(key)) {
    return;
  }
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(showBuffer(`XIT ${kind} ${suffix}`));
  } catch {
    return;
  }
  const task = pending
    .catch(() => undefined)
    .finally(() => {
      if (inFlightOpens.get(key) === task) {
        inFlightOpens.delete(key);
      }
    });
  inFlightOpens.set(key, task);
}
