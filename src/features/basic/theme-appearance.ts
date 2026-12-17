import { isDarkTheme } from './theme-registry';

export function applyThemeAppearance(
  root: HTMLElement,
  settings?: {
    theme?: unknown;
    themeFontSize?: unknown;
    themeBorders?: unknown;
    themeIconStyle?: unknown;
    themeTileGap?: unknown;
  },
) {
  // 深色标记：CSS 里共享的「染深」覆盖只认 html[data-rp-dark]。首屏与引擎都
  // 调本函数，所以第一帧就带上，不会有浅色染深规则先赢一帧。
  if (typeof settings?.theme === 'string' && isDarkTheme(settings.theme)) {
    root.dataset.rpDark = 'on';
  } else {
    delete root.dataset.rpDark;
  }

  if (settings?.themeFontSize === 'standard') {
    root.dataset.rpFontSize = 'standard';
  } else {
    delete root.dataset.rpFontSize;
  }

  const borders = settings?.themeBorders;
  if (borders === 'on' || borders === 'off') {
    root.dataset.rpBorders = borders;
  } else {
    delete root.dataset.rpBorders;
  }

  // 图标纯色模式：仅显式选择纯色时打标记，默认（彩色）不加属性。
  if (settings?.themeIconStyle === 'solid') {
    root.dataset.rpIconStyle = 'solid';
  } else {
    delete root.dataset.rpIconStyle;
  }

  // 停靠窗口间距：仅紧凑 / 极窄时打标记，默认（游戏原生）不加属性。
  const tileGap = settings?.themeTileGap;
  if (tileGap === 'compact' || tileGap === 'tight') {
    root.dataset.rpTileGap = tileGap;
  } else {
    delete root.dataset.rpTileGap;
  }
}
