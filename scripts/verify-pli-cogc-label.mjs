// 用法：node --experimental-strip-types scripts/verify-pli-cogc-label.mjs
// PLI CoGC 中文标签格式化与 FIO 按星查询（真实模块 src/core/cogc-programs.ts 与 src/infrastructure/fio/planet-cogc.ts）。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
//
// 覆盖（7 个场景）：① 活跃产业/人口项目按中文短名显示；② 仅取当前时间窗内的项目；
//      ③ ON_STRIKE 显示「罢工」；④ PLANNED / null / 过期显示「未激活」；
//      ⑤ 未知项目类型依次回退 i18n 短名、全名与原枚举；⑥ fetchPlanetCogc 按原样 ID 缓存、
//      并发合并及失败不缓存；⑦ 畸形响应（COGCPrograms 含 null、非字符串状态等）拒绝缓存且可重试恢复。
// 局限：不触发真实 FIO 网络请求（fetch 由用例注入），也不覆盖 PLI DOM 挂载。
import { formatPliCogcLabel } from '../src/core/cogc-programs.ts';
import { fetchPlanetCogc } from '../src/infrastructure/fio/planet-cogc.ts';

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

function expectEqual(failures, label, expected, actual) {
  const e = JSON.stringify(expected);
  const a = JSON.stringify(actual);
  if (e !== a) {
    failures.push(`${label} expected=${e} actual=${a}`);
  }
}

const NOW = 1_700_000_000_000;

await check('活跃项目：产业与人口均显示中文短名', failures => {
  const mfg = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [
        {
          ProgramType: 'ADVERTISING_MANUFACTURING',
          StartEpochMs: NOW - 1000,
          EndEpochMs: NOW + 1000,
        },
      ],
    },
    NOW,
  );
  const pio = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [
        { ProgramType: 'WORKFORCE_PIONEERS', StartEpochMs: NOW - 1000, EndEpochMs: NOW + 1000 },
      ],
    },
    NOW,
  );
  expectEqual(failures, '产业项目', '全球商业商会（制造）', mfg);
  expectEqual(failures, '人口项目', '全球商业商会（先驱者）', pio);
});

await check('时间窗筛选：跳过已过期和未开始项目', failures => {
  const label = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [
        {
          ProgramType: 'ADVERTISING_AGRICULTURE',
          StartEpochMs: NOW - 5000,
          EndEpochMs: NOW - 1000,
        },
        { ProgramType: 'ADVERTISING_CHEMISTRY', StartEpochMs: NOW - 1000, EndEpochMs: NOW + 1000 },
        { ProgramType: 'ADVERTISING_METALLURGY', StartEpochMs: NOW + 1000, EndEpochMs: NOW + 5000 },
      ],
    },
    NOW,
  );
  expectEqual(failures, '当前生效项目', '全球商业商会（化工）', label);
});

await check('罢工状态：显示「全球商业商会（罢工）」', failures => {
  const label = formatPliCogcLabel(
    {
      status: 'ON_STRIKE',
      programs: [
        {
          ProgramType: 'ADVERTISING_MANUFACTURING',
          StartEpochMs: NOW - 1000,
          EndEpochMs: NOW + 1000,
        },
      ],
    },
    NOW,
  );
  expectEqual(failures, '罢工文案', '全球商业商会（罢工）', label);
});

await check('未激活状态：PLANNED / null / 无生效时间窗均显示未激活', failures => {
  const planned = formatPliCogcLabel(
    {
      status: 'PLANNED',
      programs: [
        {
          ProgramType: 'ADVERTISING_MANUFACTURING',
          StartEpochMs: NOW - 1000,
          EndEpochMs: NOW + 1000,
        },
      ],
    },
    NOW,
  );
  const empty = formatPliCogcLabel({ status: null, programs: [] }, NOW);
  const expired = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [
        { ProgramType: 'ADVERTISING_MANUFACTURING', StartEpochMs: NOW - 5000, EndEpochMs: NOW },
      ],
    },
    NOW,
  );
  expectEqual(failures, 'PLANNED', '全球商业商会（未激活）', planned);
  expectEqual(failures, 'null', '全球商业商会（未激活）', empty);
  expectEqual(failures, '已过期（右开区间）', '全球商业商会（未激活）', expired);
});

await check('未知项目回退：优先 i18n 短名，其次全名，最后原枚举', failures => {
  const i18n = {
    'CoGCProgram.FUTURE_SHORT_SHORT': '未来短名',
    'CoGCProgram.FUTURE_FULL': '未来全名',
  };
  const lookup = key => i18n[key];
  const shortFallback = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [{ ProgramType: 'FUTURE_SHORT', StartEpochMs: NOW - 1000, EndEpochMs: NOW + 1000 }],
    },
    NOW,
    lookup,
  );
  const fullFallback = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [{ ProgramType: 'FUTURE_FULL', StartEpochMs: NOW - 1000, EndEpochMs: NOW + 1000 }],
    },
    NOW,
    lookup,
  );
  const rawFallback = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [{ ProgramType: 'UNKNOWN_TYPE', StartEpochMs: NOW - 1000, EndEpochMs: NOW + 1000 }],
    },
    NOW,
    lookup,
  );
  expectEqual(failures, 'i18n 短名', '全球商业商会（未来短名）', shortFallback);
  expectEqual(failures, 'i18n 全名', '全球商业商会（未来全名）', fullFallback);
  expectEqual(failures, '原枚举', '全球商业商会（UNKNOWN_TYPE）', rawFallback);
});

await check('fetchPlanetCogc：原样 ID 缓存、并发合并、失败不缓存', async failures => {
  let calls = 0;
  let mode = 'ok';
  globalThis.fetch = async () => {
    calls++;
    await Promise.resolve();
    if (mode === '204') {
      return { ok: true, status: 204, json: async () => ({}) };
    }
    if (mode === '500') {
      return { ok: false, status: 500, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        COGCProgramStatus: 'ACTIVE',
        COGCPrograms: [
          {
            ProgramType: 'ADVERTISING_METALLURGY',
            StartEpochMs: NOW - 1000,
            EndEpochMs: NOW + 1000,
          },
        ],
      }),
    };
  };

  const [a, b] = await Promise.all([fetchPlanetCogc('ZV-759a'), fetchPlanetCogc(' ZV-759a ')]);
  const c = await fetchPlanetCogc('ZV-759a');
  expectEqual(failures, '并发+缓存总请求次数', 1, calls);
  expectEqual(failures, '返回状态一致', 'ACTIVE', a?.status);
  expectEqual(failures, '并发结果一致', a, b);
  expectEqual(failures, '缓存命中一致', a, c);

  // 不同大小写按原样独立键控，避免错误大小写串污染正确 ID 的缓存。
  await fetchPlanetCogc('zv-759a');
  expectEqual(failures, '不同大小写独立请求', 2, calls);

  mode = '204';
  const missing = await fetchPlanetCogc('OT-580b');
  expectEqual(failures, '204 返回 undefined', undefined, missing);

  mode = '500';
  const failed = await fetchPlanetCogc('OT-580b');
  expectEqual(failures, '500 返回 undefined', undefined, failed);

  mode = 'ok';
  const recovered = await fetchPlanetCogc('OT-580b');
  expectEqual(failures, '失败后重试可恢复', 'ACTIVE', recovered?.status);
  expectEqual(failures, '重试后总请求次数', 5, calls);
});

await check('fetchPlanetCogc：畸形响应返回 undefined 且不写入缓存', async failures => {
  let calls = 0;
  let payload = { COGCProgramStatus: 'ACTIVE', COGCPrograms: [null] };
  globalThis.fetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      json: async () => payload,
    };
  };

  const nullItem = await fetchPlanetCogc('UV-351a');
  expectEqual(failures, 'COGCPrograms 含 null 拒绝', undefined, nullItem);

  payload = { COGCProgramStatus: 123, COGCPrograms: [] };
  const badStatus = await fetchPlanetCogc('UV-351a');
  expectEqual(failures, '非字符串状态拒绝', undefined, badStatus);

  payload = { COGCPrograms: [] };
  const missingStatus = await fetchPlanetCogc('UV-351a');
  expectEqual(failures, '缺失状态拒绝', undefined, missingStatus);

  payload = {
    COGCProgramStatus: 'ACTIVE',
    COGCPrograms: [
      { ProgramType: 'ADVERTISING_AGRICULTURE', StartEpochMs: NOW - 1000, EndEpochMs: NOW + 1000 },
    ],
  };
  const valid = await fetchPlanetCogc('UV-351a');
  expectEqual(
    failures,
    '恢复后返回有效数据',
    '全球商业商会（农业）',
    formatPliCogcLabel(valid, NOW),
  );
  expectEqual(failures, '畸形响应均未缓存，共请求 4 次', 4, calls);
});

console.log(`PASS ${summary.pass}/${summary.pass + summary.fail}`);
if (summary.fail > 0) {
  process.exitCode = 1;
}
