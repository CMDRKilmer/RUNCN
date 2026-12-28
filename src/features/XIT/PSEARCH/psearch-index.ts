import { COGC_PROGRAM_LABELS } from '@src/core/cogc-programs';

export { COGC_PROGRAM_LABELS };

// 行星搜索的数据层。
//
// 数据来源：PRUNplanner 的搜索索引 `api.prunplanner.org/data/planets/search-index/`。
// 为什么不用游戏内的数据：游戏只缓存玩家去过的星球，全量必须外部取；而 FIO 的
// `/planet/allplanets/full` 是 34 MB（含建造需求、投票等我们不需要的字段），这个
// 索引只有 3.7 MB 且已经把「设施 / COGC 项目 / 可用地块 / 资源日产」聚合好了。
// 该接口是公开 GET、无鉴权，游戏页内可直接跨域取（已验证 200）。
//
// 4576 颗星球的原始 JSON 不适合每天重拉：这里落一份精简记录到 localStorage，
// 12 小时 TTL，到期或点「更新数据」才重新拉。

/** 每颗星球的一种资源。daily 是按当前已建采掘场折算的日产，maxDaily 是满配上限。 */
export interface PlanetResource {
  ticker: string;
  type: string;
  daily: number;
  maxDaily: number;
}

export interface SearchPlanet {
  id: string;
  name: string;
  /** true = 岩质（可建基地）；false = 气态 */
  surface: boolean;
  gravity: PlanetTrait;
  pressure: PlanetTrait;
  temperature: PlanetTrait;
  /** 0~1 的小数，界面按百分比展示 */
  fertility: number;
  /** COGC 当前项目状态：ACTIVE / PLANNED / ON_STRIKE；没有 COGC 时为 null */
  cogcStatus: string | null;
  /** COGC 正在/即将执行的项目类型（ADVERTISING_* / WORKFORCE_*） */
  cogcPrograms: string[];
  /** COGC 项目的完整时间窗（含历史与未来轮换），用于判断当前真正生效的项目。 */
  cogcProgramWindows?: CogcProgramWindow[];
  hasLocalMarket: boolean;
  hasCogc: boolean;
  hasWarehouse: boolean;
  hasAdm: boolean;
  hasShipyard: boolean;
  plotsTotal: number;
  plotsUsed: number;
  ghostSites: number;
  resources: PlanetResource[];
}

export interface CogcProgramWindow {
  programType: string;
  startEpochMs: number;
  endEpochMs: number;
}

export type PlanetTrait = 'LOW' | 'NORMAL' | 'HIGH';

interface RawResource {
  material_ticker: string;
  resource_type: string;
  daily_extraction: number;
  max_daily_extraction: number;
}

interface RawPlanet {
  planet_natural_id: string;
  planet_name: string;
  surface: boolean;
  gravity_type: PlanetTrait;
  pressure_type: PlanetTrait;
  temperature_type: PlanetTrait;
  fertility: number;
  cogc_program_status: string | null;
  cogc_programs:
    | {
        program_type?: string | null;
        start_epochms?: number | null;
        end_epochms?: number | null;
      }[]
    | null;
  has_localmarket: boolean;
  has_chamberofcommerce: boolean;
  has_warehouse: boolean;
  has_administrationcenter: boolean;
  has_shipyard: boolean;
  plots_total: number;
  plots_used: number;
  ghost_sites: number;
  resources: RawResource[] | null;
}

const ENDPOINT = 'https://api.prunplanner.org/data/planets/search-index/';
// v4：保留 COGC 项目时间窗，避免把未来/过期项目当作当前生效项目。
const STORAGE_KEY = 'rp-psearch-index-v4';
const TTL_MS = 12 * 60 * 60 * 1000;

interface CachedIndex {
  savedAt: number;
  planets: SearchPlanet[];
}

let memory: CachedIndex | undefined;

function toSearchPlanet(raw: RawPlanet): SearchPlanet {
  const cogcProgramWindows: CogcProgramWindow[] = [];
  for (const p of raw.cogc_programs ?? []) {
    if (
      typeof p.program_type === 'string' &&
      p.program_type !== '' &&
      typeof p.start_epochms === 'number' &&
      Number.isFinite(p.start_epochms) &&
      typeof p.end_epochms === 'number' &&
      Number.isFinite(p.end_epochms)
    ) {
      cogcProgramWindows.push({
        programType: p.program_type,
        startEpochMs: p.start_epochms,
        endEpochMs: p.end_epochms,
      });
    }
  }
  return {
    id: raw.planet_natural_id,
    name: raw.planet_name || raw.planet_natural_id,
    surface: raw.surface,
    gravity: raw.gravity_type,
    pressure: raw.pressure_type,
    temperature: raw.temperature_type,
    fertility: raw.fertility ?? -1,
    cogcStatus: raw.cogc_program_status ?? null,
    // 同一项目会同时有 ACTIVE 与 PLANNED 两条记录，去重后界面才不会出现「农业 · 农业」。
    cogcPrograms: [
      ...new Set(
        (raw.cogc_programs ?? [])
          .map(p => p.program_type)
          .filter((p): p is string => typeof p === 'string' && p !== ''),
      ),
    ],
    cogcProgramWindows,
    hasLocalMarket: raw.has_localmarket,
    hasCogc: raw.has_chamberofcommerce,
    hasWarehouse: raw.has_warehouse,
    hasAdm: raw.has_administrationcenter,
    hasShipyard: raw.has_shipyard,
    plotsTotal: raw.plots_total ?? 0,
    plotsUsed: raw.plots_used ?? 0,
    ghostSites: raw.ghost_sites ?? 0,
    resources: (raw.resources ?? []).map(r => ({
      ticker: r.material_ticker,
      type: r.resource_type,
      daily: r.daily_extraction,
      maxDaily: r.max_daily_extraction,
    })),
  };
}

export function readCache(): CachedIndex | undefined {
  if (memory !== undefined) {
    return memory;
  }
  try {
    const text = window.localStorage.getItem(STORAGE_KEY);
    if (text === null) {
      return undefined;
    }
    const parsed = JSON.parse(text) as CachedIndex;
    // 结构变了（版本号不在 key 里时靠字段判定）就当没缓存，避免用到半截数据。
    if (!Array.isArray(parsed.planets) || typeof parsed.savedAt !== 'number') {
      return undefined;
    }
    // 兜底去重：缓存可能来自更早的版本，列表里出现「农业 · 农业」很难看。
    for (const planet of parsed.planets) {
      if (planet.cogcPrograms.length > 1) {
        planet.cogcPrograms = [...new Set(planet.cogcPrograms)];
      }
    }
    memory = parsed;
    return parsed;
  } catch {
    return undefined;
  }
}

export function isFresh(cache: CachedIndex): boolean {
  return Date.now() - cache.savedAt < TTL_MS;
}

/** 拉取并覆盖缓存。失败时抛出，由调用方展示错误。 */
export async function refreshIndex(): Promise<CachedIndex> {
  const res = await fetch(ENDPOINT, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const raw = (await res.json()) as RawPlanet[];
  const planets = raw.map(toSearchPlanet);
  const cache: CachedIndex = { savedAt: Date.now(), planets };
  memory = cache;
  try {
    // 清理旧版本索引键，避免约 2.5MB 旧缓存长期占用 localStorage 导致新版本写入超出 5MB 配额。
    for (const oldKey of ['rp-psearch-index-v1', 'rp-psearch-index-v2', 'rp-psearch-index-v3']) {
      window.localStorage.removeItem(oldKey);
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // 超出配额就只留内存：下次打开重新拉，不影响本次使用。
  }
  return cache;
}

// 只保留产业项目：五个 WORKFORCE_* 是人口项目，选址时按「这里要招什么人」筛选没有意义，
// 而且和下面的「失业人口」筛选是两回事，混在一起只会把下拉撑长。
export const COGC_PROGRAM_CODES = Object.keys(COGC_PROGRAM_LABELS).filter(code =>
  code.startsWith('ADVERTISING_'),
);

export function programLabel(code: string): string {
  return COGC_PROGRAM_LABELS[code] ?? code;
}

/** 空闲地块（总 - 已用），搜索结果里最常看的一列。 */
export function freePlots(planet: SearchPlanet): number {
  return Math.max(0, planet.plotsTotal - planet.plotsUsed);
}

/**
 * 星球详情：资源丰度 + 行星项目（LM / COGC / WAR / ADM / SHY）。
 * 搜索索引里的设施标记会缺项（实测 LS-014b 索引没有 WAR/ADM），丰度也完全没有，
 * 所以统一从 `POST /data/planets/multiple/` 取；一次最多 200 颗，按当前结果页懒加载。
 */
export interface PlanetFacilities {
  hasLocalMarket: boolean;
  hasCogc: boolean;
  hasWarehouse: boolean;
  hasAdm: boolean;
  hasShipyard: boolean;
}

export interface PlanetDetail {
  /** ticker → factor（0~1） */
  factors: Record<string, number>;
  facilities: PlanetFacilities;
  /** 该条目的抓取时间：TTL 按条目算，补取新星球不会给旧条目续期。 */
  savedAt: number;
}

export interface DetailCache {
  savedAt: number;
  byPlanet: Record<string, PlanetDetail>;
}

const DETAIL_KEY = 'rp-psearch-detail-v1';
const DETAIL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DETAIL_BATCH = 200;

interface RawPlanetDetail {
  planet_natural_id: string;
  has_localmarket: boolean;
  has_chamberofcommerce: boolean;
  has_warehouse: boolean;
  has_administrationcenter: boolean;
  has_shipyard: boolean;
  resources: { material_ticker: string; factor: number }[] | null;
}

function readDetailStorage(): DetailCache | undefined {
  try {
    const text = window.localStorage.getItem(DETAIL_KEY);
    if (text === null) {
      return undefined;
    }
    const parsed = JSON.parse(text) as DetailCache;
    if (typeof parsed.savedAt !== 'number' || typeof parsed.byPlanet !== 'object') {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

/** 缓存里的星球详情；过期或损坏时返回 undefined。 */
export function readDetails(): DetailCache | undefined {
  const cache = readDetailStorage();
  if (cache === undefined || Date.now() - cache.savedAt >= DETAIL_TTL_MS) {
    return undefined;
  }
  return cache;
}

/** 批量拉取详情：丰度 + 设施标记一并落库。 */
export async function refreshDetails(
  planetIds: readonly string[],
  onProgress?: (done: number, total: number) => void,
): Promise<DetailCache> {
  const now = Date.now();
  const byPlanet: Record<string, PlanetDetail> = {};
  for (const [id, detail] of Object.entries(readDetailStorage()?.byPlanet ?? {})) {
    // 逐条判过期：补取几颗新星球不能把整份缓存的 30 天重新计时。
    if (now - (detail.savedAt ?? 0) < DETAIL_TTL_MS) {
      byPlanet[id] = detail;
    }
  }
  let done = 0;
  for (let i = 0; i < planetIds.length; i += DETAIL_BATCH) {
    const chunk = planetIds.slice(i, i + DETAIL_BATCH);
    const res = await fetch('https://api.prunplanner.org/data/planets/multiple/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chunk),
    });
    if (!res.ok) {
      // 失败要冒泡：调用方据此撤销「已请求」标记并提示，不能把失败当成功写缓存。
      throw new Error(`星球详情接口返回 HTTP ${res.status}`);
    }
    {
      const rows = (await res.json()) as RawPlanetDetail[];
      for (const row of rows) {
        const factors: Record<string, number> = {};
        for (const resource of row.resources ?? []) {
          if (typeof resource.factor === 'number' && resource.factor >= 0) {
            factors[resource.material_ticker] = resource.factor;
          }
        }
        byPlanet[row.planet_natural_id] = {
          factors,
          savedAt: now,
          facilities: {
            hasLocalMarket: row.has_localmarket === true,
            hasCogc: row.has_chamberofcommerce === true,
            hasWarehouse: row.has_warehouse === true,
            hasAdm: row.has_administrationcenter === true,
            hasShipyard: row.has_shipyard === true,
          },
        };
      }
    }
    done += chunk.length;
    onProgress?.(done, planetIds.length);
  }
  const cache: DetailCache = { savedAt: Date.now(), byPlanet };
  try {
    window.localStorage.setItem(DETAIL_KEY, JSON.stringify(cache));
  } catch {
    // 超配额就只留内存态。
  }
  return cache;
}

/**
 * 某颗星球的**失业人数**（不是比例）：选址时「这里还有 1,537 个先驱者没活干」
 * 比「23.6%」有用——总人口不在表里，看到比例也没法换算。
 */
export interface Workforce {
  /** 该条目的抓取时间：TTL 按条目算。 */
  savedAt?: number;
  pioneer: number;
  settler: number;
  technician: number;
  engineer: number;
  scientist: number;
}

interface RawPopr {
  planet_natural_id: string;
  next_population_pioneer: number;
  next_population_settler: number;
  next_population_technician: number;
  next_population_engineer: number;
  next_population_scientist: number;
  unemployment_rate_pioneer: number;
  unemployment_rate_settler: number;
  unemployment_rate_technician: number;
  unemployment_rate_engineer: number;
  unemployment_rate_scientist: number;
}

const POPR_KEY = 'rp-psearch-popr-v2';
const POPR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// 接口对单次批量有条数上限（实测 >200 报 "no more than 200 elements"）。
const POPR_BATCH = 200;

export interface PoprCache {
  savedAt: number;
  byPlanet: Record<string, Workforce>;
}

function readPoprStorage(): PoprCache | undefined {
  try {
    const text = window.localStorage.getItem(POPR_KEY);
    if (text === null) {
      return undefined;
    }
    const parsed = JSON.parse(text) as PoprCache;
    if (typeof parsed.savedAt !== 'number' || typeof parsed.byPlanet !== 'object') {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

/** 缓存里的失业数据；过期或损坏时返回 undefined。 */
export function readPopr(): PoprCache | undefined {
  const cache = readPoprStorage();
  if (cache === undefined || Date.now() - cache.savedAt >= POPR_TTL_MS) {
    return undefined;
  }
  return cache;
}

/**
 * 批量拉取失业数据。人口报告没有全量接口，但 `POST /data/planets/popr/` 收一个
 * 星球编码数组，单次上限 200 条——比逐颗请求（4576 次）实际太多。
 * 只有带人口报告的星球会出现在返回里，其余视为「暂无数据」。
 */
export async function refreshPopr(
  planetIds: readonly string[],
  onProgress?: (done: number, total: number) => void,
): Promise<PoprCache> {
  const now = Date.now();
  const byPlanet: Record<string, Workforce> = {};
  for (const [id, wf] of Object.entries(readPoprStorage()?.byPlanet ?? {})) {
    if (now - (wf.savedAt ?? 0) < POPR_TTL_MS) {
      byPlanet[id] = wf;
    }
  }
  const rate = (v: number) => (typeof v === 'number' && v > 0 ? Math.min(v, 1) : 0);
  // 失业人数 = 人口 × 失业率；接口只给比例，这里换算成绝对人数。
  const free = (population: number, ratio: number) =>
    Math.max(0, Math.round((population ?? 0) * rate(ratio)));
  let done = 0;
  for (let i = 0; i < planetIds.length; i += POPR_BATCH) {
    const chunk = planetIds.slice(i, i + POPR_BATCH);
    const res = await fetch('https://api.prunplanner.org/data/planets/popr/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chunk),
    });
    if (!res.ok) {
      throw new Error(`人口报告接口返回 HTTP ${res.status}`);
    }
    {
      const rows = (await res.json()) as RawPopr[];
      for (const row of rows) {
        byPlanet[row.planet_natural_id] = {
          savedAt: now,
          pioneer: free(row.next_population_pioneer, row.unemployment_rate_pioneer),
          settler: free(row.next_population_settler, row.unemployment_rate_settler),
          technician: free(row.next_population_technician, row.unemployment_rate_technician),
          engineer: free(row.next_population_engineer, row.unemployment_rate_engineer),
          scientist: free(row.next_population_scientist, row.unemployment_rate_scientist),
        };
      }
    }
    done += chunk.length;
    onProgress?.(done, planetIds.length);
  }
  const cache: PoprCache = { savedAt: Date.now(), byPlanet };
  try {
    window.localStorage.setItem(POPR_KEY, JSON.stringify(cache));
  } catch {
    // 超配额就只留内存态。
  }
  return cache;
}
