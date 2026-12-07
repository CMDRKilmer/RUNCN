export interface NewsPopupDecision {
  shouldPopup: boolean;
  nextSeenVersion: string;
}

// 判断启动时是否需要主动弹出 XIT NEWS。
// 首次安装（mode === undefined）只弹 XIT START，同时把当前版本记为已看，避免双弹窗。
// 已有用户仅在当前版本与上次记录不同时主动弹出一次。
export function decideNewsPopup(
  currentVersion: string,
  lastSeenVersion: string | undefined,
  mode: 'BASIC' | 'FULL' | undefined,
): NewsPopupDecision {
  if (currentVersion.length === 0) {
    return {
      shouldPopup: false,
      nextSeenVersion: lastSeenVersion ?? '',
    };
  }
  if (mode === undefined) {
    return {
      shouldPopup: false,
      nextSeenVersion: currentVersion,
    };
  }
  if (lastSeenVersion === currentVersion) {
    return {
      shouldPopup: false,
      nextSeenVersion: currentVersion,
    };
  }
  return {
    shouldPopup: true,
    nextSeenVersion: currentVersion,
  };
}
