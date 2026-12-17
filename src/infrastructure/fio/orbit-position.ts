export interface PlanetOrbit {
  semiMajorAxis: number; // m
  eccentricity: number;
  inclination: number; // rad
  rightAscension: number; // rad
  periapsis: number; // rad
  mass: number; // kg（天体自身质量，作为卫星轨道中心时使用）
}

// 游戏轨道模型（从游戏 bundle 逆向 + 日志观测验证）：
// - M0 = 0：所有天体在世界时间 0 时平近点角为 0。
// - worldTime = GAME_REF + (t_s - GAME_REF) * GAME_MOTION_FACTOR。
// - M = n * worldTime，n = √(G*M_center / a³)，G = 6.67384e-11。
// - 输出：轨道面 → R3(-Ω)·R1(-i)·R3(-ω) → /1e3（米→千米）+ x/y 交换，
//   与服务器 transferEllipse 坐标同一坐标系（日志观测验证误差 <1%）。
const GAME_G = 6.67384e-11;
const GAME_REF = 1451690603; // 游戏世界时间参考历元（Unix 秒）

export function gameCircularOrbitSpeedKmS(
  orbit: PlanetOrbit,
  totalMassKg: number,
  motionFactor: number,
  simulationIntervalS: number,
) {
  return (
    (Math.sqrt((GAME_G * totalMassKg) / orbit.semiMajorAxis) *
      motionFactor *
      (simulationIntervalS / 86400)) /
    1000
  );
}

export function gameOrbitalSpeedKmS(
  orbit: PlanetOrbit,
  totalMassKg: number,
  timestampMs: number,
  motionFactor: number,
  simulationIntervalS: number,
) {
  const { x, y, z } = predictWithGameModel(
    orbit,
    totalMassKg,
    timestampMs,
    motionFactor,
    simulationIntervalS,
  );
  const radiusM = Math.hypot(x, y, z) * 1000;
  const speedMps = Math.sqrt(GAME_G * totalMassKg * (2 / radiusM - 1 / orbit.semiMajorAxis));
  return (speedMps * motionFactor * (simulationIntervalS / 86400)) / 1000;
}

// ---- 开普勒数学 ----

interface OrbitConstants {
  a: number;
  e: number;
  i: number;
  o: number;
  w: number;
  a3: number;
  sqrt1mE2: number;
  cw: number;
  sw: number;
  ci: number;
  si: number;
  co: number;
  so: number;
}

const orbitConstantsCache = new WeakMap<PlanetOrbit, OrbitConstants>();

function getOrbitConstants(orbit: PlanetOrbit): OrbitConstants {
  const cached = orbitConstantsCache.get(orbit);
  if (
    cached !== undefined &&
    cached.a === orbit.semiMajorAxis &&
    cached.e === orbit.eccentricity &&
    cached.i === orbit.inclination &&
    cached.o === orbit.rightAscension &&
    cached.w === orbit.periapsis
  ) {
    return cached;
  }
  const a = orbit.semiMajorAxis;
  const e = orbit.eccentricity;
  const i = orbit.inclination;
  const o = orbit.rightAscension;
  const w = orbit.periapsis;
  const entry: OrbitConstants = {
    a,
    e,
    i,
    o,
    w,
    a3: a * a * a,
    sqrt1mE2: Math.sqrt(1 - e * e),
    cw: Math.cos(-w),
    sw: Math.sin(-w),
    ci: Math.cos(i),
    si: Math.sin(i),
    co: Math.cos(-o),
    so: Math.sin(-o),
  };
  orbitConstantsCache.set(orbit, entry);
  return entry;
}

// 牛顿迭代解开普勒方程 M = E - e·sin(E)。
function solveKepler(meanAnomaly: number, e: number) {
  const M = meanAnomaly % (2 * Math.PI);
  let E = e < 0.8 ? M : Math.PI;
  for (let i = 0; i < 16; i++) {
    const d = (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
    E -= d;
    if (Math.abs(d) < 1e-10) {
      break;
    }
  }
  return E;
}

// ---- 游戏轨道模型预测 ----

// 用游戏同款公式预测天体在指定游戏世界时刻的位置（相对其轨道中心，千米）。
// 依赖：轨道根数 + 中心天体质量。与服务器 transferEllipse 坐标同一坐标系，
// 无需观测标定即可全量离线预测。
// 游戏 forward 旋转（轨道面 → 世界）：R3(-per)·R1(+inc)·R3(-ra)，
// inclination 正负号由 BTF 样本验证（正向旋转 R1(+i)），输出 x/y 交换 + /1e3（米 → 千米）。
export function predictWithGameModel(
  orbit: PlanetOrbit,
  parentMassKg: number,
  timestampMs: number,
  motionFactor: number,
  simulationIntervalS: number,
): PrunApi.Position {
  const c = getOrbitConstants(orbit);
  const t_s = timestampMs / 1000;
  const worldTime = GAME_REF + (t_s - GAME_REF) * (simulationIntervalS / 86400) * motionFactor;
  const n = Math.sqrt((GAME_G * parentMassKg) / c.a3);
  const M = n * worldTime;
  const E = solveKepler(M, c.e);
  const cosE = Math.cos(E);
  const sinE = Math.sin(E);
  const xOrb = c.a * (cosE - c.e);
  const yOrb = c.a * c.sqrt1mE2 * sinE;

  const x1 = c.cw * xOrb - c.sw * yOrb;
  const y1 = c.sw * xOrb + c.cw * yOrb;
  const y2 = c.ci * y1;
  const z2 = c.si * y1;
  const wx = c.co * x1 - c.so * y2;
  const wy = c.so * x1 + c.co * y2;
  // 游戏输出：x/y 交换 + /1e3（米 → 千米）。
  return {
    x: wy / 1e3,
    y: wx / 1e3,
    z: z2 / 1e3,
  };
}
