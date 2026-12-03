<template>
  <div :class="[C.ActionFeedback.progress, C.ActionFeedback.overlay]">
    <span :class="[C.ActionFeedback.message, C.fonts.fontRegular, C.type.typeLarger, $style.badge]">
      进行中…
    </span>
  </div>
</template>

<style module>
.badge {
  padding: 6px 14px;
  border: 1px solid var(--rp-pop-border);
  border-radius: var(--rp-pop-radius);
  background: var(--rp-pop-bg);
  color: var(--rp-pop-text);
  box-shadow: var(--rp-pop-shadow), var(--rp-pop-inner-highlight);
}
</style>
