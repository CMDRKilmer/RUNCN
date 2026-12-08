const BANNER_ID = 'rp-storage-save-error-banner';

export function showStorageSaveError(reason: string) {
  if (typeof document === 'undefined' || document.body === null) {
    return;
  }
  const text = `Refined PrUn 数据保存失败：${reason}（请尽快在 XIT SET 中导出数据备份，避免刷新后丢失更改）`;
  const existing = document.getElementById(BANNER_ID);
  if (existing !== null) {
    const messageEl = existing.querySelector('[data-rp-storage-error-message]');
    if (messageEl !== null) {
      messageEl.textContent = text;
    }
    return;
  }

  const banner = document.createElement('div');
  banner.id = BANNER_ID;
  banner.setAttribute('role', 'alert');
  banner.style.position = 'fixed';
  banner.style.top = '12px';
  banner.style.right = '12px';
  banner.style.zIndex = '999999';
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
  messageEl.textContent = text;
  banner.appendChild(messageEl);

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
  });
  banner.appendChild(closeButton);

  document.body.appendChild(banner);
}

export function clearStorageSaveError() {
  if (typeof document === 'undefined') {
    return;
  }
  const existing = document.getElementById(BANNER_ID);
  if (existing !== null) {
    existing.remove();
  }
}
