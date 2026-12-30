import { materialsStore } from '@src/infrastructure/prun-api/data/materials';

function getTicker(container: Element) {
  const label = container.querySelector(`.${C.ColoredIcon.label}`);
  const text = label?.textContent?.trim();
  if (text === undefined || text.length === 0) {
    return undefined;
  }
  return text;
}

function isTarget(container: Element) {
  const ticker = getTicker(container);
  if (ticker === undefined) {
    return false;
  }
  const normalized = ticker.toUpperCase();
  return normalized === 'SHPT' || materialsStore.getByTicker(normalized) !== undefined;
}

function hideNameTooltip(container: Element) {
  if (isTarget(container)) {
    container.removeAttribute('title');
  }
}

function hideAllNameTooltips() {
  for (const container of _$$(document, C.ColoredIcon.container)) {
    hideNameTooltip(container);
  }
}

function init() {
  subscribe($$(document, C.ColoredIcon.container), hideNameTooltip);
  watch(
    () => materialsStore.fetched.value,
    () => {
      hideAllNameTooltips();
    },
    { flush: 'post' },
  );
  hideAllNameTooltips();
}

features.add(import.meta.url, init, '隐藏物料与 SHPT 货物图标上的浏览器名称悬浮提示。');
