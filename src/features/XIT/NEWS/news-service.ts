export const REPO_RELEASES_API_URL =
  'https://api.github.com/repos/CMDRKilmer/RUNCN/releases?per_page=100';
export const REPO_RELEASES_PAGE_URL = 'https://github.com/CMDRKilmer/RUNCN/releases';

const CACHE_KEY = 'rprun.news.releases.v1';
const CACHE_TTL_MS = 15 * 60 * 1000;

export interface ReleaseNote {
  id: number;
  tag: string;
  title: string;
  body: string;
  publishedAt: string;
  url: string;
  prerelease: boolean;
}

export interface ReleasesFetchResult {
  releases: ReleaseNote[];
  fetchedAt: number;
  fromCache: boolean;
  error?: string;
}

interface RawGitHubRelease {
  id?: unknown;
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  published_at?: unknown;
  created_at?: unknown;
  html_url?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

interface CachedReleases {
  fetchedAt: number;
  fetchedForVersion?: string;
  releases: ReleaseNote[];
}

let memoryCache: CachedReleases | undefined;
let inflight: Promise<ReleasesFetchResult> | undefined;

export function normalizeTag(tag: string) {
  return tag.trim().replace(/^v/i, '');
}

export function isSameVersion(a: string, b: string) {
  return normalizeTag(a) === normalizeTag(b);
}

function parseVersionParts(version: string): number[] | undefined {
  const normalized = normalizeTag(version);
  if (!/^\d+(?:\.\d+)*$/.test(normalized)) {
    return undefined;
  }
  return normalized.split('.').map(x => Number(x));
}

// 仅当两个版本号均为纯数字点分格式且 candidate 严格大于 current 时返回 true。
// 避免本地开发版或非标准格式版本号把更旧的 GitHub Release 误判为“最新”。
export function isNewerVersion(candidate: string, current: string): boolean {
  const candParts = parseVersionParts(candidate);
  const currParts = parseVersionParts(current);
  if (candParts === undefined || currParts === undefined) {
    return false;
  }
  const len = Math.max(candParts.length, currParts.length);
  for (let i = 0; i < len; i++) {
    const a = candParts.at(i) ?? 0;
    const b = currParts.at(i) ?? 0;
    if (a !== b) {
      return a > b;
    }
  }
  return false;
}

function parseRawReleases(data: unknown): ReleaseNote[] {
  if (!Array.isArray(data)) {
    throw new Error('GitHub Releases 响应格式异常');
  }
  const releases: ReleaseNote[] = [];
  for (const item of data as RawGitHubRelease[]) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    if (item.draft === true) {
      continue;
    }
    const tag = typeof item.tag_name === 'string' ? item.tag_name.trim() : '';
    if (tag.length === 0) {
      continue;
    }
    const id = typeof item.id === 'number' ? item.id : releases.length + 1;
    const rawName = typeof item.name === 'string' ? item.name.trim() : '';
    const title = rawName.length > 0 ? rawName : tag;
    const body = typeof item.body === 'string' ? item.body : '';
    const publishedAt =
      typeof item.published_at === 'string' && item.published_at.length > 0
        ? item.published_at
        : typeof item.created_at === 'string'
          ? item.created_at
          : '';
    const url =
      typeof item.html_url === 'string' && /^https?:\/\//i.test(item.html_url)
        ? item.html_url
        : REPO_RELEASES_PAGE_URL;
    releases.push({
      id,
      tag,
      title,
      body,
      publishedAt,
      url,
      prerelease: item.prerelease === true,
    });
  }
  return releases;
}

function isValidReleaseNote(item: unknown): item is ReleaseNote {
  if (item === null || typeof item !== 'object') {
    return false;
  }
  const candidate = item as Record<string, unknown>;
  return (
    typeof candidate.id === 'number' &&
    Number.isFinite(candidate.id) &&
    typeof candidate.tag === 'string' &&
    candidate.tag.length > 0 &&
    typeof candidate.title === 'string' &&
    typeof candidate.body === 'string' &&
    typeof candidate.publishedAt === 'string' &&
    typeof candidate.url === 'string' &&
    /^https?:\/\//i.test(candidate.url) &&
    typeof candidate.prerelease === 'boolean'
  );
}

function readStorageCache(): CachedReleases | undefined {
  try {
    if (typeof localStorage === 'undefined') {
      return undefined;
    }
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw === null) {
      return undefined;
    }
    const parsed = JSON.parse(raw) as Partial<CachedReleases>;
    if (
      typeof parsed.fetchedAt !== 'number' ||
      !Number.isFinite(parsed.fetchedAt) ||
      (parsed.fetchedForVersion !== undefined && typeof parsed.fetchedForVersion !== 'string') ||
      !Array.isArray(parsed.releases) ||
      !parsed.releases.every(isValidReleaseNote)
    ) {
      return undefined;
    }
    return {
      fetchedAt: parsed.fetchedAt,
      fetchedForVersion: parsed.fetchedForVersion,
      releases: parsed.releases,
    };
  } catch {
    return undefined;
  }
}

function writeStorageCache(cache: CachedReleases) {
  try {
    if (typeof localStorage === 'undefined') {
      return;
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // 忽略配额或隐私模式存储错误。
  }
}

export function getCachedReleases(): CachedReleases | undefined {
  if (memoryCache !== undefined) {
    return memoryCache;
  }
  const stored = readStorageCache();
  if (stored !== undefined) {
    memoryCache = stored;
  }
  return memoryCache;
}

export function clearReleasesCache() {
  memoryCache = undefined;
  inflight = undefined;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(CACHE_KEY);
    }
  } catch {
    // 忽略清理异常。
  }
}

function cacheCoversVersion(cache: CachedReleases, currentVersion: string | undefined) {
  if (currentVersion === undefined || currentVersion.length === 0) {
    return true;
  }
  if (
    cache.fetchedForVersion !== undefined &&
    isSameVersion(cache.fetchedForVersion, currentVersion)
  ) {
    return true;
  }
  return cache.releases.some(x => isSameVersion(x.tag, currentVersion));
}

export async function fetchReleases(options?: {
  force?: boolean;
  currentVersion?: string;
  now?: number;
  fetchImpl?: typeof fetch;
}): Promise<ReleasesFetchResult> {
  const force = options?.force === true;
  const currentVersion = options?.currentVersion;
  const now = options?.now ?? Date.now();
  const cached = getCachedReleases();

  if (
    !force &&
    cached !== undefined &&
    now - cached.fetchedAt < CACHE_TTL_MS &&
    cacheCoversVersion(cached, currentVersion)
  ) {
    return {
      releases: cached.releases,
      fetchedAt: cached.fetchedAt,
      fromCache: true,
    };
  }

  if (inflight !== undefined) {
    return inflight;
  }

  const doFetch = options?.fetchImpl ?? fetch;
  // 先登记 inflight，再在微任务中调用 doFetch，避免同步抛错先触发 finally 导致失败任务滞留。
  const task: Promise<ReleasesFetchResult> = Promise.resolve()
    .then(async (): Promise<ReleasesFetchResult> => {
      try {
        const response = await doFetch(REPO_RELEASES_API_URL, {
          headers: {
            Accept: 'application/vnd.github+json',
          },
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
        }
        const data: unknown = await response.json();
        const releases = parseRawReleases(data);
        const nextCache: CachedReleases = {
          fetchedAt: now,
          fetchedForVersion: currentVersion,
          releases,
        };
        memoryCache = nextCache;
        writeStorageCache(nextCache);
        return {
          releases,
          fetchedAt: now,
          fromCache: false,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (cached !== undefined) {
          return {
            releases: cached.releases,
            fetchedAt: cached.fetchedAt,
            fromCache: true,
            error: message,
          };
        }
        throw err instanceof Error ? err : new Error(message);
      }
    })
    .finally(() => {
      if (inflight === task) {
        inflight = undefined;
      }
    });

  inflight = task;
  return task;
}
