<script setup lang="ts">
import fin from '@src/features/XIT/FIN/fin.module.css';

// 无数据：loading 显示骨架；否则一句原因 + 可选操作（slot）。
const { loading } = defineProps<{ loading?: boolean }>();
</script>

<template>
  <div v-if="loading" :class="fin.skeleton">
    <div
      v-for="width in [60, 90, 75, 85]"
      :key="width"
      :class="fin.skeletonBar"
      :style="{ width: `${width}%` }" />
  </div>
  <div v-else :class="fin.empty"><slot /></div>
</template>
