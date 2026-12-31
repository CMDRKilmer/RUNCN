<script setup lang="ts">
import { objectId } from '@src/utils/object-id';
import { LogTag } from '@src/features/XIT/ACT/runner/logger';
import { useTile } from '@src/hooks/use-tile';
import { getLiveTileId, isValidTileId } from '@src/infrastructure/prun-ui/attributes';
import { setBufferSize } from '@src/infrastructure/prun-ui/buffers';

const {
  messages,
  scrolling,
  nowrap = false,
} = defineProps<{
  messages: { tag: LogTag; message: string }[];
  scrolling: boolean;
  nowrap?: boolean;
}>();

const $style = useCssModule();

const logElement = useTemplateRef('log');
const tile = useTile();

watch(
  () => messages,
  () => {
    if (messages.length === 0 || !scrolling) {
      return;
    }
    if (logElement.value) {
      nextTick(() =>
        logElement.value?.scrollTo({ top: logElement.value.scrollHeight, behavior: 'smooth' }),
      );
    }
  },
  { deep: true },
);

function getTagClass(tag: LogTag) {
  switch (tag) {
    case 'ACTION':
    case 'SUCCESS':
      return $style.success;
    case 'WARNING':
    case 'SKIP':
      return $style.warning;
    case 'ERROR':
    case 'CANCEL':
      return $style.failure;
    case 'SUMMARY':
      return $style.summary;
  }
  return undefined;
}

// 将日志消息拆分为文本段；超过 10% 的涨跌幅百分比以红/绿色显示。
const deviationRegex = /([+-])([\d.]+)%/g;
const deviationThresholdPct = 10;

function parseMessage(message: string) {
  const segments: { text: string; class?: string }[] = [];
  let lastIndex = 0;
  for (const match of message.matchAll(deviationRegex)) {
    const start = match.index ?? 0;
    const sign = match[1];
    const value = parseFloat(match[2]);
    if (Number.isNaN(value) || Math.abs(value) <= deviationThresholdPct) {
      continue;
    }
    if (start > lastIndex) {
      segments.push({ text: message.slice(lastIndex, start) });
    }
    const deviationClass = sign === '+' ? $style.priceHigh : $style.priceLow;
    segments.push({
      text: `${sign}${match[2]}%`,
      class: `${$style.deviation} ${deviationClass}`,
    });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < message.length) {
    segments.push({ text: message.slice(lastIndex) });
  }
  return segments;
}

const parsedMessages = computed(() => messages.map(m => parseMessage(m.message)));

/**
 * 按预览日志的自然尺寸调整所在窗口。
 *
 * 预览行已由 nowrap 保持单行；这里只按需要放大，不缩窄玩家手动调过的尺寸。
 * 拆分窗口里 ACT 只是其中一个 pane，因此按 pane 与窗口 body 的宽度比重算。
 */
async function fitWindow() {
  if (!logElement.value) {
    return;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    // 不用 requestAnimationFrame：标签页在后台时它会被暂停，预览后就不会缩放。
    await new Promise<void>(resolve => setTimeout(resolve, 30));
    const log = logElement.value;
    if (!log?.isConnected || log.clientWidth === 0) {
      return;
    }
    const windowEl = tile.frame.closest<HTMLElement>(`.${C.Window.window}`);
    const body = windowEl?.querySelector<HTMLElement>(`.${C.Window.body}`);
    const id = getLiveTileId(tile.frame);
    if (!windowEl || !body || !isValidTileId(id)) {
      return;
    }
    const rows = Array.from(log.children) as HTMLElement[];
    if (rows.length === 0) {
      return;
    }
    const frameWidth = tile.frame.getBoundingClientRect().width;
    if (frameWidth <= 0) {
      return;
    }
    const rowWidth = Math.max(...rows.map(x => x.scrollWidth));
    // 内容已经放得下时行宽会被容器拉满，不能额外加余量，否则每次迭代都会再宽 2px。
    const contentWidth = rowWidth > log.clientWidth ? rowWidth + 2 : log.clientWidth;
    const contentHeight =
      rows.reduce((sum, row) => sum + row.getBoundingClientRect().height, 0) + 2;
    const missingWidth = contentWidth - log.clientWidth;
    const missingHeight = contentHeight - log.clientHeight;
    if (missingWidth <= 0 && missingHeight <= 0) {
      return;
    }
    const widthRatio = body.clientWidth / frameWidth;
    const windowRect = windowEl.getBoundingClientRect();
    const maxWidth = body.clientWidth + Math.max(0, window.innerWidth - windowRect.right - 10);
    const maxHeight = body.clientHeight + Math.max(0, window.innerHeight - windowRect.bottom - 10);
    const nextWidth = Math.min(
      maxWidth,
      body.clientWidth + Math.ceil(Math.max(0, missingWidth) * widthRatio),
    );
    const nextHeight = Math.min(
      maxHeight,
      body.clientHeight + Math.ceil(Math.max(0, missingHeight)),
    );
    if (nextWidth <= body.clientWidth && nextHeight <= body.clientHeight) {
      return;
    }
    setBufferSize(id, Math.ceil(nextWidth), Math.ceil(nextHeight));
  }
}

defineExpose({ fitWindow });
</script>

<template>
  <div ref="log" :class="[$style.log, C.fonts.fontRegular, nowrap ? $style.nowrap : undefined]">
    <div v-for="(message, idx) in messages" :key="objectId(message)">
      <b v-if="message.tag" :class="getTagClass(message.tag)">{{ message.tag }}: </b>
      <template v-for="(segment, i) in parsedMessages[idx]" :key="i">
        <span :class="segment.class">{{ segment.text }}</span>
      </template>
    </div>
  </div>
</template>

<style module>
.log {
  margin-top: 5px;
  margin-left: 4px;
  overflow-y: scroll;
  font-size: 11px;
  line-height: 1.5;
  background-color: #23282b;
  color: #bbbbbb;
  border: 1px solid #2b485a;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    width: 0;
  }

  &:focus {
    outline: none;
  }
}

.nowrap > div {
  white-space: nowrap;
}

.success {
  color: #5cb85c;
}

.failure {
  color: #d9534f;
}

.warning {
  color: var(--rp-skin-warning, #c2410c);
}

.deviation {
  font-weight: 700;
}

.priceHigh {
  color: rgb(217, 83, 79);
}

.priceLow {
  color: rgb(92, 184, 92);
}
</style>
