const CONTAINER_ID = 'rp-storage-error-banner-container';
const SAVE_ERROR_BANNER_ID = 'rp-storage-save-error-banner';
const LOAD_ERROR_BANNER_ID = 'rp-storage-load-error-banner';
const EXTENSION_RELOAD_BANNER_ID = 'rp-extension-reload-banner';

export interface StorageLoadErrorOptions {
  loadedFromBackup?: boolean;
  primaryStorageEmpty?: boolean;
}

export interface StorageBannerAction {
  label: string;
  onClick: () => void;
}

export interface ExtensionReloadNoticeOptions {
  hasStagedSnapshot: boolean;
  stagingFailed: boolean;
  secretsFailed: boolean;
  onReload: () => void;
}

function getOrCreateContainer(): HTMLElement | null {
  if (typeof document === 'undefined' || document.body === null) {
    return null;
  }
  const existing = document.getElementById(CONTAINER_ID);
  if (existing !== null) {
    return existing;
  }
  const container = document.createElement('div');
  container.id = CONTAINER_ID;
  container.style.position = 'fixed';
  container.style.top = '12px';
  container.style.right = '12px';
  container.style.zIndex = '999999';
  container.style.display = 'flex';
  container.style.flexDirection = 'column';
  container.style.gap = '8px';
  document.body.appendChild(container);
  return container;
}

function cleanupEmptyContainer() {
  if (typeof document === 'undefined') {
    return;
  }
  const container = document.getElementById(CONTAINER_ID);
  if (container !== null && container.children.length === 0) {
    container.remove();
  }
}

function showStorageBanner(
  id: string,
  text: string,
  dismissible = true,
  actions: StorageBannerAction[] = [],
) {
  const container = getOrCreateContainer();
  if (container === null) {
    return;
  }
  const existing = document.getElementById(id);
  if (existing !== null) {
    const messageEl = existing.querySelector('[data-rp-storage-error-message]');
    if (messageEl !== null) {
      messageEl.textContent = text;
    }
    return;
  }

  const banner = document.createElement('div');
  banner.id = id;
  banner.setAttribute('role', 'alert');
  banner.style.maxWidth = '420px';
  banner.style.display = 'flex';
  banner.style.alignItems = 'flex-start';
  banner.style.gap = '10px';
  banner.style.padding = '10px 12px';
  banner.style.backgroundColor = '#231616';
  banner.style.color = '#f5d6d5';
  banner.style.border = '1px solid rgb(217, 83, 79)';
  banner.style.borderRadius = '2px';
  banner.style.boxShadow = '0 4px 12px rgba(0, 0, 0, 0.45)';
  banner.style.fontSize = '12px';
  banner.style.lineHeight = '1.5';

  const messageEl = document.createElement('span');
  messageEl.setAttribute('data-rp-storage-error-message', '');
  if (actions.length > 0) {
    messageEl.style.flex = '1';
  }
  messageEl.textContent = text;
  banner.appendChild(messageEl);

  for (const action of actions) {
    const actionButton = document.createElement('button');
    actionButton.type = 'button';
    actionButton.textContent = action.label;
    actionButton.style.flexShrink = '0';
    actionButton.style.background = 'rgb(217, 83, 79)';
    actionButton.style.border = '0';
    actionButton.style.borderRadius = '2px';
    actionButton.style.color = '#231616';
    actionButton.style.cursor = 'pointer';
    actionButton.style.fontSize = '12px';
    actionButton.style.lineHeight = '1.5';
    actionButton.style.padding = '2px 8px';
    actionButton.addEventListener('click', action.onClick);
    banner.appendChild(actionButton);
  }

  if (dismissible) {
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', '关闭');
    closeButton.style.background = 'transparent';
    closeButton.style.border = '0';
    closeButton.style.color = 'inherit';
    closeButton.style.cursor = 'pointer';
    closeButton.style.fontSize = '16px';
    closeButton.style.lineHeight = '1';
    closeButton.style.padding = '0 2px';
    closeButton.addEventListener('click', () => {
      banner.remove();
      cleanupEmptyContainer();
    });
    banner.appendChild(closeButton);
  }

  container.appendChild(banner);
}

function clearStorageBanner(id: string) {
  if (typeof document === 'undefined') {
    return;
  }
  const existing = document.getElementById(id);
  if (existing !== null) {
    existing.remove();
    cleanupEmptyContainer();
  }
}

export function showStorageSaveError(reason: string) {
  const text = `Refined PrUn 数据保存失败：${reason}（请尽快在 XIT SET 中导出数据备份，避免刷新后丢失更改）`;
  showStorageBanner(SAVE_ERROR_BANNER_ID, text);
}

export function showExtensionReloadingNotice(options: ExtensionReloadNoticeOptions) {
  let text: string;
  if (options.stagingFailed) {
    const secretSuffix = options.secretsFailed
      ? '，且 API Key/密钥更改未能保存（为安全不会暂存密钥）'
      : '';
    text = `Refined PrUn 扩展已更新或重新加载，未能暂存未保存的更改${secretSuffix}。请先在 XIT SET 中导出数据备份，再点击“立即刷新”并确认刷新，或手动刷新页面。`;
  } else if (options.secretsFailed) {
    const stagedSuffix = options.hasStagedSnapshot
      ? '其他未保存的设置已暂存，刷新后会自动恢复；'
      : '';
    text = `Refined PrUn 扩展已更新或重新加载，API Key/密钥更改未能保存（为安全不会暂存密钥）。${stagedSuffix}请先在 XIT SET 中导出数据备份，点击“立即刷新”后重新输入密钥。`;
  } else if (options.hasStagedSnapshot) {
    text =
      'Refined PrUn 扩展已更新或重新加载，未保存的更改已暂存。请点击“立即刷新”，刷新后会自动恢复。';
  } else {
    text = 'Refined PrUn 扩展已更新或重新加载，保存功能已暂停。请点击“立即刷新”后继续使用。';
  }
  showStorageBanner(EXTENSION_RELOAD_BANNER_ID, text, false, [
    { label: '立即刷新', onClick: options.onReload },
  ]);
}

export function clearStorageSaveError() {
  clearStorageBanner(SAVE_ERROR_BANNER_ID);
}

export function showStorageLoadError(reason: string, options?: StorageLoadErrorOptions) {
  let suffix =
    '（已进入只读降级模式，自动保存已暂停以免用空白数据覆盖原存储；请刷新页面重试，或在 XIT SET 中手动导入/恢复/重置数据）';
  if (options?.loadedFromBackup === true) {
    suffix =
      '（已从本地备份以只读降级模式加载，自动保存已暂停以免覆盖原存储数据；请刷新页面重试，或在 XIT SET 中手动导入/恢复/重置数据）';
  } else if (options?.primaryStorageEmpty === true) {
    suffix =
      '（主存储中暂无数据且现有本地备份均无法迁移，已进入只读降级模式以保留原备份记录；请在 XIT SET 中手动导入/恢复备份或重置数据以恢复自动保存）';
  }
  showStorageBanner(LOAD_ERROR_BANNER_ID, `Refined PrUn 数据加载失败：${reason}${suffix}`, false);
}

export function clearStorageLoadError() {
  clearStorageBanner(LOAD_ERROR_BANNER_ID);
}
