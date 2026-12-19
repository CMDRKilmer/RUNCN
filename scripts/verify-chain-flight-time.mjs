// 用法：node --experimental-strip-types scripts/verify-chain-flight-time.mjs
// 环线各段预计飞行时间（真实模块 src/features/XIT/FLEET/chain-flight-time.ts 的行为契约）。
// 退出码：0 = 全部通过（末行 PASS n/n）；1 = 有失败（打印 FAIL <场景> expected=… actual=…）。
//
// 覆盖（切换新公式模型后的契约）：
//   ① 每段时长来自公式模型（正数、有限），到达时刻 = 出发时刻 + 时长；
//   ② 逐段起飞时刻 = 上一段到达时刻，总时长 = 各段之和；
//   ③ 判缺（地址/星图缺失）→ ok = false + 成因全文，绝不写成「0 小时且 ok」；
//   ④ 模型拒绝（缺蓝图）时同样标缺，而不是 0 小时；
//   ⑤ 起终点相同 → ok 且 0 小时，不依赖任何输入；
//   ⑥ includeEndpointHours 的出发/归航采样；
//   ⑦ 设了时间价值后不会比不设时更慢（成本最优趋快）；
//   ⑧ 逐段 SF/FF 实耗 = 出发油量 − 到达余量（真实模型给出余量，不是占位 0），并与
//      fuelPerRound 的每轮燃料对账；
//   ⑨ 航段时长矩阵自动对比启用网关 vs 纯自然 FTL 取更短耗时，并在缺飞船蓝图时提前中止；
//   ⑩ 时变最短飞行时间排序逐段递推 departAtMs，且快速编译路径与精确公式路径在真实夹具上
//      顺序一致、总时长误差 < 1% 并仅触发单次批量加载。
//
// 注意：「缺飞船蓝图」用例会真实等待蓝图 6 s（与生产口径一致，替身 sleep 立即返回但
// 截止时间仍按墙钟走），整套约 6 s 属预期。
// 局限：公式数值本身由 verify-ftc-formula.mjs / verify-real-flight.mjs 覆盖；本脚本用
// scripts/lib/chain-flight-time-stub.mjs 注入 store/时钟/地址快照（见 loader 注释），
// 不覆盖滑块写入（chain-flight-time.ts 从不写滑块）。
import { register } from 'node:module';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

register('./lib/chain-flight-time-loader.mjs', import.meta.url);

const stub = await import('./lib/chain-flight-time-stub.mjs');
const {
  estimateChainFlightTimes,
  estimateChainFlightTimeMatrix,
  findOptimalFlightTimeOrder,
  chainShipFuelCaps,
} = await import('../src/features/XIT/FLEET/chain-flight-time.ts');
const { fuelPerRound } = await import('../src/features/XIT/FLEET/native-route-loop.ts');
const { createFastFormulaHoursEvaluator, planFormulaFlight } =
  await import('../src/features/XIT/FTC/formula-plan.ts');
const recorded = JSON.parse(readFileSync(new URL('./fixtures/ftc-formula.json', import.meta.url)));

const summary = { pass: 0, fail: 0 };

async function check(name, fn) {
  const failures = [];
  try {
    await fn(failures);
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

function expect(failures, label, condition, detail) {
  if (!condition) {
    failures.push(`${label} ${detail}`);
  }
}

const ship = {
  registration: 'T-1',
  blueprintNaturalId: 'BP-TEST-0001',
  mass: 1200,
  operatingEmptyMass: 1000,
  condition: 1,
  stlFuelFlowRate: 0.015,
  reactorPower: 2400,
  acceleration: 20,
  thrust: 20000,
  volume: 1000,
  stlFuelStoreId: 'stl',
  ftlFuelStoreId: 'ftl',
};

const blueprint = {
  naturalId: 'BP-TEST-0001',
  performance: {
    acceleration: 20,
    accelerationMax: 1000,
    operatingEmptyMass: 1000,
    ftlFuelMaterial: { weight: 0.05 },
    stlFuelCapacity: 3000,
    ftlFuelCapacity: 500,
    storeCapacityWeight: 3000,
    totalVolume: 1000,
    ftlMaxSpeed: 0.0007,
    minReactorUsage: 0.1,
    emitterChargeTime: 100,
    maxOverchargeTime: 50,
  },
  selections: [
    {
      type: 'STL_ENGINE',
      option: 'STL_ENGINE_STANDARD',
      amount: 1,
      modifiers: [{ type: 'STL_USAGE', value: 0.015 }],
    },
    {
      type: 'FTL_REACTOR',
      option: 'FTL_REACTOR_STANDARD',
      amount: 1,
      modifiers: [{ type: 'FTL_POWER', value: 2400 }],
    },
  ],
};

const endpoint = (naturalId, semiMajorAxis) => ({
  naturalId,
  systemId: 'SYS-1',
  parentMassKg: 2e30,
  orbit: {
    semiMajorAxis,
    eccentricity: 0,
    inclination: 0,
    rightAscension: 0,
    periapsis: 0,
    mass: 0,
  },
});

// 系内两站（同恒星、不同轨道半径）：模型走单段 TRANSIT，不需要星图与起降环境。
const inputs = {
  orbit: {
    motionFactor: 20,
    simulationIntervalS: 86400,
    endpoints: [endpoint('A', 1e11), endpoint('B', 1.5e11)],
  },
  environment: [{}, {}],
  stars: [],
  gateways: [],
  gatewayConnections: [],
  gatewayEndpoints: {},
};

const addressOf = (naturalId, stationId) => `SYS1|STA,${stationId}`;

function useFixture({ stlRemaining = 3000, inputs: custom } = {}) {
  stub.stubReset();
  stub.stubSetShip(ship);
  stub.stubSetBlueprint(blueprint);
  stub.stubSetFuel({ stlRemaining, ftlRemaining: 0, stlCap: 3000, ftlCap: 500 });
  stub.stubSetNow(1_000_000);
  stub.stubSetInputs({
    input: custom ?? inputs,
    origin: addressOf('A', 'a'),
    destination: addressOf('B', 'b'),
    from: 'A',
    to: 'B',
  });
}

const stops = [{ naturalId: 'B', planetName: 'Station B' }];

await check('单段：时长来自公式模型，到达时刻 = 出发 + 时长', async failures => {
  useFixture();
  const est = await estimateChainFlightTimes({ ship, origin: 'A', stops });
  const leg = est.legs[0];
  expect(failures, 'ok', leg?.ok === true, `actual=${JSON.stringify(leg)}`);
  expect(
    failures,
    '时长有限且为正',
    Number.isFinite(leg.hours) && leg.hours > 0,
    `hours=${leg.hours}`,
  );
  expect(
    failures,
    '到达时刻',
    leg.arriveAtMs === leg.departAtMs + leg.hours * 3600000,
    `actual=${leg.arriveAtMs}`,
  );
  expect(failures, '起飞时刻 = 起始时刻', leg.departAtMs === 1_000_000, `actual=${leg.departAtMs}`);
  const sum = est.legs.reduce((total, x) => total + x.hours, 0);
  expect(
    failures,
    '总时长 = 各段之和',
    Math.abs(est.totalHours - sum) < 1e-9,
    `actual=${est.totalHours}`,
  );
  expect(
    failures,
    '输入按起点→站点调用',
    stub.state.loads[0]?.from === 'A',
    `actual=${stub.state.loads[0]?.from}`,
  );
});

await check('取消信号：已取消时不再加载或估算', async failures => {
  useFixture();
  const controller = new AbortController();
  controller.abort();
  const est = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops,
    signal: controller.signal,
  });
  expect(failures, 'ok=false', est.ok === false, `actual=${JSON.stringify(est)}`);
  expect(
    failures,
    '未加载输入',
    stub.state.loads.length === 0,
    `actual=${stub.state.loads.length}`,
  );
});

await check('逐段 SF 预计油耗与每轮燃料对账', async failures => {
  useFixture({ stlRemaining: 3000 });
  const est = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops: [
      { naturalId: 'B', planetName: 'B' },
      { naturalId: 'A', planetName: 'A' },
    ],
  });
  const legs = est.legs;
  const used = legs.map(x => x.stlUsed);
  expect(
    failures,
    '三段都 ok',
    legs.every(x => x.ok),
    `actual=${JSON.stringify(legs.map(x => x.ok))}`,
  );
  expect(
    failures,
    '每段都写数值实耗',
    used.every(v => Number.isFinite(v)),
    `actual=${JSON.stringify(used)}`,
  );
  expect(
    failures,
    '去程与归程都耗油',
    used[0] > 0 && used[1] > 0,
    `actual=${JSON.stringify(used)}`,
  );
  expect(failures, '预计油耗小于满罐 3000', used[0] < 3000, `actual=${used[0]}`);
  expect(
    failures,
    '起终点相同的段实耗为 0',
    legs[est.legs.length - 1].stlUsed === 0,
    `actual=${legs[est.legs.length - 1].stlUsed}`,
  );
  const stlSum = used.reduce((total, v) => total + v, 0);
  const perRound = fuelPerRound(legs, chainShipFuelCaps(ship));
  expect(
    failures,
    '每轮 SF = 各段实耗之和',
    perRound.stl === stlSum && stlSum > 0,
    `expected=${stlSum} actual=${perRound.stl}`,
  );
  // 系内单段时间飞行不耗 FTL：模型给出 0 余量差，每轮 FF 就该是 0，不能落到「缺段回退罐容量」。
  expect(
    failures,
    '系内不耗 FF（每轮 FF = 0，未回退罐容量）',
    perRound.ftl === 0,
    `actual=${perRound.ftl}`,
  );
});

await check('多段：逐段起飞时刻接上一段到达，环线含归航段', async failures => {
  useFixture();
  const est = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops: [
      { naturalId: 'B', planetName: 'B' },
      { naturalId: 'A', planetName: 'A' },
    ],
  });
  expect(failures, '段数 = 站点数 + 1', est.legs.length === 3, `actual=${est.legs.length}`);
  for (let i = 1; i < est.legs.length; i++) {
    expect(
      failures,
      `第 ${i} 段起飞时刻`,
      est.legs[i].departAtMs === est.legs[i - 1].arriveAtMs,
      `expected=${est.legs[i - 1].arriveAtMs} actual=${est.legs[i].departAtMs}`,
    );
  }
  const sum = est.legs.reduce((total, leg) => total + (leg.ok ? leg.hours : 0), 0);
  expect(failures, '总时长', Math.abs(est.totalHours - sum) < 1e-9, `actual=${est.totalHours}`);
});

await check('判缺：地址/星图缺失时不写 0 小时，标出成因', async failures => {
  useFixture();
  stub.stubSetInputsError('无法解析起终点，请输入具体行星或空间站代号');
  const est = await estimateChainFlightTimes({ ship, origin: 'A', stops });
  const leg = est.legs[0];
  expect(failures, 'ok=false', leg.ok === false, `actual=${leg.ok}`);
  expect(failures, '时长为 0', leg.hours === 0, `actual=${leg.hours}`);
  expect(failures, '到达即出发', leg.arriveAtMs === leg.departAtMs, `actual=${leg.arriveAtMs}`);
  expect(
    failures,
    '成因全文',
    leg.missingInputs?.[0] === '无法解析起终点，请输入具体行星或空间站代号',
    `actual=${JSON.stringify(leg.missingInputs)}`,
  );
  expect(failures, '整体 ok=false', est.ok === false, `actual=${est.ok}`);
  expect(failures, '总时长 0', est.totalHours === 0, `actual=${est.totalHours}`);
});

await check('判缺：模型拒绝（无蓝图）时同样标缺而不是 0 小时', async failures => {
  useFixture();
  stub.stubSetBlueprint(undefined);
  const est = await estimateChainFlightTimes({ ship, origin: 'A', stops });
  const leg = est.legs[0];
  expect(failures, 'ok=false', leg.ok === false, `actual=${leg.ok}`);
  expect(
    failures,
    '成因',
    leg.missingInputs?.[0] === '飞船蓝图',
    `actual=${JSON.stringify(leg.missingInputs)}`,
  );
  expect(failures, 'error', leg.error === '缺规划输入', `actual=${leg.error}`);
});

await check('起终点相同：ok 且 0 小时，不依赖任何输入', async failures => {
  useFixture();
  stub.stubSetInputsError('不应被调用');
  const est = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops: [{ naturalId: 'A', planetName: 'A' }],
  });
  expect(
    failures,
    '两段都 ok',
    est.legs.every(x => x.ok),
    `actual=${JSON.stringify(est.legs)}`,
  );
  expect(
    failures,
    '时长为 0',
    est.legs.every(x => x.hours === 0),
    `actual=${est.legs.map(x => x.hours)}`,
  );
  expect(failures, '未读输入', stub.state.loads.length === 0, `actual=${stub.state.loads.length}`);
});

await check('includeEndpointHours：出发/归航各站采样', async failures => {
  useFixture();
  const est = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops: [{ naturalId: 'B', planetName: 'B' }],
    includeEndpointHours: true,
    startAtMs: 500,
  });
  expect(
    failures,
    'outbound 长度',
    est.endpointHours?.outbound.length === 1,
    `actual=${JSON.stringify(est.endpointHours)}`,
  );
  expect(
    failures,
    'inbound 长度',
    est.endpointHours?.inbound.length === 1,
    `actual=${JSON.stringify(est.endpointHours)}`,
  );
  expect(
    failures,
    'outbound 都是正时长',
    est.endpointHours.outbound.every(x => Number.isFinite(x) && x > 0),
    `actual=${JSON.stringify(est.endpointHours.outbound)}`,
  );
});

await check('时间价值：成本最优不会比平衡点更慢', async failures => {
  useFixture();
  const balanced = await estimateChainFlightTimes({ ship, origin: 'A', stops });
  const urgent = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops,
    stlPrice: 5,
    ftlPrice: 500,
    timeValue: 1_000_000,
  });
  expect(
    failures,
    'urgent ≤ balanced',
    urgent.legs[0].hours <= balanced.legs[0].hours + 1e-9,
    `balanced=${balanced.legs[0].hours} urgent=${urgent.legs[0].hours}`,
  );
});

await check('出发地默认补满：空罐仍按罐容量算出时长', async failures => {
  useFixture({ stlRemaining: 0 });
  const est = await estimateChainFlightTimes({ ship, origin: 'A', stops });
  const leg = est.legs[0];
  expect(failures, 'ok', leg?.ok === true, `actual=${JSON.stringify(leg)}`);
  expect(
    failures,
    '时长有限且为正',
    Number.isFinite(leg.hours) && leg.hours > 0,
    `hours=${leg.hours}`,
  );
});

await check('refuelAtOrigin=false：少油按当前余量出发（更慢或判缺）', async failures => {
  useFixture({ stlRemaining: 300 });
  const full = await estimateChainFlightTimes({ ship, origin: 'A', stops });
  const dry = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops,
    refuelAtOrigin: false,
  });
  const leg = dry.legs[0];
  expect(
    failures,
    '不补油不会比补满更快',
    leg.ok === false || leg.hours > full.legs[0].hours,
    `full=${full.legs[0].hours} dry=${leg.hours} ok=${leg.ok}`,
  );
});

await check('逐段载重参与时长：重载航段不会更快', async failures => {
  useFixture();
  const empty = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops,
    legPayloads: [0, 0],
  });
  const loaded = await estimateChainFlightTimes({
    ship,
    origin: 'A',
    stops,
    legPayloads: [500, 500],
  });
  expect(
    failures,
    '重载 ≥ 空载',
    loaded.legs[0].hours >= empty.legs[0].hours - 1e-9,
    `empty=${empty.legs[0].hours} loaded=${loaded.legs[0].hours}`,
  );
});

await check('原生 RT 区分油箱资料缺失和已确认的空罐', async () => {
  const row = recorded.find(
    x => x.request.landing && x.segments.some(segment => segment.type === 'TAKE_OFF'),
  );
  const [from, to] = row.flightInputs.orbit.endpoints.map(x => x.naturalId);
  const emptyShip = {
    ...ship,
    blueprintNaturalId: row.blueprint.naturalId,
    condition: row.request.condition,
  };
  stub.stubReset();
  stub.stubSetBlueprint(row.blueprint);
  stub.stubSetInputs({
    origin: row.request.origin,
    destination: row.request.destination,
    input: row.flightInputs,
  });
  const input = {
    ship: emptyShip,
    from,
    to,
    useGateway: false,
    payload: row.request.payload,
    atMs: row.gameTimeMs,
    ftlFuel: row.request.ftlFuel,
    selection: 'value',
  };
  const unknown = await planFormulaFlight(input);
  assert.deepEqual(unknown.inputIncomplete, ['STL 油箱数据']);
  const empty = await planFormulaFlight({ ...input, stlFuel: 0 });
  assert.equal(empty.ok, false);
  assert.equal(empty.insufficientFuel, true);
  assert.match(empty.message, /起降耗油/);
});

await check('原生循环：网关、逐段档位、时长和备货油量使用同一套方案', async () => {
  const row = recorded.find(
    x => x.actual.ftlFuel === 0 && x.segments.some(seg => seg.type === 'JUMP_GATEWAY'),
  );
  const [origin, destination] = row.flightInputs.orbit.endpoints.map(x => x.naturalId);
  const gatewayShip = {
    ...ship,
    blueprintNaturalId: row.blueprint.naturalId,
    condition: row.request.condition,
  };
  stub.stubReset();
  stub.stubSetShip(gatewayShip);
  stub.stubSetBlueprint(row.blueprint);
  stub.stubSetFuel({ stlRemaining: 0, stlCap: row.request.stlFuel, ftlRemaining: 0, ftlCap: 0 });
  stub.stubSetInputs(from => {
    const forward = from === origin;
    const snapshot = row.flightInputs;
    return {
      origin: forward ? row.request.origin : row.request.destination,
      destination: forward ? row.request.destination : row.request.origin,
      input: forward
        ? snapshot
        : {
            ...snapshot,
            orbit: { ...snapshot.orbit, endpoints: snapshot.orbit.endpoints.toReversed() },
            environment: snapshot.environment.toReversed(),
          },
    };
  });
  const route = {
    ship: gatewayShip,
    origin,
    stops: [{ naturalId: destination, planetName: destination }],
    startAtMs: row.gameTimeMs,
    legPayloads: [row.request.payload, row.request.payload + 10],
  };
  assert.equal((await estimateChainFlightTimes(route)).ok, false, 'needs gateway data');
  const auto = await estimateChainFlightTimes({ ...route, autoGateway: true });
  assert.equal(auto.ok, true, JSON.stringify(auto.legs));
  assert.equal(auto.totalHours > 0, true);
  const fastAuto = await createFastFormulaHoursEvaluator({
    ship: gatewayShip,
    naturalIds: [origin, destination],
    payload: row.request.payload,
    selection: 'value',
    stlFuel: row.request.stlFuel,
    ftlFuel: 0,
  });
  const autoLeg = fastAuto.ok
    ? fastAuto.evaluateShortestLeg(origin, destination, row.gameTimeMs)
    : { ok: false };
  assert.equal(
    fastAuto.ok && autoLeg.ok && autoLeg.hours > 0,
    true,
    'endpoint evaluator auto-compares gateway and natural routes',
  );
  const fastNat = await createFastFormulaHoursEvaluator({
    ship: gatewayShip,
    naturalIds: [origin, destination],
    payload: row.request.payload,
    selection: 'value',
    stlFuel: row.request.stlFuel,
    ftlFuel: 0,
    useGateway: false,
  });
  const natLeg = fastNat.ok
    ? fastNat.evaluateShortestLeg(origin, destination, row.gameTimeMs)
    : { ok: false };
  assert.equal(natLeg.ok, false, 'natural-only endpoint evaluator should fail with zero FTL fuel');
  const balanceBase = {
    ship: gatewayShip,
    naturalIds: [origin, destination],
    payload: row.request.payload,
    selection: 'balance',
    stlFuel: row.request.stlFuel,
    ftlFuel: 0,
  };
  const fastGwBalance = await createFastFormulaHoursEvaluator({
    ...balanceBase,
    useGateway: true,
  });
  const fastAutoBalance = await createFastFormulaHoursEvaluator(balanceBase);
  const gwBalanceLeg = fastGwBalance.ok
    ? fastGwBalance.evaluateShortestLeg(origin, destination, row.gameTimeMs)
    : { ok: false };
  const autoBalanceLeg = fastAutoBalance.ok
    ? fastAutoBalance.evaluateShortestLeg(origin, destination, row.gameTimeMs)
    : { ok: false };
  assert.equal(
    gwBalanceLeg.ok && autoBalanceLeg.ok && autoBalanceLeg.hours === gwBalanceLeg.hours,
    true,
    'auto balance evaluation should prefer the feasible gateway plan',
  );
  for (const offsetHours of [6, 12, 24, 48]) {
    const laterAt = row.gameTimeMs + offsetHours * 3600000;
    const gwLater = fastGwBalance.evaluateShortestLeg(origin, destination, laterAt);
    const autoLater = fastAutoBalance.evaluateShortestLeg(origin, destination, laterAt);
    assert.equal(
      gwLater.ok && autoLater.ok && autoLater.hours === gwLater.hours,
      true,
      `auto balance evaluation should match gateway at +${offsetHours}h`,
    );
  }
  const loop = await estimateChainFlightTimes({ ...route, nativeRoute: true });
  assert.equal(loop.ok, true, JSON.stringify(loop.legs));
  assert.equal(loop.legs[1].departAtMs, loop.legs[0].arriveAtMs);
  assert.equal(
    loop.totalHours,
    loop.legs.reduce((sum, leg) => sum + leg.settings.hours, 0),
  );
  let stlFuel = row.request.stlFuel;
  for (const [index, leg] of loop.legs.entries()) {
    const fixed = await planFormulaFlight({
      ship: gatewayShip,
      from: leg.from,
      to: leg.to,
      atMs: leg.departAtMs,
      useGateway: true,
      payload: route.legPayloads[index],
      stlFuel,
      ftlFuel: 0,
      fuel: leg.settings.fuelPercent / 100,
      selection: 'value',
    });
    assert.equal(fixed.ok, true);
    assert.equal(leg.settings.reactorPercent, undefined);
    assert.equal(leg.hours, fixed.best.totalHours);
    assert.equal(leg.stlUsed, fixed.best.stlFuel);
    assert.equal(leg.ftlUsed, 0);
    stlFuel = fixed.best.stlRemaining;
  }
  assert.deepEqual(fuelPerRound(loop.legs, chainShipFuelCaps(gatewayShip)), {
    stl: row.request.stlFuel - stlFuel,
    ftl: 0,
  });
});

await check('耗时矩阵：自动对比启用/不启用网关取最短时间，且纯自然航线不重复算', async failures => {
  const calls = [];
  const fakePlanner = async req => {
    calls.push(`${req.from}>${req.to}:${req.useGateway ? 'gw' : 'nat'}`);
    // O->A: gateway (10h) is SLOWER than natural (4h) -> must pick 4h.
    if (req.from === 'O' && req.to === 'A') {
      return req.useGateway
        ? { ok: true, best: { totalHours: 10 }, route: [{ gate: { id: 'G1' } }] }
        : { ok: true, best: { totalHours: 4 }, route: [{ gate: undefined }] };
    }
    // A->O: gateway (2h) is FASTER than natural (6h) -> must pick 2h.
    if (req.from === 'A' && req.to === 'O') {
      return req.useGateway
        ? { ok: true, best: { totalHours: 2 }, route: [{ gate: { id: 'G1' } }] }
        : { ok: true, best: { totalHours: 6 }, route: [{ gate: undefined }] };
    }
    // O->B and B->O: useGateway:true already returns a pure natural route (no gate) -> skip 2nd call.
    return { ok: true, best: { totalHours: 5 }, route: [{ gate: undefined }] };
  };
  const matrix = await estimateChainFlightTimeMatrix(
    {
      ship: { ...ship, id: 'S-MAT' },
      origin: 'O',
      stops: [{ naturalId: 'A' }, { naturalId: 'B' }],
      startAtMs: 1_000_000,
    },
    fakePlanner,
  );
  expect(failures, '矩阵成功', matrix.ok === true, `actual=${JSON.stringify(matrix)}`);
  expect(
    failures,
    'O->A 取更短的自然耗时 4h',
    matrix.hours.O?.A === 4,
    `actual=${matrix.hours.O?.A}`,
  );
  expect(
    failures,
    'A->O 取更短的网关耗时 2h',
    matrix.hours.A?.O === 2,
    `actual=${matrix.hours.A?.O}`,
  );
  expect(
    failures,
    'O->B 未走网关时不重复调用 nat',
    !calls.includes('O>B:nat') && calls.includes('O>B:gw'),
    `calls=${JSON.stringify(calls)}`,
  );
  expect(
    failures,
    'O->A 与 A->O 均对比了 gw 与 nat',
    calls.includes('O>A:gw') &&
      calls.includes('O>A:nat') &&
      calls.includes('A>O:gw') &&
      calls.includes('A>O:nat'),
    `calls=${JSON.stringify(calls)}`,
  );

  // 缺飞船蓝图时首段即早退，不重复打满所有对。
  const missingCalls = [];
  const missing = await estimateChainFlightTimeMatrix(
    {
      ship: { ...ship, id: 'S-NO-BP' },
      origin: 'O',
      stops: [{ naturalId: 'A' }, { naturalId: 'B' }],
      startAtMs: 1_000_000,
    },
    async req => {
      missingCalls.push(`${req.from}>${req.to}`);
      return {
        ok: false,
        message: '缺少飞船蓝图数据',
        inputIncomplete: ['飞船蓝图'],
        reactorRelevant: false,
      };
    },
  );
  expect(failures, '缺蓝图 ok=false', missing.ok === false, `actual=${JSON.stringify(missing)}`);
  expect(
    failures,
    '缺蓝图早退只调用 1 次',
    missingCalls.length === 1,
    `calls=${JSON.stringify(missingCalls)}`,
  );
});

await check('耗时矩阵：单边方案不可行时不采用并保留另一模式错误', async failures => {
  const baseInput = {
    ship: { ...ship, id: 'S-FEAS' },
    origin: 'O',
    stops: [{ naturalId: 'A' }],
    startAtMs: 1_000_000,
  };
  const gatewayInfeasible = await estimateChainFlightTimeMatrix(baseInput, async req => {
    if (req.useGateway) {
      return {
        ok: true,
        best: { totalHours: 2, feasible: false },
        route: [{ gate: { id: 'G1' } }],
      };
    }
    return {
      ok: false,
      message: '自然航线缺输入',
    };
  });
  expect(
    failures,
    '不可行网关方案不被采用',
    gatewayInfeasible.ok === false,
    `actual=${JSON.stringify(gatewayInfeasible)}`,
  );
  expect(
    failures,
    '保留自然航线错误',
    (gatewayInfeasible.error ?? '').includes('自然航线缺输入'),
    `actual=${JSON.stringify(gatewayInfeasible)}`,
  );

  const naturalInfeasible = await estimateChainFlightTimeMatrix(baseInput, async req => {
    if (req.useGateway) {
      return {
        ok: false,
        message: '网关航线缺输入',
      };
    }
    return {
      ok: true,
      best: { totalHours: 2, feasible: false },
      route: [{ gate: undefined }],
    };
  });
  expect(
    failures,
    '不可行自然方案不被采用',
    naturalInfeasible.ok === false,
    `actual=${JSON.stringify(naturalInfeasible)}`,
  );
  expect(
    failures,
    '保留网关航线错误',
    (naturalInfeasible.error ?? '').includes('网关航线缺输入'),
    `actual=${JSON.stringify(naturalInfeasible)}`,
  );
});

await check('时变最优路径：逐段递推 departAtMs 应对星系内运动行星并对比网关', async failures => {
  const startAtMs = 1_000_000;
  const seenDepartTimes = [];
  const res = await findOptimalFlightTimeOrder(
    {
      ship: { ...ship, id: 'S-TD' },
      origin: 'O',
      stops: [{ naturalId: 'A' }, { naturalId: 'B' }],
      startAtMs,
    },
    async req => {
      const elapsedH = (req.atMs - startAtMs) / 3600000;
      seenDepartTimes.push(
        `${req.from}>${req.to}@${elapsedH.toFixed(1)}h:${req.useGateway ? 'gw' : 'nat'}`,
      );
      if (req.from === 'O' || req.to === 'O') {
        return { ok: true, best: { totalHours: 2 }, route: [{ gate: undefined }] };
      }
      // At t=2h: B->A via natural (1h) beats gateway (5h), while A->B takes 9h.
      if (req.from === 'B' && req.to === 'A') {
        return req.useGateway
          ? { ok: true, best: { totalHours: 5 }, route: [{ gate: { id: 'G1' } }] }
          : {
              ok: true,
              best: { totalHours: elapsedH >= 1.5 ? 1 : 8 },
              route: [{ gate: undefined }],
            };
      }
      return { ok: true, best: { totalHours: 9 }, route: [{ gate: undefined }] };
    },
  );
  expect(failures, '求解成功', res.ok === true, `actual=${JSON.stringify(res)}`);
  expect(
    failures,
    '选中运动行星最优序 B -> A',
    res.order.join('>') === 'B>A',
    `actual=${JSON.stringify(res.order)}`,
  );
  expect(
    failures,
    '总时长 = 2 + 1 + 2 = 5h',
    Math.abs(res.totalHours - 5) < 1e-6,
    `actual=${res.totalHours}`,
  );
  expect(
    failures,
    'B->A 按真实到站时刻 2.0h 评估并对比了自然航线',
    seenDepartTimes.includes('B>A@2.0h:nat'),
    `seen=${JSON.stringify(seenDepartTimes)}`,
  );
});

await check('快速批量求解路径：与精确公式同序同量级，且仅加载一次批量输入', async failures => {
  const epMap = new Map();
  const starMap = new Map();
  const gwMap = new Map();
  const gwConnMap = new Map();
  const gwEps = {};
  let motionFactor = 20;
  let simulationIntervalS = 86400;
  for (const r of recorded) {
    const inp = r.flightInputs;
    motionFactor = inp.orbit.motionFactor;
    simulationIntervalS = inp.orbit.simulationIntervalS;
    for (const s of inp.stars) {
      const prev = starMap.get(s.naturalId);
      if (prev === undefined) {
        starMap.set(s.naturalId, { ...s, connections: [...s.connections] });
      } else {
        prev.connections = [...new Set([...prev.connections, ...s.connections])];
      }
    }
    for (const g of inp.gateways) {
      gwMap.set(g.naturalId, g);
    }
    for (const c of inp.gatewayConnections) {
      gwConnMap.set(`${c.fromGatewayId}>${c.toGatewayId}`, c);
    }
    Object.assign(gwEps, inp.gatewayEndpoints);
    const [ep0, ep1] = inp.orbit.endpoints;
    if (ep0?.naturalId !== undefined && !epMap.has(ep0.naturalId)) {
      epMap.set(ep0.naturalId, {
        encoded: r.request.origin,
        ep: ep0,
        env: inp.environment[0] ?? {},
      });
    }
    if (ep1?.naturalId !== undefined && !epMap.has(ep1.naturalId)) {
      epMap.set(ep1.naturalId, {
        encoded: r.request.destination,
        ep: ep1,
        env: inp.environment[1] ?? {},
      });
    }
  }
  const refRow = recorded[2];
  const bp = refRow.blueprint;
  const testShip = {
    ...ship,
    id: 'S-FAST-BATCH',
    blueprintNaturalId: bp.naturalId,
    operatingEmptyMass: bp.performance.operatingEmptyMass,
    mass: bp.performance.operatingEmptyMass + 100,
    condition: 1,
    volume: bp.performance.totalVolume,
  };
  const stars = [...starMap.values()];
  const gateways = [...gwMap.values()];
  const gatewayConnections = [...gwConnMap.values()];
  const ids = [...epMap.keys()].slice(0, 4);
  const origin = ids[0];
  const stopList = ids.slice(1).map(naturalId => ({ naturalId }));

  const resetEnv = () => {
    stub.stubReset();
    stub.stubSetShip(testShip);
    stub.stubSetBlueprint(bp);
    stub.stubSetFuel({
      stlRemaining: bp.performance.stlFuelCapacity,
      ftlRemaining: bp.performance.ftlFuelCapacity,
      stlCap: bp.performance.stlFuelCapacity,
      ftlCap: bp.performance.ftlFuelCapacity,
    });
    stub.stubSetNow(refRow.gameTimeMs);
    stub.stubSetInputs((from, to) => {
      const a = epMap.get(from);
      const b = epMap.get(to);
      return {
        origin: a.encoded,
        destination: b.encoded,
        from,
        to,
        input: {
          orbit: { motionFactor, simulationIntervalS, endpoints: [a.ep, b.ep] },
          environment: [a.env, b.env],
          stars,
          gateways,
          gatewayConnections,
          gatewayEndpoints: gwEps,
        },
      };
    });
  };

  resetEnv();
  const exact = await findOptimalFlightTimeOrder(
    {
      ship: testShip,
      origin,
      stops: stopList,
      startAtMs: refRow.gameTimeMs,
      cacheVersion: 'exact',
    },
    req => planFormulaFlight(req),
  );
  resetEnv();
  const fast = await findOptimalFlightTimeOrder({
    ship: testShip,
    origin,
    stops: stopList,
    startAtMs: refRow.gameTimeMs,
    cacheVersion: 'fast',
  });
  const batchLoads = stub.state.loads.filter(x => x.batch !== undefined);
  const singleLoads = stub.state.loads.filter(x => x.batch === undefined);
  const relErr = Math.abs(fast.totalHours - exact.totalHours) / exact.totalHours;
  expect(failures, '快速路径 ok', fast.ok === true && exact.ok === true, `fast=${fast.ok}`);
  expect(
    failures,
    '仅加载一次批量输入且无逐段加载',
    batchLoads.length === 1 && singleLoads.length === 0,
    `batchLoads=${batchLoads.length} singleLoads=${singleLoads.length}`,
  );
  expect(
    failures,
    '快速路径与精确公式路线顺序一致',
    fast.order.join('>') === exact.order.join('>'),
    `exact=${exact.order.join('>')} fast=${fast.order.join('>')}`,
  );
  expect(
    failures,
    '快速路径总时长误差 < 1%',
    relErr < 0.01,
    `exact=${exact.totalHours.toFixed(4)}h fast=${fast.totalHours.toFixed(4)}h err=${(relErr * 100).toFixed(3)}%`,
  );

  // Verify natural-jump cross-system legs are time-dependent and re-measure across orbital phases.
  const crossPairs = ids
    .flatMap(a => ids.map(b => [a, b]))
    .filter(([a, b]) => a !== b && epMap.get(a).ep.systemId !== epMap.get(b).ep.systemId);
  const t0 = refRow.gameTimeMs;
  const candidateOffsetsHours = [24, 12, 48, 6];
  let chosen;
  for (const [natFrom, natTo] of crossPairs) {
    resetEnv();
    const exactT0 = await planFormulaFlight({
      ship: testShip,
      from: natFrom,
      to: natTo,
      useGateway: false,
      atMs: t0,
      payload: 0,
      prices: { stl: 0, ftl: 0, time: 0 },
      selection: 'value',
      stlFuel: bp.performance.stlFuelCapacity,
      ftlFuel: bp.performance.ftlFuelCapacity,
    });
    if (!exactT0.ok || !(exactT0.best?.totalHours > 0)) {
      continue;
    }
    for (const offsetHours of candidateOffsetsHours) {
      const t1 = t0 + offsetHours * 3600 * 1000;
      const exactT1 = await planFormulaFlight({
        ship: testShip,
        from: natFrom,
        to: natTo,
        useGateway: false,
        atMs: t1,
        payload: 0,
        prices: { stl: 0, ftl: 0, time: 0 },
        selection: 'value',
        stlFuel: bp.performance.stlFuelCapacity,
        ftlFuel: bp.performance.ftlFuelCapacity,
      });
      if (!exactT1.ok || !(exactT1.best?.totalHours > 0)) {
        continue;
      }
      const exactDiff = Math.abs(exactT0.best.totalHours - exactT1.best.totalHours);
      if (exactDiff > 1e-4) {
        chosen = { natFrom, natTo, t1, exactT0, exactT1, exactDiff };
        break;
      }
    }
    if (chosen !== undefined) {
      break;
    }
  }
  expect(
    failures,
    '自然跃迁跨星系夹具在两个出发时刻存在可辨识时长差',
    chosen !== undefined,
    `crossPairs=${crossPairs.length}`,
  );
  if (chosen !== undefined) {
    const { natFrom, natTo, t1, exactT0, exactT1, exactDiff } = chosen;
    resetEnv();
    const fastNat = await createFastFormulaHoursEvaluator({
      ship: testShip,
      naturalIds: [natFrom, natTo],
      payload: 0,
      selection: 'value',
      useGateway: false,
      stlFuel: bp.performance.stlFuelCapacity,
      ftlFuel: bp.performance.ftlFuelCapacity,
    });
    const fastT0 = fastNat.ok ? fastNat.evaluateShortestLeg(natFrom, natTo, t0) : { ok: false };
    const fastT1 = fastNat.ok ? fastNat.evaluateShortestLeg(natFrom, natTo, t1) : { ok: false };
    const fastDiff = Math.abs((fastT0.hours ?? 0) - (fastT1.hours ?? 0));
    const err0 = Math.abs((fastT0.hours ?? 0) - exactT0.best.totalHours) / exactT0.best.totalHours;
    const err1 = Math.abs((fastT1.hours ?? 0) - exactT1.best.totalHours) / exactT1.best.totalHours;
    expect(
      failures,
      '自然跃迁跨星系段标记为时变并随出发时刻重算',
      fastT0.ok === true &&
        fastT1.ok === true &&
        fastT0.timeDependent === true &&
        fastT1.timeDependent === true &&
        exactDiff > 1e-4 &&
        fastDiff > 0 &&
        err0 < 0.01 &&
        err1 < 0.01,
      `pair=${natFrom}->${natTo} td=${fastT0.timeDependent}/${fastT1.timeDependent} exactDiff=${exactDiff.toFixed(5)} fastDiff=${fastDiff.toFixed(5)} err0=${(err0 * 100).toFixed(3)}% err1=${(err1 * 100).toFixed(3)}%`,
    );

    // Verify exactTiming uses unrounded timestamps so fractional-ms differences do not collide in cache.
    resetEnv();
    stub.stubSetBlueprint({
      ...bp,
      performance: {
        ...bp.performance,
        stlFuelCapacity: 1e11,
        acceleration: bp.performance.acceleration * 1e8,
        accelerationMax: bp.performance.accelerationMax * 1e8,
      },
    });
    stub.stubSetInputs((from, to) => {
      const a = epMap.get(from);
      const b = epMap.get(to);
      return {
        origin: a.encoded,
        destination: b.encoded,
        from,
        to,
        input: {
          orbit: {
            motionFactor: motionFactor * 1e8,
            simulationIntervalS,
            endpoints: [a.ep, b.ep],
          },
          environment: [a.env, b.env],
          stars,
          gateways,
          gatewayConnections,
          gatewayEndpoints: gwEps,
        },
      };
    });
    const fastExact = await createFastFormulaHoursEvaluator({
      ship: testShip,
      naturalIds: [natFrom, natTo],
      payload: 0,
      selection: 'balance',
      useGateway: false,
      exactTiming: true,
      stlFuel: 1e11,
      ftlFuel: bp.performance.ftlFuelCapacity,
    });
    const fracT0 = fastExact.ok ? fastExact.evaluateShortestLeg(natFrom, natTo, t0) : { ok: false };
    const fracT1 = fastExact.ok
      ? fastExact.evaluateShortestLeg(natFrom, natTo, t0 + 0.4)
      : { ok: false };
    expect(
      failures,
      'exactTiming 模式同一毫秒内小数时间戳不共用缓存',
      fracT0.ok === true &&
        fracT1.ok === true &&
        Math.abs((fracT0.hours ?? 0) - (fracT1.hours ?? 0)) > 0,
      `h0=${fracT0.hours} h1=${fracT1.hours} m0=${fracT0.message} m1=${fracT1.message}`,
    );
  }

  // Verify null ftlFuelMaterial is reported as structured inputIncomplete instead of throwing TypeError.
  resetEnv();
  stub.stubSetBlueprint({
    ...bp,
    performance: { ...bp.performance, ftlFuelMaterial: null },
  });
  const nullFuelEval = await createFastFormulaHoursEvaluator({
    ship: testShip,
    naturalIds: [origin, stopList[0].naturalId],
    payload: 0,
    selection: 'value',
    useGateway: false,
    stlFuel: bp.performance.stlFuelCapacity,
    ftlFuel: bp.performance.ftlFuelCapacity,
  });
  const nullFuelLeg = nullFuelEval.ok
    ? nullFuelEval.evaluateShortestLeg(origin, stopList[0].naturalId, t0)
    : nullFuelEval;
  expect(
    failures,
    'ftlFuelMaterial 为 null 时返回结构化缺项而非抛错',
    nullFuelLeg.ok === false && (nullFuelLeg.inputIncomplete?.length ?? 0) > 0,
    `ok=${nullFuelLeg.ok} missing=${JSON.stringify(nullFuelLeg.inputIncomplete)}`,
  );
});

console.log(
  summary.fail === 0
    ? `PASS ${summary.pass}/${summary.pass}`
    : `FAIL ${summary.pass}/${summary.pass + summary.fail}`,
);
process.exitCode = summary.fail === 0 ? 0 : 1;
