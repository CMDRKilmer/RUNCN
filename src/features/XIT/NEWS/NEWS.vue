<script setup lang="ts">
import ActionBar from '@src/components/ActionBar.vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunButton from '@src/components/PrunButton.vue';
import InlineMarkdown from './InlineMarkdown.vue';
import {
  fetchReleases,
  getCachedReleases,
  isNewerVersion,
  isSameVersion,
  normalizeTag,
  ReleaseNote,
} from './news-service';
import { MarkdownBlock, parseReleaseMarkdown } from './parse-release-markdown';
import { ddmmyyyy } from '@src/utils/format';

interface RenderedRelease extends ReleaseNote {
  blocks: MarkdownBlock[];
  isCurrent: boolean;
  isLatest: boolean;
  dateLabel: string;
}

const currentVersion = config.version;
const loading = ref(false);
const errorMessage = ref<string | undefined>(undefined);
const rawReleases = ref<ReleaseNote[]>(getCachedReleases()?.releases ?? []);
const expandedIds = ref<Set<number>>(new Set());
const hasInitializedExpand = ref(false);

function formatDate(iso: string) {
  if (iso.length === 0) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 10);
  }
  return ddmmyyyy(date);
}

const releases = computed<RenderedRelease[]>(() =>
  rawReleases.value.map((release, index) => ({
    ...release,
    blocks: parseReleaseMarkdown(release.body),
    isCurrent: isSameVersion(release.tag, currentVersion),
    isLatest: index === 0,
    dateLabel: formatDate(release.publishedAt),
  })),
);

const latestRelease = computed(() => releases.value.at(0));

const hasNewerRelease = computed(() => {
  const latest = latestRelease.value;
  if (latest === undefined) {
    return false;
  }
  return isNewerVersion(latest.tag, currentVersion);
});

function initExpandedState(list: ReleaseNote[]) {
  if (hasInitializedExpand.value) {
    return;
  }
  const current = list.find(x => isSameVersion(x.tag, currentVersion));
  const latest = list.at(0);
  const targets = [current, latest].filter((x): x is ReleaseNote => x !== undefined);
  if (targets.length > 0) {
    expandedIds.value = new Set(targets.map(x => x.id));
    hasInitializedExpand.value = true;
  }
}

function toggleRelease(id: number) {
  const next = new Set(expandedIds.value);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  expandedIds.value = next;
}

async function load(force = false) {
  loading.value = true;
  errorMessage.value = undefined;
  try {
    const result = await fetchReleases({ force, currentVersion });
    rawReleases.value = result.releases;
    initExpandedState(result.releases);
    if (result.error !== undefined) {
      errorMessage.value = `刷新失败（${result.error}），当前显示缓存内容。`;
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    errorMessage.value = `无法获取仓库发布内容：${detail}`;
    initExpandedState(rawReleases.value);
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void load(false);
});
</script>

<template>
  <div :class="$style.root">
    <ActionBar>
      <div :class="$style.versionInfo">
        <span>当前版本：v{{ normalizeTag(currentVersion) }}</span>
        <span v-if="hasNewerRelease && latestRelease !== undefined" :class="$style.updateHint">
          最新 v{{ normalizeTag(latestRelease.tag) }}
        </span>
      </div>
      <PrunButton primary :disabled="loading" @click="load(true)">
        {{ loading ? '刷新中…' : '刷新' }}
      </PrunButton>
    </ActionBar>

    <div v-if="errorMessage !== undefined" :class="$style.errorBanner">
      <span>{{ errorMessage }}</span>
    </div>

    <div v-if="loading && releases.length === 0" :class="$style.loadingBox">
      <LoadingSpinner />
      <div :class="$style.loadingText">正在加载仓库发布内容…</div>
    </div>

    <div v-else-if="releases.length === 0" :class="$style.emptyBox">
      <div>暂无可显示的发布记录。</div>
      <PrunButton primary @click="load(true)">重试</PrunButton>
    </div>

    <div v-else :class="$style.list">
      <section v-for="release in releases" :key="release.id" :class="$style.card">
        <div :class="$style.cardHeader">
          <button
            type="button"
            :class="$style.headerToggle"
            :aria-expanded="expandedIds.has(release.id)"
            @click="toggleRelease(release.id)">
            <span :class="$style.headerLeft">
              <span :class="$style.arrow">{{ expandedIds.has(release.id) ? '▼' : '▶' }}</span>
              <span :class="$style.tag">v{{ normalizeTag(release.tag) }}</span>
              <span v-if="release.isCurrent" :class="[$style.badge, $style.badgeCurrent]">
                当前
              </span>
              <span v-if="release.isLatest" :class="[$style.badge, $style.badgeLatest]">最新</span>
              <span v-if="release.prerelease" :class="[$style.badge, $style.badgePre]">预发布</span>
            </span>
            <span v-if="release.dateLabel.length > 0" :class="$style.date">
              {{ release.dateLabel }}
            </span>
          </button>
        </div>

        <div v-if="expandedIds.has(release.id)" :class="$style.cardBody">
          <div v-if="release.blocks.length === 0" :class="$style.emptyBody">
            该版本未填写更新说明。
          </div>
          <template v-for="(block, bIdx) in release.blocks" :key="bIdx">
            <div v-if="block.type === 'heading'" :class="$style.mdHeading">
              <InlineMarkdown :nodes="block.inlines" />
            </div>
            <ul v-else-if="block.type === 'list'" :class="$style.mdList">
              <li v-for="(item, iIdx) in block.items" :key="iIdx" :class="$style.mdListItem">
                <InlineMarkdown :nodes="item" />
              </li>
            </ul>
            <blockquote v-else-if="block.type === 'quote'" :class="$style.mdQuote">
              <InlineMarkdown :nodes="block.inlines" />
            </blockquote>
            <p v-else :class="$style.mdParagraph">
              <InlineMarkdown :nodes="block.inlines" />
            </p>
          </template>
        </div>
      </section>
    </div>
  </div>
</template>

<style module>
.root {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-bottom: 12px;
  color: var(--rp-skin-ink, #e2e6ea);
  font-size: calc(11px + 1px * var(--rp-font-enlargement));
}

.versionInfo {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  padding: 0 4px;
}

.updateHint {
  color: var(--rp-skin-warning, #f0ad4e);
  font-size: 0.92em;
}

.errorBanner {
  padding: 6px 10px;
  border-left: 3px solid var(--rp-skin-warning, #f0ad4e);
  background-color: rgba(240, 173, 78, 0.14);
  color: var(--rp-skin-warning, #f5c06f);
  font-size: 0.95em;
}

.loadingBox,
.emptyBox {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 28px 12px;
  color: var(--rp-skin-muted, #b8c2cc);
}

.loadingText {
  font-size: 0.95em;
}

.list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 6px;
}

.card {
  border: 1px solid var(--rp-skin-border, rgba(255, 255, 255, 0.16));
  background-color: var(--rp-skin-panel, rgba(255, 255, 255, 0.04));
}

.cardHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  background-color: var(--rp-skin-panel-strong, rgba(255, 255, 255, 0.08));
}

.cardHeader:hover {
  background-color: var(--rp-skin-hover, rgba(255, 255, 255, 0.13));
}

.headerToggle {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border: 0;
  background: transparent;
  color: var(--rp-skin-ink, #eef2f6);
  font: inherit;
  text-align: left;
  cursor: pointer;
  user-select: none;
}

.headerToggle:focus-visible {
  outline: 1px solid #3fa2de;
  outline-offset: -1px;
}

.headerLeft {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.arrow {
  font-size: 0.78em;
  color: var(--rp-skin-muted, #aeb8c2);
  width: 12px;
  text-align: center;
}

.tag {
  font-weight: 700;
}

.badge {
  font-size: 0.82em;
  padding: 1px 5px;
  border-radius: 2px;
  font-weight: 600;
}

.badgeCurrent {
  background-color: rgba(92, 184, 92, 0.22);
  color: #6cd46c;
}

.badgeLatest {
  background-color: rgba(63, 162, 222, 0.22);
  color: #5cbcf5;
}

.badgePre {
  background-color: rgba(240, 173, 78, 0.22);
  color: #f5be6b;
}

.date {
  font-size: 0.9em;
  color: var(--rp-skin-muted, #aeb8c2);
}

.cardBody {
  padding: 8px 12px 10px;
  border-top: 1px solid var(--rp-skin-border, rgba(255, 255, 255, 0.12));
  color: var(--rp-skin-ink, #dfe5eb);
  line-height: 1.6;
}

.emptyBody {
  color: var(--rp-skin-muted, #aeb8c2);
  font-style: italic;
}

.mdHeading {
  font-weight: 700;
  color: var(--rp-skin-ink, #f2f5f8);
  margin: 8px 0 4px;
  padding-bottom: 2px;
  border-bottom: 1px solid var(--rp-skin-border, rgba(255, 255, 255, 0.16));
}

.mdHeading:first-child {
  margin-top: 0;
}

.mdList {
  margin: 4px 0 6px;
  padding-left: 18px;
}

.mdListItem {
  margin: 3px 0;
  overflow-wrap: anywhere;
}

.mdQuote {
  margin: 4px 0 6px;
  padding: 4px 8px;
  border-left: 2px solid var(--rp-skin-border-strong, rgba(255, 255, 255, 0.35));
  color: var(--rp-skin-muted, #c4cdd6);
}

.mdParagraph {
  margin: 4px 0 6px;
  overflow-wrap: anywhere;
}
</style>
