// 用法：node --experimental-strip-types scripts/verify-formula-mixed-shapes.mjs
// 公式模型的**混合航段形状**：用合成星图直接调用生产实现
// src/infrastructure/fio/flight-formula.ts 的 predictFormulaFlight。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
//
// 覆盖：
//   ① 自然—网关—自然且起点是空间站（自然段从空间站离港，旧实现直接判「尚未验收」）；
//   ② 网关—自然—网关；
//   ③ 自然—网关—自然—网关（四段）；
//   ④ 已验收的两段形状不标「外推」；
//   ⑤ 节油引擎的三段形状同样计算并标「外推」。
// FLEET 里 VH-043c → OT-442b（行星到行星）不会是已验收的三种形状，只会是 ②／③ 或 ⑤，
// 因此本脚本覆盖的正是被跳过的形状。
// 局限：只验证选路形状、分段顺序与外推告警，不验证时长/油耗数值——数值由
//       verify-ftc-formula.mjs 的录制样本给分。
import { register } from 'node:module';

register('./lib/flight-formula-loader.mjs', import.meta.url);

const { predictFormulaFlight } = await import('../src/infrastructure/fio/flight-formula.ts');

const summary = { pass: 0, fail: 0 };
const EXTRAPOLATED = '没有原生试飞样本';

function check(name, fn) {
  const failures = [];
  try {
    fn(failures);
  } catch (e) {
    failures.push(`抛出异常 ${String(e)}`);
  }
  if (failures.length === 0) {
    summary.pass++;
    console.log(`PASS ${name}`);
  } else {
    summary.fail++;
    console.log(`FAIL ${name} ${failures.join(' | ')}`);
  }
}

function expectEqual(failures, label, expected, actual) {
  const e = JSON.stringify(expected);
  const a = JSON.stringify(actual);
  if (e !== a) {
    failures.push(`${label} expected=${e} actual=${a}`);
  }
}

const TIME_MS = 1_765_000_000_000;

const star = (naturalId, x, connections) => ({
  naturalId,
  systemId: naturalId,
  position: { x, y: 0, z: 0 },
  connections,
});
const endpoint = (naturalId, mass = 0) => {
  // 同一天体的轨道根数决定平面坐标；合成星图里按名字错开，避免两端点重合。
  const shift = [...naturalId].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 97;
  return {
    naturalId,
    systemId: naturalId,
    orbit: {
      semiMajorAxis: 3.0e10 + shift * 1e8,
      eccentricity: 0.01 + (shift % 5) * 0.004,
      inclination: 0.01 + (shift % 7) * 0.002,
      rightAscension: 0,
      periapsis: shift * 0.05,
      mass,
    },
    parentMassKg: 5.387e29,
  };
};
const gateway = (naturalId, systemId) => ({
  naturalId,
  systemId,
  planetId: `${systemId}a`,
  operational: true,
  maxShipVolume: 6000,
});
const blueprint = (engine = 'STL_ENGINE_STANDARD', flow = 0.015) => ({
  performance: {
    totalVolume: 963,
    operatingEmptyMass: 827.8,
    acceleration: 151.0026576467746,
    accelerationMax: 78.48,
    emitterChargeTime: 135.9375,
    maxOverchargeTime: 314.0625,
    ftlMaxSpeed: 0.0010936963431707758,
    minReactorUsage: 0.3020833333333333,
    storeCapacityWeight: 500,
    stlFuelCapacity: 1500,
    ftlFuelCapacity: 300,
    ftlFuelMaterial: { weight: 0.05 },
  },
  selections: [
    {
      type: 'STL_ENGINE',
      amount: 1,
      option: engine,
      modifiers: [{ type: 'STL_USAGE', value: flow }],
    },
    {
      type: 'FTL_REACTOR',
      amount: 1,
      option: 'FTL_REACTOR_STANDARD',
      modifiers: [{ type: 'FTL_POWER', value: 2400 }],
    },
  ],
});

// nodes：星系顺序（首尾即起终点）；systems：自然连接表；pairs：网关连通对（网关所在 systemId）。
function inputs({ nodes, systems, pairs, originKind, destinationKind }) {
  const gateways = [];
  const gatewayConnections = [];
  for (const [from, to] of pairs) {
    const a = gateway(`GTW-${from}`, from);
    const b = gateway(`GTW-${to}`, to);
    gateways.push(a, b);
    gatewayConnections.push({ fromGatewayId: a.naturalId, toGatewayId: b.naturalId });
  }
  const gatewayEndpoints = Object.fromEntries(
    gateways.map(x => [x.naturalId, endpoint(`${x.systemId}h`, 4.57e24)]),
  );
  const origin = nodes[0];
  const destination = nodes.at(-1);
  return {
    orbit: {
      motionFactor: 20,
      simulationIntervalS: 86400,
      endpoints: [
        endpoint(origin, originKind === 'PLA' ? 4.57e24 : 0),
        endpoint(destination, destinationKind === 'PLA' ? 4.57e24 : 0),
      ],
    },
    environment: [
      { env: { radiusKm: 5493, pressure: 0.96 } },
      { env: { radiusKm: 5493, pressure: 0.96 } },
    ],
    stars: nodes.map((name, index) => {
      const connections = [
        ...systems.filter(x => x[0] === name).map(x => x[1]),
        ...systems.filter(x => x[1] === name).map(x => x[0]),
      ];
      return star(name, index * 12, connections);
    }),
    gateways,
    gatewayConnections,
    gatewayEndpoints,
  };
}

function request(input, originKind, destinationKind) {
  return {
    origin: `${input.orbit.endpoints[0].naturalId}|${originKind},origin`,
    destination: `${input.orbit.endpoints[1].naturalId}|${destinationKind},destination`,
    landing: destinationKind === 'PLA',
    payload: 250,
    condition: 0.75,
    stlFuel: 1500,
    ftlFuel: 300,
    fuelUsageFactor: 0.05,
    reactorUsageFactor: 0.5,
    preferences: { useGateways: true, ftlPreference: 'LEAST_JUMPS' },
  };
}

function predict({ nodes, systems, pairs, originKind, destinationKind, bp = blueprint() }) {
  const input = inputs({ nodes, systems, pairs, originKind, destinationKind });
  const estimate = predictFormulaFlight(
    request(input, originKind, destinationKind),
    bp,
    input,
    TIME_MS,
  );
  return {
    shape: estimate.route.map(x => (x.gate === undefined ? 'N' : 'G')).join(''),
    segments: estimate.segments.map(x => x.type),
    warnings: estimate.warnings,
    extrapolatedRoute: estimate.extrapolatedRoute,
  };
}

const extrapolated = result => result.warnings.some(x => x.includes(EXTRAPOLATED));

check('① 自然—网关—自然，起点空间站', failures => {
  const result = predict({
    nodes: ['A', 'B', 'C', 'D'],
    systems: [
      ['A', 'B'],
      ['C', 'D'],
    ],
    pairs: [['B', 'C']],
    originKind: 'STA',
    destinationKind: 'PLA',
  });
  expectEqual(failures, '形状', 'NGN', result.shape);
  expectEqual(
    failures,
    '分段',
    [
      'DEPARTURE',
      'JUMP',
      'APPROACH',
      'TRANSIT',
      'LOCK',
      'JUMP_GATEWAY',
      'DECAY',
      'TRANSIT',
      'DEPARTURE',
      'JUMP',
      'APPROACH',
      'LANDING',
    ],
    result.segments,
  );
  expectEqual(failures, '外推标记', true, result.extrapolatedRoute);
  expectEqual(failures, '外推告警', true, extrapolated(result));
});

check('② 网关—自然—网关', failures => {
  const result = predict({
    nodes: ['A', 'B', 'C', 'D'],
    systems: [['B', 'C']],
    pairs: [
      ['A', 'B'],
      ['C', 'D'],
    ],
    originKind: 'STA',
    destinationKind: 'PLA',
  });
  expectEqual(failures, '形状', 'GNG', result.shape);
  expectEqual(failures, '分段首尾', true, result.segments.includes('APPROACH'));
  expectEqual(failures, '外推告警', true, extrapolated(result));
});

check('③ 自然—网关—自然—网关', failures => {
  const result = predict({
    nodes: ['A', 'B', 'C', 'D', 'E'],
    systems: [
      ['A', 'B'],
      ['C', 'D'],
    ],
    pairs: [
      ['B', 'C'],
      ['D', 'E'],
    ],
    originKind: 'STA',
    destinationKind: 'PLA',
  });
  expectEqual(failures, '形状', 'NGNG', result.shape);
  expectEqual(failures, '最后一段', 'LANDING', result.segments.at(-1));
  expectEqual(failures, '外推告警', true, extrapolated(result));
});

check('④ 已验收的两段形状不标外推', failures => {
  const gatewayNatural = predict({
    nodes: ['A', 'B', 'C'],
    systems: [['B', 'C']],
    pairs: [['A', 'B']],
    originKind: 'STA',
    destinationKind: 'PLA',
  });
  expectEqual(failures, '网关—自然形状', 'GN', gatewayNatural.shape);
  expectEqual(failures, '网关—自然不标外推', false, gatewayNatural.extrapolatedRoute);
  expectEqual(failures, '网关—自然无外推告警', false, extrapolated(gatewayNatural));
  const naturalGateway = predict({
    nodes: ['A', 'B', 'C'],
    systems: [['A', 'B']],
    pairs: [['B', 'C']],
    originKind: 'PLA',
    destinationKind: 'STA',
  });
  expectEqual(failures, '自然—网关形状', 'NG', naturalGateway.shape);
  expectEqual(failures, '自然—网关不标外推', false, naturalGateway.extrapolatedRoute);
  expectEqual(failures, '自然—网关无外推告警', false, extrapolated(naturalGateway));
});

check('⑤ 节油引擎三段形状：仍计算并标外推', failures => {
  const result = predict({
    nodes: ['A', 'B', 'C', 'D'],
    systems: [
      ['A', 'B'],
      ['C', 'D'],
    ],
    pairs: [['B', 'C']],
    originKind: 'STA',
    destinationKind: 'PLA',
    bp: blueprint('STL_ENGINE_FUEL_SAVING', 0.0075),
  });
  expectEqual(failures, '形状', 'NGN', result.shape);
  expectEqual(failures, '外推告警', true, extrapolated(result));
});

console.log(
  summary.fail === 0
    ? `PASS ${summary.pass}/${summary.pass}`
    : `FAIL ${summary.pass}/${summary.pass + summary.fail}`,
);
process.exitCode = summary.fail === 0 ? 0 : 1;
