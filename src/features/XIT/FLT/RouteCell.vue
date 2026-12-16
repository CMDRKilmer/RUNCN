<script setup lang="ts">
// 航线列：把 ship.assignedRoute 的哈希 id 换成玩家认得的航线名。
// 优先读当前会话的 gameRouteDefinitions，未到达前先读本地持久化缓存与 FLEET 记录。
import { computed } from 'vue';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { getRouteLabel } from '@src/features/XIT/FLEET/native-route-live';

const { shipId } = defineProps<{ shipId: string }>();

const ship = computed(() => shipsStore.getById(shipId));
const assignedRoute = computed(() => {
  const id = ship.value?.assignedRoute;
  return id == null || id === '' ? undefined : id;
});

/** 优先玩家起的名字（原生 FLT 也显示这个），退回系统编号 RT-XXXX-NNNN。 */
const label = computed(() => getRouteLabel(assignedRoute.value));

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
/* 航线名在固定 96px 列内与右侧旋转图标同行，自身单行省略，避免折行把行高撑破 28px。 */
.pending,
.route {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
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
