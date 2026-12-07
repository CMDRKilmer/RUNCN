import { defineComponent, h } from 'vue';
import CONTS from '@src/features/XIT/CONTS/CONTS.vue';
import type { ContsTabId } from '@src/features/XIT/CONTS/conts-tabs';

export function createContsTabComponent(initialTab: ContsTabId) {
  return defineComponent({
    name: `ContsTab_${initialTab}`,
    setup() {
      return () => h(CONTS, { initialTab });
    },
  });
}
