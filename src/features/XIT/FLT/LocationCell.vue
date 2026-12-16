<script setup lang="ts">
import { computed } from 'vue';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { flightsStore } from '@src/infrastructure/prun-api/data/flights';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { getBaseAlias } from '@src/core/base-aliases';
import {
  getEntityNaturalIdFromAddress,
  getLocationLineFromAddress,
  getSystemLineFromAddress,
  isStationLine,
} from '@src/infrastructure/prun-api/data/addresses';

const props = withDefaults(
  defineProps<{
    shipId: string;
    mode?: 'location' | 'destination';
  }>(),
  { mode: 'destination' },
);

const ship = computed(() => shipsStore.getById(props.shipId));
const flight = computed(() => flightsStore.getById(ship.value?.flightId));

// The "location" column shows where the ship is RIGHT NOW: for a ship that's
// actively flying, the SFC tile reports the current segment's origin as the
// current position. Mid-flight legs like JUMP/CHARGE carry an ORBIT-only
// origin (no PLANET/STATION line), so we walk a fallback chain — current
// segment → first segment → flight origin → ship.address — to guarantee the
// column is never blank.
const currentSegment = computed(() =>
  flight.value ? flight.value.segments[flight.value.currentSegmentIndex] : undefined,
);

const firstSegment = computed(() => flight.value?.segments[0]);

// Destination column matches SFC's header "目的地" field — the FINAL flight
// destination (LANDING segment), not the current segment.
const address = computed(() => {
  if (props.mode === 'destination') {
    return flight.value?.destination;
  }
  return (
    currentSegment.value?.origin ??
    firstSegment.value?.origin ??
    flight.value?.origin ??
    ship.value?.address ??
    undefined
  );
});

const posData = computed(() => {
  const target = address.value;
  const location = getLocationLineFromAddress(target);
  const systemLine = getSystemLineFromAddress(target);
  const isStation = isStationLine(location);
  const isOrbit = target?.lines?.some(line => line.type === 'ORBIT') ?? false;

  // Prefer the PLANET/STATION naturalId when available. If the address is
  // orbit-only or system-only (e.g. mid-JUMP), fall back to the SYSTEM
  // naturalId so the column never renders blank.
  let naturalId = getEntityNaturalIdFromAddress(target) ?? '';
  let prefix = isStation ? 'STNS' : 'PLI';
  if (!naturalId) {
    naturalId = systemLine?.entity.naturalId ?? '';
    prefix = 'SYS';
  }

  let name: string;
  if (isStation) {
    name = naturalId;
  } else if (!naturalId) {
    name = '';
  } else {
    // 只标「轨道」这个例外：着陆是常态，位置列左侧的状态箭头（LANDING ↓ / 停靠 ⦥）
    // 已经表达了飞行阶段，再写一遍 (着陆) 只会撑宽列。轨道上的船必须提醒 —— 停靠时
    // 箭头是 ⦥，不区分表面与轨道，这是唯一只有文字能说明的情况。
    name = isOrbit ? `${naturalId} 轨道` : naturalId;
  }
  // 基地别名：位置列把「星球编码」与「别名」拆成两行显示，所以这里只取纯文字，
  // 不套 BaseAlias 的「（…）」括号 —— 括号是行内后缀用的，分行后就是多余的字符。
  const site = sitesStore.getByPlanetNaturalId(naturalId);
  const alias = site ? getBaseAlias(site.siteId) : undefined;
  return {
    name,
    alias,
    command: naturalId ? `${prefix} ${naturalId}` : '',
    naturalId,
  };
});
</script>

<template>
  <span
    v-if="posData.command"
    :class="[
      C.Link.link,
      $style.cell,
      { [$style.destination]: props.mode === 'destination' },
      { [$style.alwaysHighlight]: props.mode === 'location' },
    ]"
    @click.stop="showBuffer(posData.command)">
    <span :class="$style.primary">{{ posData.name }}</span>
    <!-- 别名单独一行，不加括号：两行各 11px、合计 22px，配单元格 3px 内边距正好 28px。 -->
    <span v-if="posData.alias" :class="$style.alias">{{ posData.alias }}</span>
  </span>
</template>

<style module>
/* 位置列两行：星球编码 / 基地别名。line-height 1（11px/行）保证两行合计 22px，
   加 bodyCell 上下 3px 内边距正好 28px，不改变行高。 */
.cell {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  line-height: 1;
  min-width: 0;
  max-width: 100%;
}

.primary,
.alias {
  overflow: hidden;
  max-width: 100%;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 主行（星球/空间站编码）加粗突出，与次要的别名拉开层级。 */
.primary {
  font-weight: bold;
}

/* 别名弱化：字号比星球编码小一档（10px）、灰色、降低不透明度，形成主次层级。
   line-height 取 1.1（10×1.1=11px）让两行合计仍 22px，行高维持 28px 不抖。 */
.alias {
  color: #888;
  font-size: 10px;
  line-height: 1.1;
  opacity: 0.85;
}

/* 目的地列文字常亮黄色 */
.destination {
  color: #f7a600;
}

/* 位置列文字常亮：复用 PrUn 链接 hover 色 (#f7a600)，去除非 hover 时的蓝色。
   双类选择器提高优先级，压过 PrUn 的 .Link__link___xxx 与 :hover 规则。 */
.alwaysHighlight.alwaysHighlight {
  color: #f7a600;
}
</style>
