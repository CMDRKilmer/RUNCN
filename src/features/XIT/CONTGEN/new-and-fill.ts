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

export interface NewContractDraftResult {
  // 新建草案的自然编号（如 "CD-NRHS-7461"）。
  newNaturalId: string;
}

export interface ContgenEmbedImportState extends Record<string, unknown> {
  entries?: Record<string, string>;
  json?: string;
  draftId?: string;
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
  workspace.entries ??= {};
  workspace.entries[created.naturalId] = json;
  await openContractDraftBuffer(created.naturalId);
  return { newNaturalId: created.naturalId };
}
