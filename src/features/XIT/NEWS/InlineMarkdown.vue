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
}

.code {
  font-family: monospace;
  font-size: 0.92em;
  padding: 1px 4px;
  border-radius: 2px;
  background-color: rgba(255, 255, 255, 0.08);
}
</style>
