// 用法：node --experimental-strip-types scripts/verify-pli-cogc-label.mjs
// PLI CoGC 中文标签格式化（真实模块 src/core/cogc-programs.ts，使用游戏原生 CoGC 结构）。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
//
// 覆盖（5 个场景）：① 活跃产业/人口项目按中文短名显示；② 仅取当前时间窗内的项目（跳过过期、未开始、type=null）；
//      ③ ON_STRIKE 显示「罢工」；④ PLANNED / null / 过期显示「未激活」；
//      ⑤ 未知项目类型依次回退 i18n 短名、全名与原枚举。
// 局限：不触发真实 socket 请求，也不覆盖 PLI DOM 挂载与 cogcsStore。
import { formatPliCogcLabel } from '../src/core/cogc-programs.ts';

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
          type: 'ADVERTISING_MANUFACTURING',
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
        },
      ],
    },
    NOW,
  );
  const pio = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [
        {
          type: 'WORKFORCE_PIONEERS',
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
        },
      ],
    },
    NOW,
  );
  expectEqual(failures, '产业项目', '全球商业商会（制造）', mfg);
  expectEqual(failures, '人口项目', '全球商业商会（先驱者）', pio);
});

await check('时间窗筛选：跳过已过期、未开始和空类型项目', failures => {
  const label = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [
        {
          type: 'ADVERTISING_AGRICULTURE',
          start: { timestamp: NOW - 5000 },
          end: { timestamp: NOW - 1000 },
        },
        {
          type: null,
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
        },
        {
          type: 'ADVERTISING_CHEMISTRY',
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
        },
        {
          type: 'ADVERTISING_METALLURGY',
          start: { timestamp: NOW + 1000 },
          end: { timestamp: NOW + 5000 },
        },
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
          type: 'ADVERTISING_MANUFACTURING',
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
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
          type: 'ADVERTISING_MANUFACTURING',
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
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
        {
          type: 'ADVERTISING_MANUFACTURING',
          start: { timestamp: NOW - 5000 },
          end: { timestamp: NOW },
        },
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
      programs: [
        {
          type: 'FUTURE_SHORT',
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
        },
      ],
    },
    NOW,
    lookup,
  );
  const fullFallback = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [
        {
          type: 'FUTURE_FULL',
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
        },
      ],
    },
    NOW,
    lookup,
  );
  const rawFallback = formatPliCogcLabel(
    {
      status: 'ACTIVE',
      programs: [
        {
          type: 'UNKNOWN_TYPE',
          start: { timestamp: NOW - 1000 },
          end: { timestamp: NOW + 1000 },
        },
      ],
    },
    NOW,
    lookup,
  );
  expectEqual(failures, 'i18n 短名', '全球商业商会（未来短名）', shortFallback);
  expectEqual(failures, 'i18n 全名', '全球商业商会（未来全名）', fullFallback);
  expectEqual(failures, '原枚举', '全球商业商会（UNKNOWN_TYPE）', rawFallback);
});

console.log(`PASS ${summary.pass}/${summary.pass + summary.fail}`);
if (summary.fail > 0) {
  process.exitCode = 1;
}
