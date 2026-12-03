<template>
  <div :class="[C.Loading.loader, $style.root]" role="status" aria-label="加载中…">
    <span :class="$style.ring" aria-hidden="true" />
  </div>
</template>

<style module>
.root {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  background: none !important;
  border: 0 !important;
  animation: none !important;
}

.root::before,
.root::after {
  content: none !important;
  display: none !important;
}

.ring {
  width: 18px;
  height: 18px;
  box-sizing: border-box;
  border-radius: 999px;
  border: 2px solid var(--rp-pop-border-subtle);
  border-top-color: var(--rp-pop-accent);
  animation: rp-spinner-rotate 0.75s linear infinite;
}

@keyframes rp-spinner-rotate {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ring {
    animation-duration: 2s;
  }
}
</style>
