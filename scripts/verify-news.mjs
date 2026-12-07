// 用法：node --experimental-strip-types scripts/verify-news.mjs
// XIT NEWS 真实模块回归（news-popup.ts / parse-release-markdown.ts / news-service.ts）。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
//
// 覆盖（11 个场景）：① 首次安装（mode 未选）不弹 NEWS 且记下当前版本；
//      ② 已有用户版本变更弹一次、同版本不再弹；③ 空版本号不弹；
//      ④ Markdown 标题/列表/粗体嵌套行内代码/引用/安全链接（含成对括号 URL）解析，拒绝非 http(s) 协议链接；
//      ⑤ Releases 过滤 draft 并归一化字段；⑥ 15 分钟 TTL 缓存与并发去重、force 强制刷新；
//      ⑦ 刷新失败时回退缓存并附带错误信息，无缓存时抛错；⑧ 损坏的 localStorage 缓存被忽略并回退网络拉取；
//      ⑨ 版本升级后首次穿透旧版本缓存，且未命中当前版本（已被裁剪/未发版）时后续挂载仍命中 15 分钟 TTL；
//      ⑩ 版本新旧数值比较（支持 3/4 段版本与 v 前缀，拒绝更旧版本与非标准格式误报）；
//      ⑪ fetchImpl 同步抛错后不会滞留 inflight，后续重试可正常成功。
// 局限：fetch 与 localStorage 由用例注入，不触发真实 GitHub API 请求，也不覆盖 Vue 渲染。

import { decideNewsPopup } from '../src/features/XIT/NEWS/news-popup.ts';
import { parseReleaseMarkdown } from '../src/features/XIT/NEWS/parse-release-markdown.ts';
import {
  clearReleasesCache,
  fetchReleases,
  isNewerVersion,
  isSameVersion,
} from '../src/features/XIT/NEWS/news-service.ts';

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

const storageMap = new Map();
globalThis.localStorage = {
  getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
  setItem: (key, value) => {
    storageMap.set(key, String(value));
  },
  removeItem: key => {
    storageMap.delete(key);
  },
};

await check('弹出判定：首次安装不弹 NEWS 且记下当前版本', failures => {
  const res = decideNewsPopup('26.12.7', undefined, undefined);
  expectEqual(failures, 'shouldPopup', false, res.shouldPopup);
  expectEqual(failures, 'nextSeenVersion', '26.12.7', res.nextSeenVersion);
});

await check('弹出判定：版本更新弹一次，同版本不再弹', failures => {
  const first = decideNewsPopup('26.12.7', '26.12.6', 'FULL');
  expectEqual(failures, 'upgraded.shouldPopup', true, first.shouldPopup);
  expectEqual(failures, 'upgraded.nextSeenVersion', '26.12.7', first.nextSeenVersion);

  const second = decideNewsPopup('26.12.7', first.nextSeenVersion, 'FULL');
  expectEqual(failures, 'same.shouldPopup', false, second.shouldPopup);

  const legacyUpgrade = decideNewsPopup('26.12.7', undefined, 'BASIC');
  expectEqual(failures, 'legacyUpgrade.shouldPopup', true, legacyUpgrade.shouldPopup);
});

await check('弹出判定：空版本号不弹', failures => {
  const res = decideNewsPopup('', '26.12.6', 'FULL');
  expectEqual(failures, 'shouldPopup', false, res.shouldPopup);
  expectEqual(failures, 'nextSeenVersion', '26.12.6', res.nextSeenVersion);
});

await check('Markdown 解析：标题、列表、嵌套粗体代码、引用与链接安全过滤', failures => {
  const md = [
    '### ✨ Features',
    '',
    '- **`XIT/BURN`** 新增 [说明](https://example.com/a_(b))、[恶意1](javascript:alert(1))、[恶意2](data:text/html,hi) 与 [恶意3](vbscript:msgbox(1))',
    '- 普通条目',
    '',
    '> 提示内容',
    '',
    '---',
    '段落正文',
  ].join('\n');
  const blocks = parseReleaseMarkdown(md);
  expectEqual(failures, 'blockCount', 4, blocks.length);
  expectEqual(failures, 'block0.type', 'heading', blocks[0].type);
  expectEqual(failures, 'block1.type', 'list', blocks[1].type);
  expectEqual(failures, 'block1.items.length', 2, blocks[1].items.length);
  expectEqual(
    failures,
    'boldNestedCode',
    { type: 'bold', children: [{ type: 'code', text: 'XIT/BURN' }] },
    blocks[1].items[0][0],
  );
  const links = blocks[1].items[0].filter(x => x.type === 'link');
  expectEqual(failures, 'linkCount', 1, links.length);
  expectEqual(failures, 'safeLinkHref', 'https://example.com/a_(b)', links.at(0)?.href);
  expectEqual(failures, 'block2.type', 'quote', blocks[2].type);
  expectEqual(failures, 'block3.type', 'paragraph', blocks[3].type);
});

await check('Releases 拉取：过滤 draft 并规范版本号对比', async failures => {
  clearReleasesCache();
  storageMap.clear();
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => [
        {
          id: 1,
          tag_name: '26.12.7',
          name: '琉璃小工具 26.12.7',
          body: '### Features\n- 新增 NEWS',
          published_at: '2026-12-07T03:00:00Z',
          html_url: 'https://github.com/CMDRKilmer/RUNCN/releases/tag/26.12.7',
          draft: false,
          prerelease: false,
        },
        {
          id: 2,
          tag_name: '26.12.8-draft',
          name: '草稿',
          body: '草稿内容',
          published_at: '2026-12-08T00:00:00Z',
          html_url: 'https://github.com/CMDRKilmer/RUNCN/releases/tag/26.12.8-draft',
          draft: true,
          prerelease: false,
        },
      ],
    };
  };
  const result = await fetchReleases({ now: 1000, fetchImpl: mockFetch });
  expectEqual(failures, 'calls', 1, calls);
  expectEqual(failures, 'fromCache', false, result.fromCache);
  expectEqual(failures, 'length', 1, result.releases.length);
  expectEqual(failures, 'tag', '26.12.7', result.releases[0].tag);
  expectEqual(failures, 'isSameVersion', true, isSameVersion('v26.12.7', '26.12.7'));
});

await check('Releases 缓存：TTL 内命中缓存、并发去重、force 强刷', async failures => {
  clearReleasesCache();
  storageMap.clear();
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => [
        {
          id: 10 + calls,
          tag_name: `26.12.${calls}`,
          name: `Release ${calls}`,
          body: 'ok',
          published_at: '2026-12-07T00:00:00Z',
          html_url: 'https://github.com/CMDRKilmer/RUNCN/releases/tag/26.12.1',
          draft: false,
          prerelease: false,
        },
      ],
    };
  };

  const [r1, r2] = await Promise.all([
    fetchReleases({ now: 1000, fetchImpl: mockFetch }),
    fetchReleases({ now: 1000, fetchImpl: mockFetch }),
  ]);
  expectEqual(failures, 'concurrentCalls', 1, calls);
  expectEqual(failures, 'r1.tag', '26.12.1', r1.releases[0].tag);
  expectEqual(failures, 'r2.tag', '26.12.1', r2.releases[0].tag);

  const cached = await fetchReleases({ now: 1000 + 60_000, fetchImpl: mockFetch });
  expectEqual(failures, 'cachedCalls', 1, calls);
  expectEqual(failures, 'cached.fromCache', true, cached.fromCache);

  const forced = await fetchReleases({ force: true, now: 1000 + 120_000, fetchImpl: mockFetch });
  expectEqual(failures, 'forcedCalls', 2, calls);
  expectEqual(failures, 'forced.fromCache', false, forced.fromCache);
  expectEqual(failures, 'forced.tag', '26.12.2', forced.releases[0].tag);
});

await check('Releases 失败回退：有缓存时保留缓存并报错，无缓存时抛错', async failures => {
  clearReleasesCache();
  storageMap.clear();
  const failFetch = async () => ({
    ok: false,
    status: 403,
    statusText: 'Forbidden',
    json: async () => ({}),
  });

  let threw = false;
  try {
    await fetchReleases({ now: 1000, fetchImpl: failFetch });
  } catch {
    threw = true;
  }
  expectEqual(failures, 'noCacheThrows', true, threw);

  const okFetch = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => [
      {
        id: 99,
        tag_name: '26.12.6',
        name: '26.12.6',
        body: 'cached body',
        published_at: '2026-12-06T00:00:00Z',
        html_url: 'https://github.com/CMDRKilmer/RUNCN/releases/tag/26.12.6',
        draft: false,
        prerelease: false,
      },
    ],
  });
  await fetchReleases({ now: 1000, fetchImpl: okFetch });

  const fallback = await fetchReleases({ force: true, now: 2000, fetchImpl: failFetch });
  expectEqual(failures, 'fallback.fromCache', true, fallback.fromCache);
  expectEqual(failures, 'fallback.tag', '26.12.6', fallback.releases[0].tag);
  expectEqual(
    failures,
    'fallback.hasError',
    true,
    typeof fallback.error === 'string' && fallback.error.includes('403'),
  );
});

await check('Releases 缓存校验：损坏的 localStorage 记录视为未命中并重拉网络', async failures => {
  clearReleasesCache();
  storageMap.set('rprun.news.releases.v1', JSON.stringify({ fetchedAt: 1000, releases: [null] }));
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => [
        {
          id: 55,
          tag_name: '26.12.7',
          name: '26.12.7',
          body: 'fresh',
          published_at: '2026-12-07T00:00:00Z',
          html_url: 'https://github.com/CMDRKilmer/RUNCN/releases/tag/26.12.7',
          draft: false,
          prerelease: false,
        },
      ],
    };
  };
  const result = await fetchReleases({ now: 1500, fetchImpl: mockFetch });
  expectEqual(failures, 'calls', 1, calls);
  expectEqual(failures, 'fromCache', false, result.fromCache);
  expectEqual(failures, 'tag', '26.12.7', result.releases.at(0)?.tag);
});

await check('Releases 版本缓存：升级后刷新一次，未在列表中的版本后续仍遵守 TTL', async failures => {
  clearReleasesCache();
  storageMap.clear();
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => [
        {
          id: 70,
          tag_name: '26.12.6',
          name: '26.12.6',
          body: 'only 26.12.6 exists',
          published_at: '2026-12-06T00:00:00Z',
          html_url: 'https://github.com/CMDRKilmer/RUNCN/releases/tag/26.12.6',
          draft: false,
          prerelease: false,
        },
      ],
    };
  };

  // v26.12.6 拉取一次。
  await fetchReleases({ currentVersion: '26.12.6', now: 1000, fetchImpl: mockFetch });
  expectEqual(failures, 'initialCalls', 1, calls);

  // 升级到 26.12.7（仓库尚未发布该 tag），TTL 内应穿透刷新一次。
  const upgraded = await fetchReleases({
    currentVersion: '26.12.7',
    now: 2000,
    fetchImpl: mockFetch,
  });
  expectEqual(failures, 'upgradeCalls', 2, calls);
  expectEqual(failures, 'upgradeFromCache', false, upgraded.fromCache);

  // 同一版本 26.12.7 再次挂载（TTL 内），即使返回列表仍不含 26.12.7，也必须命中缓存。
  const secondMount = await fetchReleases({
    currentVersion: '26.12.7',
    now: 3000,
    fetchImpl: mockFetch,
  });
  expectEqual(failures, 'secondMountCalls', 2, calls);
  expectEqual(failures, 'secondMountFromCache', true, secondMount.fromCache);
});

await check('版本新旧比较：正确区分新旧与非标准格式，避免误报更新', failures => {
  expectEqual(failures, 'newerDay', true, isNewerVersion('26.12.7', '26.12.6'));
  expectEqual(failures, 'newerSuffix', true, isNewerVersion('v26.12.6.1', '26.12.6'));
  expectEqual(failures, 'olderPrunedUser', true, isNewerVersion('26.12.6', '26.9.23'));
  expectEqual(failures, 'sameVersion', false, isNewerVersion('26.12.6', '26.12.6'));
  expectEqual(failures, 'olderCandidate', false, isNewerVersion('26.12.6', '26.12.7'));
  expectEqual(failures, 'nonNumericCurrent', false, isNewerVersion('26.12.6', '26.12.6-dev'));
});

await check('Releases 同步抛错：清理 inflight 允许后续重试', async failures => {
  clearReleasesCache();
  storageMap.clear();
  const syncThrowFetch = () => {
    throw new Error('sync boom');
  };
  let threw = false;
  try {
    await fetchReleases({ now: 1000, fetchImpl: syncThrowFetch });
  } catch {
    threw = true;
  }
  expectEqual(failures, 'syncThrows', true, threw);

  const okFetch = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => [
      {
        id: 88,
        tag_name: '26.12.7',
        name: '26.12.7',
        body: 'recovered',
        published_at: '2026-12-07T00:00:00Z',
        html_url: 'https://github.com/CMDRKilmer/RUNCN/releases/tag/26.12.7',
        draft: false,
        prerelease: false,
      },
    ],
  });
  const recovered = await fetchReleases({ now: 2000, fetchImpl: okFetch });
  expectEqual(failures, 'recoveredFromCache', false, recovered.fromCache);
  expectEqual(failures, 'recoveredTag', '26.12.7', recovered.releases.at(0)?.tag);
});

const total = summary.pass + summary.fail;
console.log(`PASS ${summary.pass}/${total}`);
if (summary.fail > 0) {
  process.exit(1);
}
