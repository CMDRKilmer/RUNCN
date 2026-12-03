// 用法：node --experimental-strip-types scripts/verify-psearch-jumps.mjs
// 行星搜索跃迁距离与自选起点解析回归（真实模块 src/features/XIT/PSEARCH/psearch-jumps.ts）。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
//
// 覆盖：
//   1. 星图未加载时 jumpsToSystem / jumpsFor 返回 undefined；
//   2. 任意自选星系单源 BFS（同星系 0 跳、多跳、不可达返回 undefined）；
//   3. 网关新增使 routesStore.version 递增后，缓存失效并算出更短跳数；
//   4. 真实 public/json/star-connections.json 上四个交易所与自选起点跳数；
//   5. resolveJumpOrigin 解析交易所、星球 ID、星球名、星系 ID、星系名、无索引行星 ID 与非法输入。
// 局限：routesStore 由替身注入，不含 Vue 响应式与 PSEARCH.vue 模板渲染。
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register('./lib/psearch-jumps-loader.mjs', import.meta.url);

const stub = await import('./lib/psearch-jumps-stub.mjs');
const { jumpsFor, jumpsToSystem, resolveJumpOrigin } =
  await import('../src/features/XIT/PSEARCH/psearch-jumps.ts');

const starConnections = JSON.parse(
  readFileSync(new URL('../public/json/star-connections.json', import.meta.url), 'utf8'),
);

const summary = { pass: 0, fail: 0 };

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

check('星图未加载时返回 undefined', failures => {
  stub.stubReset();
  expectEqual(failures, 'jumpsToSystem', undefined, jumpsToSystem('ZV-307a', 'ZV-307'));
  expectEqual(failures, 'jumpsFor', undefined, jumpsFor('ZV-307a'));
});

check('任意起点单源 BFS（0 跳 / 多跳 / 不可达）', failures => {
  stub.stubLoadGraph({
    'AA-001': ['AA-002'],
    'AA-002': ['AA-001', 'AA-003'],
    'AA-003': ['AA-002'],
    'ZZ-999': ['ZZ-998'],
  });
  expectEqual(failures, '同星系 0 跳', 0, jumpsToSystem('AA-001b', 'AA-001'));
  expectEqual(failures, '1 跳', 1, jumpsToSystem('AA-002a', 'AA-001'));
  expectEqual(failures, '2 跳', 2, jumpsToSystem('AA-003c', 'AA-001'));
  expectEqual(failures, '断链不可达', undefined, jumpsToSystem('ZZ-999a', 'AA-001'));
  expectEqual(failures, '未知起点', undefined, jumpsToSystem('AA-001b', 'NO-000'));
});

check('航线版本变化后缓存失效（新增网关缩短路径）', failures => {
  stub.stubLoadGraph({
    'ZV-307': ['BB-001'],
    'BB-001': ['ZV-307', 'UV-351'],
    'UV-351': ['BB-001', 'VH-331'],
    'VH-331': ['UV-351', 'OT-580'],
    'OT-580': ['VH-331'],
  });
  expectEqual(failures, '加网关前 ZV→OT', 4, jumpsToSystem('OT-580b', 'ZV-307'));
  expectEqual(failures, '加网关前 jumpsFor.NC1', 4, jumpsFor('ZV-307a')?.NC1);
  stub.stubAddEdge('ZV-307', 'OT-580');
  expectEqual(failures, '加网关后 ZV→OT', 1, jumpsToSystem('OT-580b', 'ZV-307'));
  expectEqual(failures, '加网关后 jumpsFor.NC1', 1, jumpsFor('ZV-307a')?.NC1);
});

check('真实星图数据：交易所与自选星系跳数一致', failures => {
  stub.stubLoadGraph(starConnections);
  expectEqual(failures, 'ZV-307a 到 AI1 自身', 0, jumpsFor('ZV-307a')?.AI1);
  expectEqual(failures, 'ZV-307a 到 ZV-307', 0, jumpsToSystem('ZV-307a', 'ZV-307'));
  expectEqual(failures, 'UV-351a 到 KW-020', 1, jumpsToSystem('UV-351a', 'KW-020'));
  expectEqual(
    failures,
    'PG-899b 到各 CX 对称',
    jumpsToSystem('PG-899b', 'UV-351'),
    jumpsFor('PG-899b')?.CI1,
  );
});

check('resolveJumpOrigin 各类输入解析', failures => {
  stub.stubLoadGraph(starConnections);
  const planets = [
    { id: 'UV-351a', name: 'Promitor' },
    { id: 'PG-899b', name: 'Katoa' },
    { id: 'OT-580b', name: 'Montem' },
  ];
  const stars = [{ id: 'ZV-307', name: 'Antares' }];

  expectEqual(
    failures,
    '交易所代号',
    { system: 'ZV-307', label: 'AI1' },
    resolveJumpOrigin('ai1', planets, stars),
  );
  expectEqual(
    failures,
    '星球 ID',
    { system: 'PG-899', label: 'PG-899b' },
    resolveJumpOrigin('pg-899b', planets, stars),
  );
  expectEqual(
    failures,
    '星球名',
    { system: 'UV-351', label: 'UV-351a' },
    resolveJumpOrigin('promitor', planets, stars),
  );
  expectEqual(
    failures,
    '星系 ID',
    { system: 'VH-331', label: 'VH-331' },
    resolveJumpOrigin('vh-331', planets, stars),
  );
  expectEqual(
    failures,
    '星系名',
    { system: 'ZV-307', label: 'ZV-307' },
    resolveJumpOrigin('Antares', planets, stars),
  );
  expectEqual(
    failures,
    '无索引但星图存在的星球 ID',
    { system: 'VH-331', label: 'VH-331a' },
    resolveJumpOrigin('VH-331a', [], []),
  );
  expectEqual(failures, '空输入', undefined, resolveJumpOrigin('   ', planets, stars));
  expectEqual(failures, '非法输入', undefined, resolveJumpOrigin('UNKNOWN-999', planets, stars));
});

console.log(`PASS ${summary.pass}/${summary.pass + summary.fail}`);
process.exit(summary.fail === 0 ? 0 : 1);
