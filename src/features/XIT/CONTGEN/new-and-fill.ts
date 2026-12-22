// 通过 WebSocket 直连完成「新建合同草案并填充」与「新建空草案并交给内嵌生成器」流程。
//
// 由 CONTS/tabs/DraftTab.vue、FX/ContractSwap.vue、ORG/utils.ts 以及
// basic/inv-contract-context-menu.ts 共同复用：
//   - newContractDraftAndFill(json)：
//       1) 先解析并校验 JSON（含物料 ID 与地点编码，失败时不创建空草案）；
//       2) 依次发送 CONTRACT_DRAFTS_CREATE_DRAFT → (CONTRACT_DRAFT_SET_INFO) →
//          CONTRACT_DRAFT_SET_DRAFT_TEMPLATE → CONTRACT_DRAFT_SAVE_CONDITIONS；
//       3) 自动打开 `CONTD <naturalId>` 详情窗口，供玩家填写接收方并发送。
//   - newContractDraftToGenerator(json)：
//       1) 发送 CONTRACT_DRAFTS_CREATE_DRAFT 新建空草案；
//       2) 按 naturalId 将待导入配置写入 `contgen-import-embed`；
//       3) 打开 `CONTD <naturalId>`，由内嵌合同生成器接管表单编辑。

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
  if (
    state.json !== undefined &&
    (typeof state.json !== 'string' ||
      state.json.length === 0 ||
      (state.at !== undefined && !isFreshTimestamp(state.at, now)))
  ) {
    delete state.json;
    delete state.draftId;
    delete state.at;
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

async function openContractDraftBuffer(naturalId: string) {
  const command = `CONTD ${naturalId}`;
  await showBuffer(command, {
    autoClose: false,
    size: matchBufferSize(command),
  });
}

/**
 * 通过 WebSocket 新建合同草案、写入名称与模板并保存条件，随后自动打开 `CONTD <naturalId>`。
 */
export async function newContractDraftAndFill(json: string): Promise<NewContractDraftResult> {
  const config = parseAndValidateDraftConfig(json);
  const draft = await createAndFillDraftBySocket(config);
  await openContractDraftBuffer(draft.naturalId);
  return { newNaturalId: draft.naturalId };
}

/**
 * 通过 WebSocket 新建空草案并打开 `CONTD <naturalId>`，将物料与数量交给内嵌合同生成器编辑。
 * INV 右键「发送到合同草案」走此路径。
 */
export async function newContractDraftToGenerator(json: string): Promise<NewContractDraftResult> {
  const created = await socketCreateDraft();
  const workspace = getTileState<ContgenEmbedImportState>('contgen-import-embed');
  const now = Date.now();
  pruneExpiredEmbedImports(workspace, now);
  workspace.entries ??= {};
  const key = normalizeDraftId(created.naturalId) ?? created.naturalId;
  workspace.entries[key] = { json, at: now };
  await openContractDraftBuffer(created.naturalId);
  return { newNaturalId: created.naturalId };
}
