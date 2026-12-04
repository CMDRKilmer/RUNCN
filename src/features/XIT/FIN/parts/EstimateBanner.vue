<script setup lang="ts">
import fin from '@src/features/XIT/FIN/fin.module.css';
</script>

<template>
  <div :class="fin.estimate">
    <span :class="fin.tag">估</span>
    <slot />
  </div>
</template>
