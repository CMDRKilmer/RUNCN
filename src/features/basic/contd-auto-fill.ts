// 通过 WebSocket 直接向当前 CONTD 合同草案写入 JSON 配置（替代旧的 DOM 模拟填表）。
// 既为内嵌合同生成器（advanced/contd-embed-contgen）提供 fillDraft(tile, json)，
// 也在未启用内嵌生成器（如 BASIC 模式）时在 CONTD 表头提供手动「JSON 配置」输入框。

import { contractDraftsStore } from '@src/infrastructure/prun-api/data/contract-drafts';
import {
  applyDraftConfigBySocket,
  parseAndValidateDraftConfig,
} from '@src/infrastructure/prun-api/contract-draft-socket';
import { getI18nValue } from '@src/infrastructure/prun-ui/i18n';
import $style from './contd-auto-fill.module.css';

const MARKER = 'data-rprun-auto-fill';

// 嵌入版 CONTGEN 容器（advanced/contd-embed-contgen 挂载时）的标记。旧「JSON 配置」
// 面板只在生成器确实在场时才隐藏，确保 BASIC 模式或关闭嵌入功能时仍保留手动入口。
const EMBED_MARKER = '[data-rp-contd-embed-contgen]';
// 标记面板因嵌入生成器在场而隐藏，以及当前行是否显示错误提示：
// hideLegacyPanel 若晚于报错触发，不能吞掉失败原因；错误清除后再自动收起。
const HIDDEN_BY_EMBED = 'data-rprun-legacy-hidden';
const STATUS_ERROR = 'data-rprun-status-error';

let nextPanelInputId = 0;

// 在 React 重绘表头期间保留用户粘贴在手动输入框里的 JSON。
const panelJsonCache = new Map<string, string>();

function isContractNotesLabel(label: Element): boolean {
  const text = label.textContent?.trim() ?? '';
  return text === '合同注解' || text === getI18nValue('Contract.notes', 'Contract Notes');
}

function findNotesRow(headerForm: HTMLElement): HTMLElement | undefined {
  // 表头行既可能是 containerPassive 也可能是 containerActive（可编辑注解），
  // 且标签有时是无 FormComponent__label 类名的原生 <label>；与原 findLabeledInput 口径保持一致。
  const labels = new Set<Element>([
    ..._$$(headerForm, C.FormComponent.label),
    ...headerForm.querySelectorAll('label'),
  ]);
  for (const label of labels) {
    if (!isContractNotesLabel(label)) {
      continue;
    }
    const row =
      label.closest(`.${C.FormComponent.containerPassive}`) ??
      label.closest(`.${C.FormComponent.containerActive}`);
    if (row) {
      return row as HTMLElement;
    }
  }
  return undefined;
}

function readHeaderPreamble(tile: PrunTile): string | undefined {
  const headerForm = _$(tile.anchor, C.Draft.form);
  if (headerForm === undefined) {
    return undefined;
  }
  const notesRow = findNotesRow(headerForm);
  if (notesRow === undefined) {
    return undefined;
  }
  const input = notesRow.querySelector<HTMLTextAreaElement | HTMLInputElement>(
    'textarea, input[type="text"], input:not([type])',
  );
  return input !== null ? input.value : undefined;
}

/**
 * 将合同 JSON 通过 WebSocket 直接写入当前打开的 CONTD 草案（名称 → 模板 → 保存条件）。
 * 内嵌合同生成器的「填充当前草案」与手动「JSON 配置」面板共用此入口。
 */
export async function fillDraft(tile: PrunTile, json: string): Promise<void> {
  const naturalId = tile.parameter?.trim();
  if (!naturalId) {
    throw new Error('当前窗口不是合同草案详情视图');
  }
  const draft = contractDraftsStore.getByNaturalId(naturalId);
  if (!draft) {
    throw new Error(`未找到合同草案 ${naturalId}，请稍后重试或刷新页面`);
  }
  const config = parseAndValidateDraftConfig(json);
  const livePreamble = readHeaderPreamble(tile);
  await applyDraftConfigBySocket(draft, config, {
    ...(livePreamble !== undefined ? { preamble: livePreamble } : {}),
    getLatestDraft: () => contractDraftsStore.getByNaturalId(naturalId),
  });
}

/**
 * 隐藏旧「JSON 配置」手动面板。由嵌入生成器（advanced/contd-embed-contgen）挂载后调用。
 * 只加 class 不移动节点，避免 React 卸载/重绘表头时抛出 NotFoundError。
 */
export function hideLegacyPanel(root: ParentNode): void {
  for (const row of root.querySelectorAll<HTMLElement>(`[${MARKER}]`)) {
    row.setAttribute(HIDDEN_BY_EMBED, 'true');
    if (row.hasAttribute(STATUS_ERROR)) {
      continue;
    }
    row.classList.add($style.hiddenLegacy);
  }
}

function buildPanel(tile: PrunTile) {
  const row = document.createElement('div');
  const hasEmbeddedGenerator = tile.anchor.querySelector(EMBED_MARKER) !== null;
  row.className = [
    C.FormComponent.containerPassive,
    C.forms.passive,
    C.forms.formComponent,
    hasEmbeddedGenerator ? $style.hiddenLegacy : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  row.setAttribute(MARKER, 'true');
  if (hasEmbeddedGenerator) {
    row.setAttribute(HIDDEN_BY_EMBED, 'true');
  }

  const inputId = `rprun-contd-json-${nextPanelInputId++}`;
  const label = document.createElement('label');
  label.className = `${C.FormComponent.label} ${C.fonts.fontRegular} ${C.type.typeRegular}`;
  label.htmlFor = inputId;
  label.textContent = 'JSON 配置';
  row.appendChild(label);

  const inputWrap = document.createElement('div');
  inputWrap.className = `${C.FormComponent.input} ${C.forms.input} ${$style.input}`;

  const textarea = document.createElement('textarea');
  textarea.id = inputId;
  textarea.className = $style.textarea;
  textarea.placeholder = 'Enter contract configuration as JSON';
  textarea.spellcheck = false;
  inputWrap.appendChild(textarea);

  const jsonCacheKey = tile.command;
  textarea.value = panelJsonCache.get(jsonCacheKey) ?? '';
  textarea.addEventListener('input', () => {
    panelJsonCache.set(jsonCacheKey, textarea.value);
  });

  const controls = document.createElement('div');
  controls.className = $style.controls;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = `${C.Button.btn} ${C.Button.dark} ${$style.button}`;
  button.textContent = '填写';
  controls.appendChild(button);

  const status = document.createElement('span');
  status.className = $style.status;
  controls.appendChild(status);

  inputWrap.appendChild(controls);
  row.appendChild(inputWrap);

  function setStatus(text: string, isError = false, keepVisible = false) {
    status.textContent = text;
    status.classList.toggle($style.error, isError);
    row.toggleAttribute(STATUS_ERROR, isError);
    if (row.hasAttribute(HIDDEN_BY_EMBED)) {
      row.classList.toggle($style.hiddenLegacy, !isError && !keepVisible);
    }
  }

  button.addEventListener('click', async () => {
    const raw = textarea.value.trim();
    if (!raw) {
      setStatus('JSON is empty', true);
      return;
    }
    button.setAttribute('disabled', '');
    // 错误重试期间保持面板可见，避免提交中整行突然闪隐；成功后 setStatus('Done') 再收起。
    setStatus('Applying…', false, row.hasAttribute(STATUS_ERROR));
    try {
      await fillDraft(tile, raw);
      setStatus('Done');
      panelJsonCache.delete(jsonCacheKey);
    } catch (e) {
      setStatus(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
    } finally {
      button.removeAttribute('disabled');
    }
  });

  const headerForm = _$(tile.anchor, C.Draft.form);
  const notesRow = headerForm !== undefined ? findNotesRow(headerForm) : undefined;
  if (notesRow !== undefined && notesRow.parentElement !== null) {
    notesRow.after(row);
  } else if (headerForm !== undefined) {
    headerForm.appendChild(row);
  } else {
    tile.frame.prepend(row);
  }
}

function onTileReady(tile: PrunTile) {
  if (!tile.parameter) {
    return;
  }
  subscribe($$(tile.anchor, C.SectionHeader.container), sectionHeader => {
    if (sectionHeader.closest(`.${C.Overlay.overlay}`) !== null) {
      return;
    }
    const existing = tile.anchor.querySelector(`[${MARKER}]`);
    if (existing !== null) {
      if (existing.parentElement !== null) {
        return;
      }
      existing.remove();
    }
    buildPanel(tile);
  });
}

function init() {
  tiles.observe('CONTD', onTileReady);
}

features.add(import.meta.url, init, 'CONTD：粘贴 JSON 通过 WebSocket 一键填充草案。');
