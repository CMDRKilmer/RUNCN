import { ref } from 'vue';
import { starsStore } from '@src/infrastructure/prun-api/data/stars';
import { stationsStore } from '@src/infrastructure/prun-api/data/stations';
import { onApiMessage } from '@src/infrastructure/prun-api/data/api-messages';
import {
  getSystemLineFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { gameClockOffsetMs } from '@src/infrastructure/prun-api/data/system-bodies';
import { predictWithGameModel, type PlanetOrbit } from './orbit-position';

// 离线内置轨道数据 + 开普勒位置预测（零外部网络请求）。
//
// 数据源（全部内置于扩展 dist/json/，启动时一次性加载）：
// - planets-orbit.json：全部 4155 颗行星的轨道根数（半长轴 m、偏心率、倾角、升交点赤经、近拱点、质量）
// - star-masses.json：全部 698 颗恒星质量 kg
// - stations.json：全部空间站轨道根数与所属星系
// - 游戏世界时钟倍率：PlanetaryMotionFactor = 20、SimulationInterval = 86400 s
// - 被动监听游戏原生 DATA_DATA 覆盖内存缓存（用于兼容未来新增天体及行星半径/气压）。

interface StarInfo {
  mass: number; // kg
}

const MOTION_FACTOR = 20;
const SIMULATION_INTERVAL_S = 86400;
export const orbitVersion = ref(0);
const planets = new Map<string, PlanetOrbit>();
const nativePlanetEnvironments = new Map<string, { radiusKm: number; pressure: number }>();
const stars = new Map<string, StarInfo>();
// 天体 → 星系 naturalId 关联（用于中心质量解析）。
const bodySystem = new Map<string, string>();
// 内置空间站 → 星系映射（public/json/stations.json）。
const stationSystem = new Map<string, string>();
// 本会话已通过星系详情 DATA_DATA 打开过的星系（naturalId 大写）。
const systemData = new Set<string>();

function countPlanets() {
  let count = 0;
  for (const key of planets.keys()) {
    if (stationsStore.getByNaturalId(key) === undefined) {
      count++;
    }
  }
  return count;
}

export const orbitStore = {
  get version() {
    return orbitVersion.value;
  },
  // 已持有轨道根数的行星数（不含空间站；内置 4155 行星）。
  get planetCount() {
    void orbitVersion.value;
    return countPlanets();
  },
  // 已持有轨道的全部天体数（行星 + 空间站）。
  get bodyCount() {
    void orbitVersion.value;
    return planets.size;
  },
};

// 内置空间站 → 星系映射查询（FTC 离线解析空间站起终点；未内置返回 undefined）。
export function getStationSystem(naturalId: string): string | undefined {
  return stationSystem.get(naturalId.toUpperCase());
}

// 反向索引：星系 id → 该星系内的空间站 naturalId（内置 stations.json 的 `s` 字段反查）。
export function getStationsInSystem(systemId: string): string[] {
  const needle = systemId.trim().toUpperCase();
  if (needle === '') {
    return [];
  }
  const out: string[] = [];
  for (const [station, system] of stationSystem) {
    if (system === needle) {
      out.push(station);
    }
  }
  return out;
}

// 是否已打开过某星系的星系详情（DATA_DATA["systems", id] 到达）。
export function hasSystemData(systemId: string): boolean {
  return systemData.has(systemId.toUpperCase());
}

// ---- 内置数据加载（全量离线） ----

// 内置 JSON 的压缩键名格式（scripts/build-planet-data.mjs / build-star-masses.mjs 生成）：
//   n=naturalId, a=semiMajorAxis, e=eccentricity, i=inclination,
//   o=rightAscension, p=periapsis, m=mass, s=systemId
interface BundledPlanet {
  n: string;
  a: number;
  e: number;
  i: number;
  o: number;
  p: number;
  m: number;
  s?: string;
}
interface BundledStar {
  n: string;
  m: number;
}
interface BundledStation {
  s: string;
  a: number;
  e: number;
  i: number;
  o: number;
  p: number;
}

// 启动时独立加载内置全量行星轨道、恒星质量与空间站轨道；三类资源互相隔离、不共用等待屏障，
// 任意一项失败或慢速不阻塞其余两项，且在后续 ensureOrbitData() 调用时会自动重试未成功的资源。
let planetsLoaded = false;
let starsLoaded = false;
let stationsLoaded = false;
let planetsInflight: Promise<void> | undefined;
let starsInflight: Promise<void> | undefined;
let stationsInflight: Promise<void> | undefined;

async function loadBundledAsset<T>(url: string, label: string): Promise<T | undefined> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  } catch (error) {
    console.warn(`[rprun] failed to load bundled ${label}`, error);
    return undefined;
  }
}

function ensurePlanetsLoaded(): Promise<void> {
  if (planetsLoaded) {
    return Promise.resolve();
  }
  if (planetsInflight === undefined) {
    planetsInflight = loadBundledAsset<BundledPlanet[]>(config.url.planetsOrbit, 'planets orbit')
      .then(list => {
        if (!Array.isArray(list)) {
          return;
        }
        let changed = false;
        for (const p of list) {
          const key = p.n.toUpperCase();
          if (!planets.has(key)) {
            planets.set(key, {
              semiMajorAxis: p.a,
              eccentricity: p.e,
              inclination: p.i,
              rightAscension: p.o,
              periapsis: p.p,
              mass: p.m,
            });
            changed = true;
          }
        }
        planetsLoaded = true;
        if (changed) {
          orbitVersion.value++;
        }
      })
      .finally(() => {
        planetsInflight = undefined;
      });
  }
  return planetsInflight;
}

function ensureStarsLoaded(): Promise<void> {
  if (starsLoaded) {
    return Promise.resolve();
  }
  if (starsInflight === undefined) {
    starsInflight = loadBundledAsset<BundledStar[]>(config.url.starMasses, 'star masses')
      .then(list => {
        if (!Array.isArray(list)) {
          return;
        }
        let changed = false;
        for (const s of list) {
          const key = s.n.toUpperCase();
          if (!stars.has(key)) {
            stars.set(key, { mass: s.m });
            changed = true;
          }
        }
        starsLoaded = true;
        if (changed) {
          orbitVersion.value++;
        }
      })
      .finally(() => {
        starsInflight = undefined;
      });
  }
  return starsInflight;
}

function ensureStationsLoaded(): Promise<void> {
  if (stationsLoaded) {
    return Promise.resolve();
  }
  if (stationsInflight === undefined) {
    stationsInflight = loadBundledAsset<Record<string, BundledStation>>(
      config.url.stationData,
      'station data',
    )
      .then(map => {
        if (map === undefined || map === null || typeof map !== 'object') {
          return;
        }
        let changed = false;
        for (const [id, st] of Object.entries(map)) {
          const key = id.toUpperCase();
          if (!stationSystem.has(key)) {
            stationSystem.set(key, st.s.toUpperCase());
            changed = true;
          }
          if (!planets.has(key) && st.a !== undefined && st.a > 0) {
            planets.set(key, {
              semiMajorAxis: st.a,
              eccentricity: st.e ?? 0,
              inclination: st.i ?? 0,
              rightAscension: st.o ?? 0,
              periapsis: st.p ?? 0,
              mass: 0,
            });
            changed = true;
          }
        }
        stationsLoaded = true;
        if (changed) {
          orbitVersion.value++;
        }
      })
      .finally(() => {
        stationsInflight = undefined;
      });
  }
  return stationsInflight;
}

void ensurePlanetsLoaded();
void ensureStarsLoaded();
void ensureStationsLoaded();

// 写入一颗天体的轨道根数（供游戏原生 DATA_DATA 被动补充内存缓存）。
function setPlanetOrbit(
  naturalId: string,
  orbit: {
    semiMajorAxis?: number;
    eccentricity?: number;
    inclination?: number;
    rightAscension?: number;
    periapsis?: number;
  },
  mass: number,
  systemId?: string,
) {
  const values = [
    orbit.semiMajorAxis,
    orbit.eccentricity,
    orbit.inclination,
    orbit.rightAscension,
    orbit.periapsis,
  ];
  if (
    orbit.semiMajorAxis === undefined ||
    orbit.semiMajorAxis <= 0 ||
    (orbit.eccentricity !== undefined && (orbit.eccentricity < 0 || orbit.eccentricity >= 1)) ||
    values.some(x => x !== undefined && !Number.isFinite(x))
  ) {
    return;
  }
  const key = naturalId.toUpperCase();
  const previous = planets.get(key);
  const nextMass = Number.isFinite(mass) && mass > 0 ? mass : (previous?.mass ?? 0);
  planets.set(key, {
    semiMajorAxis: orbit.semiMajorAxis,
    eccentricity: orbit.eccentricity ?? 0,
    inclination: orbit.inclination ?? 0,
    rightAscension: orbit.rightAscension ?? 0,
    periapsis: orbit.periapsis ?? 0,
    mass: nextMass,
  });
  if (systemId) {
    bodySystem.set(key, systemId.toUpperCase());
  }
  orbitVersion.value++;
}

// 解析天体的中心恒星（大小写不敏感）。
function resolveParent(naturalId: string): { id: string; isStar: boolean } | undefined {
  const key = naturalId.toUpperCase();
  const bundledSystem = stationSystem.get(key);
  if (bundledSystem !== undefined) {
    return { id: bundledSystem, isStar: true };
  }
  const station = stationsStore.getByNaturalId(key);
  if (station !== undefined) {
    const systemLine = getSystemLineFromAddress(station.address);
    return systemLine ? { id: systemLine.entity.naturalId, isStar: true } : undefined;
  }
  const stripped = naturalId.replace(/[a-zA-Z]$/, '').toUpperCase();
  if (stripped === key) {
    return undefined;
  }
  if (stars.has(stripped) || starsStore.getByNaturalId(stripped) !== undefined) {
    return { id: stripped, isStar: true };
  }
  return undefined;
}

// 确保内置全量轨道数据已加载完毕；不再向任何外部 FIO 服务发起网络请求。
// 仅在请求包含非行星 ID（空间站等）或空列表时等待空间站资源，避免无关空间站加载阻塞行星航线。
const PLANET_NATURAL_ID_RE = /^[A-Z]{2}-\d{3}[A-Z]$/;

export async function ensureOrbitData(naturalIds: string[]) {
  const normalized = naturalIds.map(x => x.trim().toUpperCase()).filter(x => x !== '');
  const needsStations =
    normalized.length === 0 || normalized.some(id => !PLANET_NATURAL_ID_RE.test(id));
  const waits = [ensurePlanetsLoaded(), ensureStarsLoaded()];
  if (needsStations) {
    waits.push(ensureStationsLoaded());
  }
  await Promise.all(waits);
  for (const key of normalized) {
    const parent = resolveParent(key);
    if (parent?.isStar) {
      bodySystem.set(key, parent.id);
    }
  }
}

// 预测天体在指定游戏世界时刻的位置（游戏轨道模型，纯本地离线）。
export function predictPosition(
  naturalId: string,
  timestampMs: number,
): PrunApi.Position | undefined {
  void orbitVersion.value;
  const key = naturalId.toUpperCase();
  const orbit = planets.get(key);
  if (orbit === undefined) {
    return undefined;
  }
  const parent = resolveParent(key);
  if (parent === undefined) {
    return undefined;
  }
  const parentMass = parent.isStar ? stars.get(parent.id)?.mass : planets.get(parent.id)?.mass;
  if (parentMass === undefined || parentMass <= 0) {
    return undefined;
  }
  return predictWithGameModel(orbit, parentMass, timestampMs, MOTION_FACTOR, SIMULATION_INTERVAL_S);
}

// 当前游戏世界时刻（本地时钟 + 偏差，偏差由飞行计划标定）。
export function gameNow() {
  return Date.now() + gameClockOffsetMs.value;
}

export function snapshotOrbitInputs(endpoints: { naturalId: string; systemId: string }[]) {
  return {
    motionFactor: MOTION_FACTOR,
    simulationIntervalS: SIMULATION_INTERVAL_S,
    endpoints: endpoints.map(({ naturalId, systemId }) => ({
      naturalId,
      systemId,
      orbit: planets.get(naturalId.toUpperCase()),
      parentMassKg: stars.get(systemId.toUpperCase())?.mass,
    })),
  };
}

export function getNativePlanetEnvironment(naturalId: string) {
  return nativePlanetEnvironments.get(naturalId.toUpperCase());
}

// ---- 游戏原生 DATA_DATA 被动补充（仅内存，零外部网络请求） ----

interface DataDataSystemPlanet {
  naturalId?: string;
  orbit?: {
    semiMajorAxis?: number;
    eccentricity?: number;
    inclination?: number;
    rightAscension?: number;
    periapsis?: number;
  };
  mass?: number;
  address?: PrunApi.Address;
}

type DataDataSystemBody = Pick<DataDataSystemPlanet, 'naturalId' | 'orbit' | 'address'>;

onApiMessage({
  DATA_DATA(data: { path?: string[]; body?: unknown }) {
    const path = data.path;
    if (!Array.isArray(path) || path.length === 0) {
      return;
    }
    if (path[0] === 'systems' && data.body !== null && typeof data.body === 'object') {
      const body = data.body as {
        naturalId?: string;
        star?: { mass?: number };
        planets?: DataDataSystemPlanet[];
        celestialBodies?: DataDataSystemBody[];
      };
      if (body.naturalId && body.star?.mass !== undefined && body.star.mass > 0) {
        stars.set(body.naturalId.toUpperCase(), { mass: body.star.mass });
        orbitVersion.value++;
      }
      if (body.naturalId) {
        systemData.add(body.naturalId.toUpperCase());
      }
      for (const planet of body.planets ?? []) {
        const orbit = planet.orbit;
        if (!planet.naturalId || orbit?.semiMajorAxis === undefined || orbit.semiMajorAxis <= 0) {
          continue;
        }
        const systemId =
          getSystemLineFromAddress(planet.address)?.entity.naturalId ?? body.naturalId;
        setPlanetOrbit(planet.naturalId, orbit, planet.mass ?? 0, systemId);
      }
      for (const spaceBody of body.celestialBodies ?? []) {
        const orbit = spaceBody.orbit;
        if (
          !spaceBody.naturalId ||
          orbit?.semiMajorAxis === undefined ||
          orbit.semiMajorAxis <= 0
        ) {
          continue;
        }
        const systemId =
          getSystemLineFromAddress(spaceBody.address)?.entity.naturalId ?? body.naturalId;
        setPlanetOrbit(spaceBody.naturalId, orbit, 0, systemId);
      }
    } else if (path[0] === 'planets' && data.body !== null && typeof data.body === 'object') {
      const body = data.body as {
        naturalId?: string;
        data?: {
          orbit?: DataDataSystemPlanet['orbit'];
          mass?: number;
          radius?: number;
          pressure?: number;
        };
      };
      const orbit = body.data?.orbit;
      if (body.naturalId && orbit?.semiMajorAxis !== undefined && orbit.semiMajorAxis > 0) {
        setPlanetOrbit(body.naturalId, orbit, body.data?.mass ?? 0);
      }
      const { radius, pressure } = body.data ?? {};
      if (
        body.naturalId &&
        typeof radius === 'number' &&
        Number.isFinite(radius) &&
        radius > 0 &&
        typeof pressure === 'number' &&
        Number.isFinite(pressure) &&
        pressure >= 0
      ) {
        nativePlanetEnvironments.set(body.naturalId.toUpperCase(), {
          radiusKm: radius / 1000,
          pressure: Math.fround(pressure),
        });
      }
    }
  },
});

// ---- 空间站轨道导出（用于更新内置 stations.json） ----

export interface StationOrbitExport {
  naturalId: string;
  systemId: string;
  orbit?: {
    semiMajorAxis: number;
    eccentricity: number;
    inclination: number;
    rightAscension: number;
    periapsis: number;
  };
}

export function exportStationOrbits(): StationOrbitExport[] {
  const out: StationOrbitExport[] = [];
  const seen = new Set<string>();
  for (const [key, orbit] of planets) {
    if (/^[A-Z]{2}-\d{3}[A-Z]$/.test(key)) {
      continue;
    }
    const systemId = stationSystem.get(key) ?? bodySystem.get(key);
    if (systemId === undefined) {
      continue;
    }
    seen.add(key);
    out.push({
      naturalId: key,
      systemId,
      orbit: {
        semiMajorAxis: orbit.semiMajorAxis,
        eccentricity: orbit.eccentricity,
        inclination: orbit.inclination,
        rightAscension: orbit.rightAscension,
        periapsis: orbit.periapsis,
      },
    });
  }
  for (const [key, systemId] of stationSystem) {
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ naturalId: key, systemId });
    }
  }
  for (const station of stationsStore.all.value ?? []) {
    const naturalId = getEntityNaturalIdFromAddress(station.address);
    if (naturalId === undefined || seen.has(naturalId.toUpperCase())) {
      continue;
    }
    const systemId = getSystemLineFromAddress(station.address)?.entity.naturalId;
    if (systemId === undefined) {
      continue;
    }
    seen.add(naturalId.toUpperCase());
    out.push({ naturalId, systemId });
  }
  out.sort((a, b) => a.naturalId.localeCompare(b.naturalId));
  return out;
}
