<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';

const model = defineModel<boolean>({ default: false });
</script>

<template>
  <PrunButton :primary="model" :neutral="!model" :aria-pressed="model" @click="model = !model">
    <slot />
  </PrunButton>
</template>
