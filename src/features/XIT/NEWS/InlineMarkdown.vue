<script setup lang="ts">
import { MarkdownInline } from './parse-release-markdown';

defineProps<{
  nodes: MarkdownInline[];
}>();
</script>

<template>
  <template v-for="(node, idx) in nodes" :key="idx">
    <template v-if="node.type === 'text'">{{ node.text }}</template>
    <strong v-else-if="node.type === 'bold'" :class="$style.bold">
      <InlineMarkdown :nodes="node.children" />
    </strong>
    <code v-else-if="node.type === 'code'" :class="$style.code">{{ node.text }}</code>
    <a
      v-else-if="node.type === 'link'"
      :href="node.href"
      target="_blank"
      rel="noopener noreferrer"
      :class="C.Link.link">
      {{ node.text }}
    </a>
  </template>
</template>

<style module>
.bold {
  font-weight: 700;
  color: var(--rp-skin-ink, #f5f7fa);
}

.code {
  font-family: monospace;
  font-size: 0.92em;
  padding: 1px 4px;
  border-radius: 2px;
  color: var(--rp-skin-ink, #f0f4f8);
  background-color: var(--rp-skin-input-bg, rgba(255, 255, 255, 0.14));
  border: 1px solid var(--rp-skin-border, rgba(255, 255, 255, 0.14));
}
</style>
