import { resolvePlanetCogcState } from '@src/core/cogc-programs';
import { calculateSiteProfitability } from '@src/core/profitability';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { cogcsStore, requestPlanetCogc } from '@src/infrastructure/prun-api/data/cogcs';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import {
  corporationProjectsStore,
  requestCorporationData,
} from '@src/infrastructure/prun-api/data/corporation';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { loadFioBuildings } from '@src/features/XIT/PLAN/fio-buildings';
import { ensureSitesLoaded } from '@src/features/XIT/PLAN/open-plan';
import { loadPlanetEnvironment, type PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import { calcFertilityFactor } from '@src/features/XIT/PLAN/plan-production';
import { loadWorkforceNeeds } from '@src/features/XIT/PLAN/workforce-needs';
import {
  isFresh,
  readCache,
  readDetails,
  readPopr,
  refreshDetails,
  refreshIndex,
  refreshPopr,
  type PlanetDetail,
  type SearchPlanet,
  type Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import type {
  ChainExistingSite,
  ChainPlanetCandidate,
  ChainPlanResult,
  PlanetRecommendationOptions,
} from '../domain/types';
import {
  buildIndexedPlanetPool,
  createNormalizedPlanetLookup,
  estimateResourceFactor,
  getPlanetActiveCogcIndustries,
  isFertilePlanet,
  lookupLiveCogc,
  lookupPlanetDetail,
  lookupPlanetEnv,
  type IndexedPlanetPool,
} from '../solver/planet-pool';
import { normalizeExistingSite } from '../solver/retrofit';

const FACTOR_EPS = 1e-4;
const MAX_CORP_AUTO_RETRIES = 2;
const CORP_RETRY_DELAYS_MS = [5_000, 15_000] as const;

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a.filter(Boolean))].sort();
  const sb = [...new Set(b.filter(Boolean))].sort();
  if (sa.length !== sb.length) {
    return false;
  }
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Pure diffing guard for async Pass-2 refinement.
 * Returns `true` ONLY when newly arrived planet details, environments, or live CoGC
 * materially change resource factors, fertility, or active CoGC for at least one
 * active planet in the current plan.
 */
export function hasMaterialPlanetChanges(
  prevPlan: Pick<ChainPlanResult, 'bases'> | undefined,
  prevRec:
    | {
        selectedByBase: ReadonlyMap<string, ChainPlanetCandidate | undefined>;
      }
    | undefined,
  nextDetails: Readonly<Record<string, PlanetDetail>>,
  nextEnvs: Readonly<Record<string, PlanetEnvironment>>,
  nextLiveCogc: Readonly<Record<string, readonly string[]>>,
): boolean {
  if (!prevPlan || !prevRec || prevPlan.bases.length === 0) {
    return false;
  }
  const nextLookup = createNormalizedPlanetLookup({
    details: nextDetails,
    planetEnvs: nextEnvs,
    liveCogcByPlanet: nextLiveCogc,
  });
  for (const base of prevPlan.bases) {
    const picked = prevRec.selectedByBase.get(base.key);
    if (!picked) {
      continue;
    }
    const planet = picked.planet;
    const pid = planet.id;
    const nextDetail = lookupPlanetDetail(nextLookup, pid);
    const nextEnv = lookupPlanetEnv(nextLookup, pid);
    const nextLive = lookupLiveCogc(nextLookup, pid);

    if (base.extractsResources.length > 0) {
      for (const res of base.extractsResources) {
        const reqType = base.extractResourceTypes?.[res];
        const prevFactor = picked.resourceFactors[res] ?? base.plannedResourceFactors[res];
        const nextFactor = estimateResourceFactor(planet, res, nextDetail, nextEnv, reqType);
        if ((prevFactor === undefined) !== (nextFactor === undefined)) {
          return true;
        }
        if (
          prevFactor !== undefined &&
          nextFactor !== undefined &&
          Math.abs(prevFactor - nextFactor) > FACTOR_EPS
        ) {
          return true;
        }
      }
    }

    if (base.hasFarming) {
      const nextFertRaw = nextEnv?.fertility ?? planet.fertility;
      const nextFertile = isFertilePlanet(planet, nextEnv);
      const nextFertPct = nextFertile
        ? Math.round(calcFertilityFactor('FRM', nextFertRaw) * 100)
        : undefined;
      if (picked.fertilityPercent !== nextFertPct) {
        return true;
      }
      if (
        nextEnv?.fertility !== undefined &&
        base.plannedFertility !== undefined &&
        Math.abs(nextEnv.fertility - base.plannedFertility) > FACTOR_EPS
      ) {
        return true;
      }
    }

    const prevCogc = picked.activeCogc ?? [];
    const nextCogc = getPlanetActiveCogcIndustries(planet, nextEnv, nextLive);
    if (!sameStringSet(prevCogc, nextCogc)) {
      return true;
    }
  }
  return false;
}

export interface PoprTargetParams {
  plan?: Pick<ChainPlanResult, 'bases'>;
  rec?: {
    candidatesByBase: ReadonlyMap<string, readonly ChainPlanetCandidate[]>;
  };
  pool?: IndexedPlanetPool;
  planetOptions: PlanetRecommendationOptions;
  requireUnemployedWorkforce: boolean;
}

export function usePlanetData() {
  let dead = false;
  const hydrated = ref(false);
  const planets = shallowRef<SearchPlanet[]>([]);
  const details = shallowRef<Record<string, PlanetDetail>>({});
  const popr = shallowRef<Record<string, Workforce>>({});
  const envs = shallowRef<Record<string, PlanetEnvironment>>({});

  const envOf = (id?: string) => (id ? envs.value[id.toUpperCase()] : undefined);

  const liveCogcByPlanet = computed<Record<string, readonly string[]>>(() => {
    const all = cogcsStore.all.value;
    if (!all || all.length === 0) {
      return {};
    }
    const now = Date.now();
    const out: Record<string, readonly string[]> = {};
    for (const item of all) {
      const pid = item.planet?.naturalId?.toUpperCase();
      if (!pid) {
        continue;
      }
      const state = resolvePlanetCogcState(item, now);
      out[pid] = state.kind === 'active' ? [state.programType] : [];
    }
    return out;
  });

  const liveCogcOf = (id?: string) => (id ? liveCogcByPlanet.value[id.toUpperCase()] : undefined);

  const planetByIdUpper = computed(() => new Map(planets.value.map(p => [p.id.toUpperCase(), p])));
  const planetByNameUpper = computed(
    () => new Map(planets.value.map(p => [p.name.toUpperCase(), p])),
  );

  const ver = reactive({ idx: 0, popr: 0 });
  const busy = reactive({ idx: false, detCnt: 0, popr: false });
  const idxErr = ref<string | undefined>();
  const sitesBusy = ref(false);
  const sitesErr = ref<string | undefined>();

  const reqDet = new Set<string>();
  const reqEnv = new Set<string>();
  const checkedPopr = new Set<string>();
  const siteEnvInflight = new Map<string, Promise<void>>();

  const ownedPlanetIds = computed(() => {
    const sites = sitesStore.all.value;
    if (!sites) {
      return [];
    }
    return [
      ...new Set(
        sites
          .map(s => getEntityNaturalIdFromAddress(s.address)?.toUpperCase())
          .filter((id): id is string => Boolean(id)),
      ),
    ].sort();
  });

  const existingSites = computed<ChainExistingSite[]>(() => {
    const sites = sitesStore.all.value;
    if (!sites) {
      return [];
    }
    const out: ChainExistingSite[] = [];
    for (const site of sites) {
      const planetId = getEntityNaturalIdFromAddress(site.address)?.toUpperCase();
      if (!planetId) {
        continue;
      }
      const prof = calculateSiteProfitability(site);
      const currentDailyProfit =
        prof !== undefined && Number.isFinite(prof.profit) ? prof.profit : 0;
      const normalized = normalizeExistingSite(
        site,
        planetByIdUpper.value.get(planetId),
        envOf(planetId),
        liveCogcOf(planetId),
        currentDailyProfit,
      );
      if (normalized) {
        out.push(normalized);
      }
    }
    return out.sort((a, b) => a.planetId.localeCompare(b.planetId));
  });

  async function ensureIdx(force = false) {
    const c = readCache();
    if (!force && c && isFresh(c)) {
      planets.value = c.planets;
      ver.idx++;
      return;
    }
    if (busy.idx) {
      return;
    }
    busy.idx = true;
    idxErr.value = undefined;
    try {
      const fresh = await refreshIndex();
      if (!dead) {
        planets.value = fresh.planets;
        ver.idx++;
        if (force) {
          reqDet.clear();
          reqEnv.clear();
          checkedPopr.clear();
        }
      }
    } catch (err) {
      if (!dead) {
        idxErr.value = err instanceof Error ? err.message : '星球索引加载失败';
      }
    } finally {
      if (!dead) {
        busy.idx = false;
      }
    }
  }

  async function ensureSiteEnvs(
    ids: readonly string[],
    onLoaded?: (loadedIds: string[]) => void,
    options?: { requestLiveCogc?: boolean },
  ): Promise<string[]> {
    const uniq = [...new Set(ids.map(id => id.toUpperCase()).filter(Boolean))];
    if (options?.requestLiveCogc) {
      for (const id of uniq) {
        requestPlanetCogc(id);
      }
    }
    if (!materialsStore.fetched.value) {
      return [];
    }
    const need = uniq.filter(id => envOf(id) === undefined);
    const fetched: Record<string, PlanetEnvironment> = {};
    await Promise.all(
      need.map(async id => {
        let loading = siteEnvInflight.get(id);
        if (!loading) {
          loading = (async () => {
            const env = await loadPlanetEnvironment(id).catch(() => undefined);
            if (!dead && env) {
              fetched[id] = env;
            }
          })().finally(() => siteEnvInflight.delete(id));
          siteEnvInflight.set(id, loading);
        }
        await loading;
      }),
    );
    const loadedIds = Object.keys(fetched);
    if (!dead && loadedIds.length > 0) {
      envs.value = { ...envs.value, ...fetched };
      onLoaded?.(loadedIds);
    }
    return loadedIds;
  }

  async function loadExistingSites(
    selectedIds: readonly string[] = [],
    onEnvLoaded?: (loadedIds: string[]) => void,
  ) {
    if (sitesBusy.value) {
      return;
    }
    sitesBusy.value = true;
    sitesErr.value = undefined;
    try {
      await ensureSitesLoaded();
      if (dead) {
        return;
      }
      if (!sitesStore.fetched.value) {
        sitesErr.value = '未能读取现有基地数据，请重试';
        return;
      }
      const ids = (sitesStore.all.value ?? [])
        .map(site => getEntityNaturalIdFromAddress(site.address)?.toUpperCase())
        .filter((id): id is string => Boolean(id));
      for (const id of new Set(ids)) {
        requestPlanetCogc(id);
      }
      if (selectedIds.length > 0) {
        await ensureSiteEnvs(selectedIds, onEnvLoaded, { requestLiveCogc: true });
      }
    } catch (err) {
      if (!dead) {
        sitesErr.value = err instanceof Error ? err.message : '现有基地读取失败';
      }
    } finally {
      if (!dead) {
        sitesBusy.value = false;
      }
    }
  }

  function fetchPlanetDetails(ids: readonly string[], onLoaded?: (loadedIds: string[]) => void) {
    const pending = [
      ...new Set(ids.filter(id => id && details.value[id] === undefined && !reqDet.has(id))),
    ];
    if (pending.length === 0) {
      return;
    }
    for (const id of pending) {
      reqDet.add(id);
    }
    busy.detCnt++;
    void refreshDetails(pending)
      .then(cache => {
        if (dead) {
          return;
        }
        details.value = { ...details.value, ...cache.byPlanet };
        const loaded: string[] = [];
        for (const id of pending) {
          if (cache.byPlanet[id] === undefined) {
            reqDet.delete(id);
          } else {
            loaded.push(id);
          }
        }
        if (loaded.length > 0) {
          onLoaded?.(loaded);
        }
      })
      .catch(() => {
        for (const id of pending) {
          reqDet.delete(id);
        }
      })
      .finally(() => {
        if (!dead) {
          busy.detCnt = Math.max(0, busy.detCnt - 1);
        }
      });
  }

  function fetchCandidateEnvs(ids: readonly string[], onLoaded?: (loadedIds: string[]) => void) {
    const uniq = [...new Set(ids.map(id => id.toUpperCase()).filter(Boolean))];
    const pending = uniq.filter(id => envOf(id) === undefined && !reqEnv.has(id));
    if (pending.length === 0) {
      return;
    }
    for (const id of pending) {
      reqEnv.add(id);
    }
    void Promise.all(
      pending.map(
        async id => [id, await loadPlanetEnvironment(id).catch(() => undefined)] as const,
      ),
    ).then(rows => {
      if (dead || !materialsStore.fetched.value) {
        if (!dead) {
          for (const id of pending) {
            reqEnv.delete(id);
          }
        }
        return;
      }
      const add: Record<string, PlanetEnvironment> = {};
      for (const [id, env] of rows) {
        if (env) {
          add[id] = env;
        } else {
          reqEnv.delete(id);
        }
      }
      const loadedIds = Object.keys(add);
      if (loadedIds.length > 0) {
        envs.value = { ...envs.value, ...add };
        onLoaded?.(loadedIds);
      }
    });
  }

  function poprTargetIds(params: PoprTargetParams): string[] {
    const ids = new Set<string>();
    const r = params.rec;
    if (r) {
      for (const list of r.candidatesByBase.values()) {
        for (const c of list) {
          ids.add(c.planet.id);
        }
      }
    }
    const pool =
      params.pool ??
      (planets.value.length > 0
        ? buildIndexedPlanetPool(planets.value, params.planetOptions)
        : undefined);
    if (pool) {
      for (const b of params.plan?.bases ?? []) {
        if (b.hasFarming) {
          for (const p of pool.fertile) {
            ids.add(p.id);
          }
        }
        for (const res of b.extractsResources) {
          const rt = b.extractResourceTypes?.[res];
          const list = rt ? pool.byTypedResource.get(`${res}:${rt}`) : pool.byResource.get(res);
          if (list) {
            for (const p of list) {
              ids.add(p.id);
            }
          }
        }
      }
      if (ids.size === 0 || params.requireUnemployedWorkforce) {
        for (const p of pool.allBuildable) {
          ids.add(p.id);
        }
      }
    }
    return [...ids].filter(id => popr.value[id] === undefined && !checkedPopr.has(id));
  }

  async function loadPopr(
    params: PoprTargetParams,
  ): Promise<{ ok?: string; err?: string; updated: boolean }> {
    if (busy.popr) {
      return { updated: false };
    }
    const ids = poprTargetIds(params);
    if (ids.length === 0) {
      return { ok: '当前候选星球的失业人口数据均已拉取', updated: false };
    }
    busy.popr = true;
    try {
      const cache = await refreshPopr(ids);
      if (!dead) {
        for (const id of ids) {
          checkedPopr.add(id);
        }
        popr.value = { ...popr.value, ...cache.byPlanet };
        ver.popr++;
        return { ok: '失业人口数据已更新，请点击「规划」重新计算', updated: true };
      }
      return { updated: false };
    } catch (err) {
      return {
        err: err instanceof Error ? err.message : '失业人口数据拉取失败',
        updated: false,
      };
    } finally {
      if (!dead) {
        busy.popr = false;
      }
    }
  }

  let hydrateT: ReturnType<typeof setTimeout> | undefined;
  let corpRetryT: ReturnType<typeof setTimeout> | undefined;
  let corpAutoRetryCount = 0;

  function clearCorpRetryTimer() {
    if (corpRetryT !== undefined) {
      clearTimeout(corpRetryT);
      corpRetryT = undefined;
    }
  }

  function retryCorpHq() {
    clearCorpRetryTimer();
    corpAutoRetryCount = 0;
    requestCorporationData(true);
  }

  onMounted(() => {
    hydrateT = setTimeout(() => {
      hydrateT = undefined;
      if (dead) {
        return;
      }
      void loadFioBuildings();
      void loadWorkforceNeeds();
      requestCorporationData();
      const ci = readCache();
      if (ci) {
        planets.value = ci.planets;
        ver.idx++;
      }
      const cd = readDetails();
      if (cd) {
        details.value = cd.byPlanet;
      }
      const cp = readPopr();
      if (cp) {
        popr.value = cp.byPlanet;
        ver.popr++;
      }
      hydrated.value = true;
      void ensureIdx(false);
    }, 0);
  });

  watch(
    () => [companyStore.value?.id, corporationProjectsStore.fetched.value] as const,
    ([companyId, fetched], [prevCompanyId]) => {
      if (companyId !== prevCompanyId) {
        clearCorpRetryTimer();
        corpAutoRetryCount = 0;
      }
      if (fetched) {
        clearCorpRetryTimer();
        corpAutoRetryCount = 0;
        return;
      }
      if (!dead && companyId) {
        requestCorporationData();
      }
    },
  );

  watch(
    () => corporationProjectsStore.loading.value,
    (isLoading, wasLoading) => {
      if (
        !dead &&
        wasLoading === true &&
        !isLoading &&
        !corporationProjectsStore.fetched.value &&
        companyStore.value?.id &&
        corpAutoRetryCount < MAX_CORP_AUTO_RETRIES
      ) {
        const delay = CORP_RETRY_DELAYS_MS[corpAutoRetryCount] ?? 15_000;
        corpAutoRetryCount++;
        clearCorpRetryTimer();
        corpRetryT = setTimeout(() => {
          corpRetryT = undefined;
          if (!dead && !corporationProjectsStore.fetched.value && companyStore.value?.id) {
            requestCorporationData();
          }
        }, delay);
      }
    },
  );

  onBeforeUnmount(() => {
    dead = true;
    clearCorpRetryTimer();
    if (hydrateT !== undefined) {
      clearTimeout(hydrateT);
      hydrateT = undefined;
    }
  });

  return {
    hydrated,
    planets,
    details,
    popr,
    envs,
    liveCogcByPlanet,
    envOf,
    liveCogcOf,
    planetByIdUpper,
    planetByNameUpper,
    ver,
    busy,
    idxErr,
    sitesBusy,
    sitesErr,
    ownedPlanetIds,
    existingSites,
    ensureIdx,
    ensureSiteEnvs,
    loadExistingSites,
    fetchPlanetDetails,
    fetchCandidateEnvs,
    poprTargetIds,
    loadPopr,
    retryCorpHq,
  };
}
