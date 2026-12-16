<script setup lang="ts">
// 航线列：把 ship.assignedRoute 的哈希 id 换成玩家认得的航线名。
// 定义来自 gameRouteDefinitions（SHIP_ROUTES_* 消息被动推送），
// 玩家还没触发过该数据时显示 --，不主动请求服务端。
import { computed } from 'vue';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { gameRouteDefinitions } from '@src/features/XIT/FLEET/native-route-live';

const { shipId } = defineProps<{ shipId: string }>();

const ship = computed(() => shipsStore.getById(shipId));
const assignedRoute = computed(() => {
  const id = ship.value?.assignedRoute;
  return id == null || id === '' ? undefined : id;
});

const route = computed(() => {
  const id = assignedRoute.value;
  if (id === undefined) {
    return undefined;
  }
  return gameRouteDefinitions.value?.find(x => x.id === id);
});

/** 优先玩家起的名字（原生 FLT 也显示这个），退回系统编号 RT-XXXX-NNNN。 */
const label = computed(() => route.value?.name ?? route.value?.naturalId);

/** 与原生 FLT 一致：点航线名打开该船的航线执行窗口（RTE <注册号>）。 */
const rteCommand = computed(() => {
  const registration = ship.value?.registration;
  return registration === undefined ? undefined : `RTE ${registration}`;
});
</script>

<template>
  <span
    v-if="label !== undefined"
    :class="[C.Link.link, $style.route]"
    @click.stop="rteCommand !== undefined && showBuffer(rteCommand)">
    {{ label }}
  </span>
  <span v-else :class="$style.pending">--</span>
</template>

<style module>
/* 航线名一律单行省略：窄列（最小 54px）里 VH-PD-OF 这类长名会折成两行，
   把行高从 28px 撑到 30.2px（12.1×2 + 6 内边距）。line-height: 1 也不给折行
   留出第二行空间。 */
.pending,
.route {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  line-height: 1;
}

/* 已分配航线但定义还没推送到本地：用弱化色表示「暂时读不到」，与真正没有航线一致。 */
.pending {
  color: #6b7f8c;
}
</style>
