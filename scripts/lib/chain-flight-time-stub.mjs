// chain-flight-time.ts（环线各段飞行时长）在 Node 下的测试替身。
//
// 仅服务 scripts/verify-chain-flight-time.mjs：由 chain-flight-time-loader.mjs 把
// store / 时钟 / 地址快照这几处浏览器侧依赖重定向到本文件。公式实现保持真实。
//
// 注入方式：用例通过 stubSet* 写入状态；所有导出读取同一份 state，避免用例之间串味
// （每个用例自己先 stubSet 一遍）。

export const state = {
  ship: undefined,
  blueprint: undefined,
  fuel: { stlRemaining: 0, ftlRemaining: 0, stlCap: 0, ftlCap: 0 },
  now: 0,
  inputs: undefined,
  inputsError: undefined,
  loads: [],
};

export function stubReset() {
  state.ship = undefined;
  state.blueprint = undefined;
  state.fuel = { stlRemaining: 0, ftlRemaining: 0, stlCap: 0, ftlCap: 0 };
  state.now = 0;
  state.inputs = undefined;
  state.inputsError = undefined;
  state.loads = [];
}

export function stubSetShip(ship) {
  state.ship = ship;
}

export function stubSetBlueprint(blueprint) {
  state.blueprint = blueprint;
}

export function stubSetFuel(fuel) {
  state.fuel = fuel;
}

export function stubSetNow(now) {
  state.now = now;
}

export function stubSetInputs(inputs) {
  state.inputs = inputs;
  state.inputsError = undefined;
}

// 让 loadFormulaInputs 抛错：模拟「起终点无法解析 / 缺星图」这类判缺场景。
export function stubSetInputsError(message) {
  state.inputs = undefined;
  state.inputsError = message;
}

// ---- 以下为被替换模块的导出面 ----

// '@src/infrastructure/fio/orbit'
export const gameNow = () => state.now;
export const orbitVersion = { value: 0 };

// '@src/infrastructure/prun-api/data/stars'
export const starsVersion = { value: 0 };

// '@src/infrastructure/prun-api/data/ships'
export const shipsStore = {
  getByRegistration: registration =>
    state.ship !== undefined && state.ship.registration === registration ? state.ship : undefined,
};

// '@src/infrastructure/prun-api/data/blueprints'
export const blueprintsStore = {
  getByNaturalId: naturalId =>
    state.blueprint !== undefined && state.blueprint.naturalId === naturalId
      ? state.blueprint
      : undefined,
};

// '@src/features/XIT/FTC/ship-fuel'
export const shipFuelRemainingFor = () => state.fuel;

// '@src/features/XIT/FTC/formula-inputs'
export const loadFormulaInputs = async (from, to, useGateways) => {
  state.loads.push({ from, to, useGateways });
  if (state.inputsError !== undefined) {
    throw new Error(state.inputsError);
  }
  return typeof state.inputs === 'function' ? state.inputs(from, to) : state.inputs;
};

export const loadFormulaBatchInputs = async (naturalIds, useGateways) => {
  state.loads.push({ batch: [...naturalIds], useGateways });
  if (state.inputsError !== undefined) {
    const errors = new Map();
    for (const id of naturalIds) {
      errors.set(id.trim().toUpperCase(), state.inputsError);
    }
    return {
      motionFactor: 0,
      simulationIntervalS: 0,
      endpoints: new Map(),
      environments: new Map(),
      errors,
      stars: [],
      starPositions: new Map(),
      gateways: [],
      gatewayConnections: [],
      gatewayEndpoints: {},
    };
  }
  const endpoints = new Map();
  const environments = new Map();
  const errors = new Map();
  let motionFactor = 0;
  let simulationIntervalS = 0;
  let stars = [];
  let gateways = [];
  let gatewayConnections = [];
  let gatewayEndpoints = {};
  const unique = [...new Set(naturalIds.map(x => x.trim()).filter(x => x !== ''))];
  for (let i = 0; i < unique.length && endpoints.size < unique.length; i++) {
    for (let j = 0; j < unique.length && endpoints.size < unique.length; j++) {
      if (i === j) {
        continue;
      }
      const from = unique[i];
      const to = unique[j];
      const fk = from.toUpperCase();
      const tk = to.toUpperCase();
      if (endpoints.has(fk) && endpoints.has(tk)) {
        continue;
      }
      const loaded = typeof state.inputs === 'function' ? state.inputs(from, to) : state.inputs;
      if (loaded === undefined) {
        continue;
      }
      const inp = loaded.input;
      motionFactor = inp.orbit.motionFactor;
      simulationIntervalS = inp.orbit.simulationIntervalS;
      if (stars.length === 0 && inp.stars.length > 0) {
        stars = inp.stars;
      }
      if (useGateways && gateways.length === 0 && inp.gateways.length > 0) {
        gateways = inp.gateways;
        gatewayConnections = inp.gatewayConnections;
        gatewayEndpoints = inp.gatewayEndpoints;
      }
      if (!endpoints.has(fk) && inp.orbit.endpoints[0] !== undefined) {
        endpoints.set(fk, {
          encoded: loaded.origin,
          naturalId: inp.orbit.endpoints[0].naturalId ?? from,
          endpoint: inp.orbit.endpoints[0],
        });
        environments.set(fk, inp.environment[0] ?? {});
      }
      if (!endpoints.has(tk) && inp.orbit.endpoints[1] !== undefined) {
        endpoints.set(tk, {
          encoded: loaded.destination,
          naturalId: inp.orbit.endpoints[1].naturalId ?? to,
          endpoint: inp.orbit.endpoints[1],
        });
        environments.set(tk, inp.environment[1] ?? {});
      }
    }
  }
  const starPositions = new Map(stars.map(x => [x.naturalId, x.position]));
  return {
    motionFactor,
    simulationIntervalS,
    endpoints,
    environments,
    errors,
    stars,
    starPositions,
    gateways,
    gatewayConnections,
    gatewayEndpoints,
  };
};

export const pairInputsFromBatch = (batch, from, to, useGateways) => {
  const fk = from.trim().toUpperCase();
  const tk = to.trim().toUpperCase();
  const fe = batch.errors.get(fk);
  if (fe !== undefined) {
    return { error: fe };
  }
  const te = batch.errors.get(tk);
  if (te !== undefined) {
    return { error: te };
  }
  const fep = batch.endpoints.get(fk);
  const tep = batch.endpoints.get(tk);
  if (fep === undefined || tep === undefined) {
    return { error: `缺少起终点轨道参数（${from} → ${to}）` };
  }
  return {
    origin: fep.encoded,
    destination: tep.encoded,
    input: {
      orbit: {
        motionFactor: batch.motionFactor,
        simulationIntervalS: batch.simulationIntervalS,
        endpoints: [fep.endpoint, tep.endpoint],
      },
      environment: [batch.environments.get(fk) ?? {}, batch.environments.get(tk) ?? {}],
      stars: batch.stars,
      gateways: useGateways ? batch.gateways : [],
      gatewayConnections: useGateways ? batch.gatewayConnections : [],
      gatewayEndpoints: useGateways ? batch.gatewayEndpoints : {},
    },
  };
};

// '@src/utils/sleep'：蓝图等待循环用它退避；测试里立即返回，避免「缺蓝图」用例空等 6 s。
export const sleep = () => Promise.resolve();
