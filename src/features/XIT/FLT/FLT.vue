<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { flightsStore } from '@src/infrastructure/prun-api/data/flights';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';
import {
  ensureGameRouteDefinitions,
  gameRouteDefinitions,
} from '@src/features/XIT/FLEET/native-route-live';
import { getInvStore } from '@src/core/store-id';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import { shipConditionLevel } from '@src/utils/ship-condition';
import { acquireRouteSpin, releaseRouteSpin } from './route-spin';

// 状态列图标：每个段类型一个独立符号，不用一套图例就能看懂。
//
// 选符规则（吃过亏）：
//   * 不用 U+27xx（⟾ ⟴ ⟶）：Droid Sans 缺字形，会回退到装饰性字体，
//     JUMP 的 ⟾ 显示成乌龟，LOCK/DECAY/网关共用的 ⟴ 也一样；
//   * 一个符号只对应一个段类型：原来 ↑ 同时给 TAKE_OFF 和 FLOAT、⟴ 同时给三种段，
//     看图标分不出区别；
//   * 只用箭头、数学符号与几何形状这些常见区段，字体覆盖率高。
// 停靠再分两种：「着陆在地面」与「停在行星轨道」，停靠没有航段，这决定能不能装货交付。
// 地面停靠用描边方块 SVG、轨道停靠用描边圆圈 SVG（都对应星图里月球/空间站的图标）。
const statusIconMap: Record<string, string> = {
  TAKE_OFF: '\u2191',
  DEPARTURE: '\u2197',
  CHARGE: '\u00B1',
  TRANSIT: '\u2192',
  FLOAT: '\u2248',
  APPROACH: '\u2198',
  LANDING: '\u2193',
};
// 跳门(JUMP_GATEWAY) / LOCK / DECAY 共用星门 SVG，Unicode 无对应字形，见模板。
// JUMP（星系间跃迁）用「横柄 + 三个空心折线箭头」SVG（游戏「跃迁至」图标），见模板。
// TRANSIT（星系内转移）用 → 单箭头字符，与跃迁区分。
const gateSegments = ['JUMP_GATEWAY', 'LOCK', 'DECAY'];
function segStatusIcon(segType: string) {
  return statusIconMap[segType] ?? '?';
}
import LocationCell from './LocationCell.vue';
import RouteCell from './RouteCell.vue';
import TimeCell from './TimeCell.vue';
import FleetCargoBar from './FleetCargoBar.vue';
import { fixed0 } from '@src/utils/format';

type FlightRow = {
  ship: PrunApi.Ship;
  stlFuelRatio: number | undefined;
  ftlFuelRatio: number | undefined;
  cargoSizeText: string;
  isFtlCapable: boolean;
  statusIcon: string;
  // 星门/地面停靠/跃迁/轨道停靠用自绘 SVG（见模板），不用字符。
  // JUMP_GATEWAY / LOCK / DECAY 共用星门图标 SVG；JUMP 用三箭头 SVG。
  isGateIcon: boolean;
  isStationary: boolean;
  isOrbit: boolean;
  isJump: boolean;
  // 是否已分配到航线（ship.assignedRoute 非空）。只决定舰名要不要加虚线框；
  // 航线名本身由 RouteCell 单独渲染，航线执行状态仍不展示（只在服务端响应里）。
  assigned: boolean;
  // 是否在飞行中（ship.flightId 非空）。停靠时旋转图标原地停住。
  flying: boolean;
};

const rawRows = computed<FlightRow[] | undefined>(() => {
  const ships = shipsStore.all.value;
  if (!ships) {
    return undefined;
  }

  return ships.map(ship => {
    const inventory = getInvStore(ship.idShipStore);
    const stlStore = storagesStore.getById(ship.idStlFuelStore);
    const ftlStore = storagesStore.getById(ship.idFtlFuelStore);
    const stlFuelRatio = getFuelRatio(stlStore);
    const ftlFuelRatio = getFuelRatio(ftlStore);

    const isFtlCapable = (ftlStore?.weightCapacity ?? 0) > 0;
    const flight = flightsStore.getById(ship.flightId);
    const segment = flight?.segments[flight.currentSegmentIndex];
    // 停靠时区分地面与轨道：地址带 ORBIT 行说明船停在行星轨道上，还没着陆。
    const dockedInOrbit = (ship.address?.lines ?? []).some(line => line.type === 'ORBIT');
    // 星门图标同时给：跳门(JUMP_GATEWAY)、锁定(LOCK)、衰减(DECAY)。
    const isGateIcon = segment != null && gateSegments.includes(segment.type);
    const isJump = segment?.type === 'JUMP';
    // 只有「无航段且不在轨道」才是地面停靠，用描边方块 SVG；轨道用描边圆圈 SVG。
    const isStationary = !segment && !dockedInOrbit;
    const isOrbit = !segment && dockedInOrbit;
    const statusIcon = segment && !isJump && !isGateIcon ? segStatusIcon(segment.type) : '';
    const assigned = ship.assignedRoute != null && ship.assignedRoute !== '';
    const flying = ship.flightId != null && ship.flightId !== '';

    return {
      ship,
      stlFuelRatio,
      ftlFuelRatio,
      cargoSizeText: getCargoSizeText(inventory),
      isFtlCapable,
      statusIcon,
      isGateIcon,
      isStationary,
      isOrbit,
      isJump,
      assigned,
      flying,
    };
  });
});

const rows = computed(() => {
  const source = rawRows.value;
  if (!source) {
    return undefined;
  }
  return [...source].sort((a, b) =>
    (a.ship.name || a.ship.registration).localeCompare(b.ship.name || b.ship.registration),
  );
});

// 燃料列（油条）显示开关。
const showFuel = ref(true);

// 旋转箭头圆圈由共享单例驱动（见 route-spin.ts）：所有 XIT FLT 实例共用一个定时器，
// 停靠（data-flying=false）时不更新角度，原地停住；系统开启「减少动画」时同样停住。
acquireRouteSpin();
onBeforeUnmount(releaseRouteSpin);

// 玩家点击或用键盘激活图标时打开游戏原生 RTE <船注册号>；不做任何自动请求。
function openRoute(registration: string) {
  showBuffer(`RTE ${registration}`);
}

// 航线名优先从当前会话的 gameRouteDefinitions 解析，未到达前先回退到本地持久化缓存；
// 若存在已分配航线的船且当前会话尚未拉取过航线列表，打开面板时触发一次只读拉取
// （复用 ensureGameRouteDefinitions 的去重与 RT 写入避让，不做轮询），后续仍被动
// 跟随 SHIP_ROUTES_* 消息更新。
// 缺油自动加油已迁移至全局 feature（src/features/basic/auto-refuel.ts）。
// 此处仅负责 FLT 总览表的展示。
const hasAssignedRoute = computed(() =>
  (shipsStore.all.value ?? []).some(x => x.assignedRoute != null && x.assignedRoute !== ''),
);

watch(
  [hasAssignedRoute, () => userDataStore.companyId],
  ([assigned, companyId]) => {
    if (assigned && companyId && gameRouteDefinitions.value === undefined) {
      void ensureGameRouteDefinitions();
    }
  },
  { immediate: true },
);

function getCargoSizeText(inventory: PrunApi.Store | undefined) {
  if (!inventory) {
    return '--/--';
  }

  return `${toCompactK(inventory.weightCapacity)}/${toCompactK(inventory.volumeCapacity)}`;
}

function toCompactK(value: number) {
  if (value >= 1000) {
    return `${Math.round(value / 1000)}k`;
  }
  return fixed0(value);
}

function getFuelRatio(store: PrunApi.Store | undefined) {
  const capacity = store?.weightCapacity;
  if (store == null || capacity == null || capacity <= 0) {
    return undefined;
  }

  return store.weightLoad / capacity;
}

function onFuel(registration: string) {
  showBuffer(`SHPF ${registration}`);
}
</script>

<template>
  <LoadingSpinner v-if="!rows" />
  <div v-else :class="$style.content">
    <div :class="$style.tableContainerFill">
      <!-- Header row -->
      <div :class="$style.headerRow">
        <div :class="[$style.headerCell]">舰名</div>
        <div :class="[$style.headerCell, $style.colRoute]">航线</div>
        <div :class="[$style.headerCell, $style.cargoCombinedCell]">货物</div>
        <div :class="[$style.headerCell, $style.colLocation]">位置</div>
        <div :class="[$style.headerCell, $style.colTime]">ETA</div>
        <div :class="[$style.headerCell, $style.colFuel]" @click="showFuel = !showFuel">燃料</div>
      </div>

      <!-- Body rows -->
      <div v-for="x in rows" :key="x.ship.id" :class="$style.row">
        <div :class="[$style.bodyCell, $style.colName]">
          <span
            :class="[
              C.Link.link,
              { [$style.nameBox]: x.assigned },
              { [$style.warnCondition]: shipConditionLevel(x.ship.condition) === 'warn' },
              { [$style.lowCondition]: shipConditionLevel(x.ship.condition) === 'danger' },
            ]"
            @click="showBuffer(`SHP ${x.ship.registration}`)">
            {{ x.ship.name || x.ship.registration }}
          </span>
        </div>

        <div :class="[$style.bodyCell, $style.colRoute]">
          <RouteCell :ship-id="x.ship.id" />
          <svg
            v-if="x.assigned"
            :class="$style.routeSpin"
            viewBox="0 0 24 24"
            role="button"
            tabindex="0"
            :aria-label="`RTE ${x.ship.registration}`"
            :data-tooltip="`RTE ${x.ship.registration}`"
            @click="openRoute(x.ship.registration)"
            @keydown.enter="openRoute(x.ship.registration)"
            @keydown.space.prevent="openRoute(x.ship.registration)">
            <!-- 透明热区：SVG 根元素空白处不接收指针事件，铺满 24×24 才能保证整枚图标可点。 -->
            <rect x="0" y="0" width="24" height="24" fill="none" pointer-events="all" />
            <g data-route-spin :data-flying="x.flying ? 'true' : 'false'">
              <circle :class="$style.routeSpinRing" cx="12" cy="12" r="8.6" />
              <path :class="$style.routeSpinWing" d="M16.4 3.4 L10.7 0.4 L10.7 6.4 Z" />
            </g>
          </svg>
        </div>

        <div :class="[$style.bodyCell, $style.cargoCombinedCell]">
          <FleetCargoBar :ship-id="x.ship.id" tall />
          <div
            :class="[C.ShipStore.pointer, C.ShipStore.store, $style.cargoCombinedSize]"
            @click="showBuffer(`SHPI ${x.ship.registration}`)">
            {{ x.cargoSizeText }}
          </div>
        </div>

        <!-- 状态图标与位置合并成一列：图标在左、星球号在右，是同一件事的两半
             （在哪 + 什么状态），中间只留一点间隔，不再单独占一列宽度。 -->
        <div :class="[$style.bodyCell, $style.colLocation]">
          <span :class="$style.statusSlot">
            <svg
              v-if="x.isGateIcon"
              :class="[$style.statusGlyph, $style.gatewayGlyph]"
              viewBox="0 0 16 16"
              role="img"
              aria-label="星门">
              <!-- 游戏星图里的星门图标：切角八边形外框 + 朝右实心三角。 -->
              <path
                :class="$style.gatewayFrame"
                d="M4.6 1.4 H11.4 L14.6 4.6 V11.4 L11.4 14.6 H4.6 L1.4 11.4 V4.6 Z" />
              <path :class="$style.gatewayArrow" d="M0.3 4.6 L8 8 L0.3 11.4 Z" />
            </svg>
            <svg
              v-else-if="x.isJump"
              :class="[$style.statusGlyph, $style.jumpGlyph]"
              viewBox="0 0 16 16"
              role="img"
              aria-label="跃迁">
              <!-- 游戏「跃迁至」图标：一根横柄 + 三个向右的空心折线箭头，一个套一个从左往右。 -->
              <path
                d="M0.8 8 H6.3 M5.3 4 L8.8 8 L5.3 12 M8.3 4 L11.8 8 L8.3 12 M11.3 4 L14.8 8 L11.3 12" />
            </svg>
            <svg
              v-else-if="x.isStationary"
              :class="[$style.statusGlyph, $style.stationaryGlyph]"
              viewBox="0 0 16 16"
              role="img"
              aria-label="停靠">
              <!-- 游戏星图里月球/空间站的图标：描边方块。 -->
              <rect x="3" y="3" width="10" height="10" />
            </svg>
            <svg
              v-else-if="x.isOrbit"
              :class="[$style.statusGlyph, $style.orbitGlyph]"
              viewBox="0 0 16 16"
              role="img"
              aria-label="轨道">
              <!-- 轨道停靠：与地面方块同尺寸同描边的圆圈，只表示「在轨未着陆」。 -->
              <circle cx="8" cy="8" r="5" />
            </svg>
            <span v-else :class="$style.statusArrow">{{ x.statusIcon }}</span>
          </span>
          <LocationCell :ship-id="x.ship.id" :mode="x.ship.flightId ? 'destination' : 'location'" />
        </div>

        <div :class="[$style.bodyCell, $style.colTime]">
          <TimeCell :ship-id="x.ship.id" />
        </div>

        <div :class="[$style.bodyCell, $style.colFuel]">
          <div
            v-show="showFuel"
            :class="[C.ShipFuel.container, C.ShipFuel.pointer]"
            @click="onFuel(x.ship.registration)">
            <div :class="C.ProgressBar.container">
              <progress
                :class="[C.ProgressBar.primary, C.ProgressBar.progress, $style.fuelBar]"
                :value="x.stlFuelRatio ?? 0"
                max="1" />
            </div>
            <div :class="C.ProgressBar.container">
              <progress
                :class="[
                  C.ProgressBar.secondary,
                  C.ProgressBar.progress,
                  !x.isFtlCapable ? C.ProgressBar.warning : undefined,
                  $style.fuelBar,
                ]"
                :value="x.ftlFuelRatio ?? 0"
                max="1" />
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style module>
.content {
  padding-left: 6px;
}

.tableContainerFill {
  display: grid;
  width: 100%;
  border-bottom: 1px solid #2b485a;
  container-type: inline-size;
  /* 舰名列按最长舰名自适应（右侧额外留白），窗口过窄时才收缩省略；
     其余弹性列用 minmax(最小宽度, Nfr) 按比例分配剩余空间。
     状态图标已并入位置列内（图标 12px + 间隔 3px + 星球号）。
     **航线列固定 96px**：含航线名 + 3px 间隔 + 22px 旋转图标 + 左右 6px 内边距，
     超长航线名在列内单行省略，不随窗口拉伸挤占其它列。
     **ETA 列固定 82px 不参与比例分配**：停靠时放三个 20px 动作按钮（3×20 + 2×4
     间距 = 68px），加左右 6px 内边距 12px、再留 2px 左侧余量；小于 80px 时按钮
     会溢出到位置列右边缘被遮住。
     **燃料列固定 46px**：游戏原生 .ShipFuel__container 宽度写死 34px，列宽再大
     也只会留右侧空白、再小则把条压短；46px = 34 条 + 左右各 6px 内边距，正好贴合。 */
  grid-template-columns:
    minmax(54px, max-content) 96px minmax(42px, 0.9fr)
    minmax(72px, 1fr) 82px 46px;
}

.headerRow {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: subgrid;
  border-bottom: 1px solid #2b485a;
  font-weight: normal;
}

.row {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: subgrid;
  font-size: 11px;
  line-height: 1.1;
  font-family: 'Droid Sans', sans-serif;
}

/* 行间浅色分隔线：用 inset box-shadow 而非 border，不占布局尺寸，
   行高维持 28px 不抖动。只给「第二行起」画顶线，第一行上方由表头底边负责。
   颜色走主题令牌 --rp-skin-border（浅灰蓝），跨主题一致。 */
.row + .row {
  box-shadow: inset 0 1px 0 var(--rp-skin-border, rgba(169, 190, 205, 0.45));
}

/* Header and body cell base styles. */
.headerCell,
.bodyCell {
  display: flex;
  align-items: center;
}

/* Align header text to the top so a tall body cell (e.g. cargo bar with size
   label) does not push the header label down inside an oversized row. */
.headerCell {
  align-items: flex-start;
  padding: 5px 8px 2px;
  font-weight: normal;
}

.bodyCell {
  padding: 3px 6px;
  border-left: 1px solid #2b485a;
}

.bodyCell:first-child {
  border-left: none;
}

.headerCell:first-child {
  border-left: none;
}

.cargoCombinedCell {
  flex-direction: column;
}

/* Body-only padding: the cargo column packs a cargo bar plus a size label
   stacked vertically, so it needs tighter, bottom-zero padding. The header
   keeps its own standard padding so its label baseline matches the other
   headers. */
.bodyCell.cargoCombinedCell {
  padding: 1px 2px 0;
}

.cargoCombinedSize {
  margin-top: 1px;
  line-height: 1;
}

.colLocation {
  /* 与 grid 的 minmax 最小宽度一致，避免这里硬撑破列宽。
     图标 12px + 间隔 3px + 两行文字（最宽约 42px）= 约 69px，72px 留余量。 */
  min-width: 72px;
  /* 货物与位置之间保留分割线（沿用 bodyCell 默认的 border-left）。
     状态图标已在列内、与位置连成一组，所以「状态↔位置」那一段本来就无线；
     位置↔ETA 之间仍由 .colTime { border-left: none } 去掉。 */
  gap: 3px;
}

/* 状态图标槽：固定 12px 宽，避免不同状态的图标宽度不一（三箭头/星门/方块）
   把右侧星球号推得左右抖动。图标与星球号之间只留 3px 间隔（见 .colLocation gap）。 */
/* 状态图标槽：固定 12px 宽，避免不同状态的图标宽度不一（字符箭头 → 约 7px、
   星门/方块 SVG 满 12px）把右侧星球号推得左右抖动。
   **图标右对齐**：不同宽度的图标右缘统一贴在槽右缘，图标到星球号/交易所名的
   距离就恒定等于 .colLocation 的 gap。
   但三种 SVG 在 16 格 viewBox 里「实际画到的右缘」不同（方块 rect 到 x=13、
   星门到 14.6、三箭头到 14.8）：元素都右对齐后，图形右缘仍差 ~1.3px，视觉上
   方块图标离星球号远、三箭头近。故给较窄的方块/圆圈补 1.3px 水平位移，把图形
   右缘对齐到与三箭头同一位置（≈11.1px），图标与名称的距离才真正统一。 */
.statusSlot {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  flex: none;
  width: 12px;
  height: 12px;
  color: #3fa2de;
}

.statusSlot > svg[aria-label='停靠'],
.statusSlot > svg[aria-label='轨道'] {
  transform: translateX(1.3px);
}

/* 窗口收窄时位置列的行星名 + 基地别名会挤到右边的 ETA 图标上：
   单元格自身裁掉溢出，内部文本单行省略，绝不越界压到相邻列。 */
.colLocation,
.colLocation > * {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 航线列固定 96px：航线名自身单行省略，右侧放 22px 旋转图标；单元格不设
   overflow: hidden，避免裁掉旋转图标的原生 data-tooltip。 */
.colRoute {
  min-width: 0;
  gap: 3px;
}

.colFuel {
  cursor: pointer;
}

/* 燃料小条默认 flex: 0 1 auto + 游戏原生写死 width: 34px：列宽 46px 时会靠左留出
   右侧空白（实测左 7px / 右 5px 不对称）。改成 stretch 填满列宽，两侧内边距对称，
   且窗口收窄时条随之等比变窄（而不是被裁掉一段）。 */
.colFuel > div {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
}

/* 状态字比表格正文略大一点，26px 列宽内居中，够醒目又不撑高行。 */
.statusArrow {
  color: #3fa2de;
  font-size: 12px;
  line-height: 1;
}

/* 星门/停靠图标：和状态字同色同高，窄列里居中不撑行。 */
.statusGlyph {
  width: 12px;
  height: 12px;
  color: #3fa2de;
}

/* 星门：切角八边形描边 + 朝右实心三角。 */
.gatewayGlyph {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
}

.gatewayArrow {
  fill: currentColor;
  stroke: none;
}

/* 跃迁（JUMP，星系间超光速飞行）：横柄 + 三个向右的空心折线箭头。 */
.jumpGlyph {
  fill: none;
  stroke: currentColor;
  stroke-width: 1;
  stroke-linecap: butt;
  stroke-linejoin: round;
}

/* 地面停靠：描边方块。 */
.stationaryGlyph {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
}

/* 轨道停靠：与地面方块同描边同尺寸的圆圈。 */
.orbitGlyph {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
}

/* 舰名按内容宽度撑开，右侧多留 8px 余白（默认 6px + 8px = 14px），
   只在窗口极窄放不下时收缩省略。 */
.colName {
  min-width: 0;
  padding-right: 14px;
}

.colName > span:first-child {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 已分配到航线的舰名套虚线框，与未分配航线的普通链接区分。
   只表达「有没有航线」这一件事，不承载任何状态：航线执行状态只在服务端响应里，
   本地推不出来，主动拉取又违反「服务端通信必须玩家点击」（docs/contributing.md）。 */
.nameBox {
  /* 必须是 inline-block 而非 inline-flex：flex 容器里的文字是匿名 flex item，
     text-overflow: ellipsis 不生效。inline-block 里文字是行内内容，省略号正常生效。 */
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  border: 1px dashed var(--rp-skin-border-strong, currentColor);
  border-radius: 6px;
  /* 左右各 4px 内边距 + 1px 边框，靠 -5px 左边距抵消，使框内文字与未加框行
     的舰名左缘对齐（避免加框后文字整体右移）；整体更紧凑。 */
  padding: 0 4px;
  margin-left: -5px;
  line-height: 1.4;
  box-sizing: border-box;
  vertical-align: middle;
}

/* 航线列右侧的旋转箭头圆圈：飞行中整枚图标绕圆心顺时针转，停靠时原地停住。
   角度由脚本改写 <g> 的 transform 呈现属性（见 script），不走 CSS 合成动画。
   点击打开游戏原生 RTE <船注册号>（玩家点击触发，不做任何自动请求）。
   颜色一律走主题令牌，不写字面色（组件里的字面色会被主题引擎按皮肤重映射）。 */
.routeSpin {
  display: block;
  width: 22px;
  height: 22px;
  /* 贴航线列最右侧：auto 吃掉航线名右侧剩余空间，图标始终右对齐。 */
  margin-left: auto;
  flex: none;
  cursor: pointer;
}

.routeSpinRing {
  fill: none;
  stroke: var(--rp-skin-border-strong, currentColor);
  stroke-width: 1.7;
  stroke-dasharray: 3.2 2.6;
}

.routeSpinWing {
  fill: var(--rp-color-accent-primary, currentColor);
}

/* 耐久 80%~83% 时舰名变黄警示。 */
/* 耐久 ≤0.83：临近维修，舰名做成**琥珀色块标签**（底色 + 描边 + 加粗）。
   只换字色不够——组件字面色值会被引擎按皮肤色相重映射（浅色下淡黄、深色下
   与金色链接几乎同色，星海主题里链接本身就是 #f5d27a），单靠色相根本分不出来。
   色块用 box-shadow 画描边，不占布局尺寸，避免行高抖动（见 R45）。 */
.warnCondition {
  /* 只变字色、不加底色。必须走 token 而不是字面色值：组件里的字面颜色会被引擎
     按皮肤色相重映射（浅色主题下 #f0ad4e 淡成近白底，对比只剩约 1.9:1）。
     每套主题给自己的 --rp-skin-warning，保证与该主题的链接色（船名本身就是
     链接）拉开色相：浅色明亮橙红、暖米纸玫红、陶瓷白深橙、星海亮橙。
     字色必须 !important：引擎的链接规则（html[data-rp-theme] :is([class*='Link__link'])）
     特异性 (0,2,1) 高于本组件单类 (0,1,0)，不压住就会被重置成链接色（见 R45）。 */
  color: var(--rp-skin-warning, #c2410c) !important;
}

/* 耐久低于 80% 时舰名变红告警。 */
.lowCondition {
  color: var(--rp-skin-danger, #9c3b3b) !important;
}

/* TimeCell right-aligns its own content, so the header has to follow suit in every
   layout or it drifts to the left edge of the column. */
.colTime {
  /* 位置列与 ETA 之间不画竖线：停靠时这里放三个 20px 动作按钮，
     竖线会从按钮缝隙里穿过去，视觉上「线穿过按钮」。与 colLocation 的
     border-left: none 成对，让位置/ETA 在视觉上连成一组。 */
  border-left: none;
  justify-content: flex-end;
  text-align: right;
  /* 列宽被压缩时按钮会向左溢出盖住相邻列，裁掉溢出。 */
  overflow: hidden;
}

.colSize {
  justify-content: center;
}

.row:nth-child(even) > .bodyCell {
  background-color: rgba(255, 255, 255, 0.02);
}

.row:hover > .bodyCell {
  background-color: rgba(255, 255, 255, 0.06);
}
</style>
