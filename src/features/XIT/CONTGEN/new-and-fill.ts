// 通过 WebSocket 直连完成「新建合同草案并填充」与「新建空草案并交给内嵌生成器」流程。
//
// 由 CONTS/tabs/DraftTab.vue、FX/ContractSwap.vue、ORG/utils.ts 以及
// basic/inv-contract-context-menu.ts 共同复用：
//   - newContractDraftAndFill(json)：
//       1) 先解析并校验 JSON（含物料 ID 与地点编码，失败时不创建空草案）；
//       2) 依次发送 CONTRACT_DRAFTS_CREATE_DRAFT → (CONTRACT_DRAFT_SET_INFO) →
//          CONTRACT_DRAFT_SET_DRAFT_TEMPLATE → CONTRACT_DRAFT_SAVE_CONDITIONS
//          （实采协议无删除草案指令；建单后若后续步骤失败，会保留已建草案并抛出
//          带 stage / outcome / naturalId 的 ContractDraftError）；
//       3) 尝试打开 `CONTD <naturalId>` 详情窗口；落库成功与窗口是否确认打开分开返回，
//          避免窗口超时或提前关闭时误报草案创建失败。
//   - newContractDraftToGenerator(json)：
//       1) 发送 CONTRACT_DRAFTS_CREATE_DRAFT 新建空草案；
//       2) 按 naturalId 将带时间戳的待导入配置写入 `contgen-import-embed.entries`
//          （并镜像一份顶层 json/draftId/at 以兼容旧版回退读取）；
//       3) 尝试打开 `CONTD <naturalId>`，由内嵌合同生成器接管表单编辑。

import { getTileState } from '@src/store/user-data-tiles';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { matchBufferSize } from '@src/infrastructure/prun-ui/buffer-sizes';
import {
  createAndFillDraftBySocket,
  parseAndValidateDraftConfig,
  socketCreateDraft,
} from '@src/infrastructure/prun-api/contract-draft-socket';

export const EMBED_IMPORT_TTL_MS = 5 * 60_000;

export interface NewContractDraftResult {
  // 新建草案的自然编号（如 "CD-NRHS-7461"）。
  newNaturalId: string;
  // CONTD 详情窗口是否已确认打开并切入目标视图（与服务端保存成功分开报告）。
  bufferOpened: boolean;
  // 窗口未能确认打开时的原因；此时草案已存在于服务端，可手动打开 CONTD <newNaturalId>。
  bufferError?: string;
}

export interface ContgenEmbedImportEntry {
  json: string;
  at: number;
}

export interface ContgenEmbedImportState extends Record<string, unknown> {
  entries?: Record<string, ContgenEmbedImportEntry | string>;
  json?: string;
  draftId?: string;
  at?: number;
}

function normalizeDraftId(draftId?: string): string | undefined {
  const trimmed = draftId?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed.toUpperCase() : undefined;
}

function isFreshTimestamp(at: unknown, now: number): boolean {
  return typeof at === 'number' && Number.isFinite(at) && now - at < EMBED_IMPORT_TTL_MS;
}

/** 清理 `contgen-import-embed` 中已超过 TTL 或格式失效的残留导入条目。 */
export function pruneExpiredEmbedImports(state: ContgenEmbedImportState, now = Date.now()): void {
  if (state.entries !== undefined) {
    if (
      typeof state.entries !== 'object' ||
      state.entries === null ||
      Array.isArray(state.entries)
    ) {
      delete state.entries;
    } else {
      for (const [key, entry] of Object.entries(state.entries)) {
        if (
          typeof entry !== 'object' ||
          entry === null ||
          typeof entry.json !== 'string' ||
          entry.json.length === 0 ||
          !isFreshTimestamp(entry.at, now)
        ) {
          delete state.entries[key];
        }
      }
      if (Object.keys(state.entries).length === 0) {
        delete state.entries;
      }
    }
  }
  if (
    state.json !== undefined &&
    (typeof state.json !== 'string' || state.json.length === 0 || !isFreshTimestamp(state.at, now))
  ) {
    delete state.json;
    delete state.draftId;
    delete state.at;
  }
}

function promoteNewestEntryToTopLevel(state: ContgenEmbedImportState): void {
  if (!state.entries) {
    return;
  }
  let newestKey: string | undefined;
  let newestEntry: ContgenEmbedImportEntry | undefined;
  for (const [key, entry] of Object.entries(state.entries)) {
    if (typeof entry !== 'object' || entry === null || entry.json.length === 0) {
      continue;
    }
    if (newestEntry === undefined || entry.at >= newestEntry.at) {
      newestKey = key;
      newestEntry = entry;
    }
  }
  if (newestKey !== undefined && newestEntry !== undefined) {
    state.json = newestEntry.json;
    state.draftId = newestKey;
    state.at = newestEntry.at;
  }
}

/**
 * 消费指定草案的待导入配置（由内嵌合同生成器 DraftForm 在挂载时调用）。
 * 会顺带清理所有已过期的残留条目；过期或不属于当前草案的条目不会被应用。
 */
export function consumeContgenEmbedImport(
  draftId: string | undefined,
  now = Date.now(),
): string | undefined {
  const pending = getTileState<ContgenEmbedImportState>('contgen-import-embed');
  pruneExpiredEmbedImports(pending, now);

  const normalizedId = normalizeDraftId(draftId);
  if (normalizedId !== undefined && pending.entries !== undefined) {
    const matchedKey = Object.keys(pending.entries).find(
      key => normalizeDraftId(key) === normalizedId,
    );
    if (matchedKey !== undefined) {
      const entry = pending.entries[matchedKey];
      delete pending.entries[matchedKey];
      if (Object.keys(pending.entries).length === 0) {
        delete pending.entries;
      }
      // 同步清理为兼容旧版回退而镜像的顶层字段；若队列中仍有未过期条目则回填最新一条。
      if (normalizeDraftId(pending.draftId) === normalizedId) {
        delete pending.json;
        delete pending.draftId;
        delete pending.at;
        promoteNewestEntryToTopLevel(pending);
      }
      if (typeof entry === 'object' && entry !== null && entry.json.length > 0) {
        return entry.json;
      }
    }
  }

  if (typeof pending.json !== 'string' || pending.json.length === 0) {
    return undefined;
  }
  const pendingDraftId = normalizeDraftId(pending.draftId);
  if (pendingDraftId !== undefined && pendingDraftId !== normalizedId) {
    return undefined;
  }
  const json = pending.json;
  delete pending.json;
  delete pending.draftId;
  delete pending.at;
  return json;
}

export async function openContractDraftBuffer(
  naturalId: string,
): Promise<{ bufferOpened: boolean; bufferError?: string }> {
  const command = `CONTD ${naturalId}`;
  try {
    const windowEl = await showBuffer(command, {
      autoClose: false,
      size: matchBufferSize(command),
    });
    if (windowEl !== undefined) {
      if (!windowEl.isConnected) {
        return { bufferOpened: false, bufferError: '窗口在打开后已关闭' };
      }
      if (typeof C !== 'undefined') {
        if (
          C.PanelSelector?.input &&
          windowEl.querySelector(`.${C.PanelSelector.input}`) !== null
        ) {
          return { bufferOpened: false, bufferError: `窗口未能切换至 ${command}` };
        }
        if (C.Tile?.warning && windowEl.querySelector(`.${C.Tile.warning}`) !== null) {
          return { bufferOpened: false, bufferError: `窗口打开时出现警告（${command}）` };
        }
        if (C.Tile?.tile && windowEl.querySelector(`.${C.Tile.tile}`) === null) {
          return { bufferOpened: false, bufferError: `窗口未加载磁贴（${command}）` };
        }
      }
    }
    return { bufferOpened: true };
  } catch (e) {
    return {
      bufferOpened: false,
      bufferError: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * 通过 WebSocket 新建合同草案、写入名称与模板并保存条件，随后尝试打开 `CONTD <naturalId>`。
 * 保存成功与窗口是否确认打开通过 `bufferOpened` 分开报告，窗口异常不会掩盖已保存的草案编号。
 */
export async function newContractDraftAndFill(json: string): Promise<NewContractDraftResult> {
  const config = parseAndValidateDraftConfig(json);
  const draft = await createAndFillDraftBySocket(config);
  const openResult = await openContractDraftBuffer(draft.naturalId);
  return { newNaturalId: draft.naturalId, ...openResult };
}

/**
 * 通过 WebSocket 新建空草案并尝试打开 `CONTD <naturalId>`，将物料与数量交给内嵌合同生成器编辑。
 * INV 右键「发送到合同草案」走此路径。
 */
export async function newContractDraftToGenerator(json: string): Promise<NewContractDraftResult> {
  // 建单前校验 JSON 可解析，避免异常输入在服务端留下无用的空草案。
  JSON.parse(json);
  const created = await socketCreateDraft();
  const workspace = getTileState<ContgenEmbedImportState>('contgen-import-embed');
  const now = Date.now();
  pruneExpiredEmbedImports(workspace, now);
  workspace.entries ??= {};
  const key = normalizeDraftId(created.naturalId) ?? created.naturalId;
  workspace.entries[key] = { json, at: now };
  // 镜像最新条目到旧版顶层字段，避免在单个待消费导入期间回退到旧版本后丢失交接；
  // 若顶层已存在未进入 entries 的旧格式待消费条目，则不覆盖它。
  const topLevelId = normalizeDraftId(workspace.draftId);
  const hasUnmirroredLegacyTopLevel =
    typeof workspace.json === 'string' &&
    workspace.json.length > 0 &&
    (topLevelId === undefined ||
      !Object.keys(workspace.entries).some(k => normalizeDraftId(k) === topLevelId));
  if (!hasUnmirroredLegacyTopLevel) {
    workspace.json = json;
    workspace.draftId = key;
    workspace.at = now;
  }
  const openResult = await openContractDraftBuffer(created.naturalId);
  return { newNaturalId: created.naturalId, ...openResult };
}
