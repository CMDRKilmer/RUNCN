// Helper that drives the "create a new contract draft and auto-fill
// it" flow end-to-end. Shared between CONTS/tabs/DraftTab.vue (form-driven
// generation) and ORG/utils.ts (task-driven generation): both
// produce a contract JSON, both want the same UX — a fresh draft
// opened in CONTD with the fields pre-filled.
//
// The flow is:
//
//   1. Park the JSON on the 'contgen-output' workspace key. The
//      contd-auto-fill feature reads this on every CONTD panel
//      mount, so it works regardless of whether a panel is already
//      open or we have to create one.
//
//   2. Make sure a CONTD list panel is open. We always use the
//      list view (no parameter) because the "新建" button lives
//      there — the detailed view (CONTD <naturalId>) only has the
//      per-draft editing tools.
//
//   3. Click PrUn's native "新建" button. This is the same button
//      a player would press; the server then pushes a
//      CONTRACT_DRAFTS_DRAFT message containing the new naturalId.
//
//   4. Wait for the new naturalId to appear in
//      contractDraftsStore. We snapshot the known IDs first so
//      we can distinguish "freshly created" from "already there
//      from a previous tab/session".
//
//   5. Switch the same list panel to the new draft's detailed
//      view. PrUn re-renders the panel in place, which causes
//      contd-auto-fill's onTileReady to inject the JSON auto-fill
//      panel and run the fill (it also auto-clicks the "填写"
//      button when it sees the contgen-output workspace key is
//      populated — see contd-auto-fill.ts).
//
// Why we don't dispatch a "create draft" client message directly:
// we don't know PrUn's private message name. Driving the UI keeps
// us on the supported path and survives future PrUn client
// changes that only ever adjust the button, not the protocol.

import { getTileState } from '@src/store/user-data-tiles';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import tiles from '@src/infrastructure/prun-ui/tiles';
import { UI_TILES_CHANGE_COMMAND } from '@src/infrastructure/prun-api/client-messages';
import { dispatchClientPrunMessage } from '@src/infrastructure/prun-api/prun-api-listener';
import { contractDraftsStore } from '@src/infrastructure/prun-api/data/contract-drafts';
import { clickElement } from '@src/utils/dom';
import { sleep } from '@src/utils/sleep';

// Localized text of the "New Draft" button on the CONTD list view.
// The in-game text is localized — only "新建" was confirmed in
// devtools. Other locales are best-effort: if a user sees nothing
// happen, the most likely cause is a missing entry here. We rely on
// the ActionBar position (not row <td> buttons) to disambiguate
// from the per-row "查看 / 复制 / 删除" buttons.
const NEW_DRAFT_LABELS = [
  '新建', // zh — confirmed in devtools
  'New Draft', // en
  'Neuer Entwurf', // de (likely)
  'Nouveau brouillon', // fr (likely)
  'Nuevo borrador', // es (likely)
];

// Returns the first button inside `actionBar` whose trimmed text
// matches a known "New Draft" label, or null if none is present.
function findNewDraftButton(actionBar: HTMLElement): HTMLButtonElement | null {
  for (const btn of Array.from(actionBar.querySelectorAll('button'))) {
    const text = (btn.textContent ?? '').trim();
    if (NEW_DRAFT_LABELS.includes(text)) {
      return btn;
    }
  }
  return null;
}

// Polls `produce()` until it returns a non-null/non-undefined value
// or the timeout elapses. Used to wait for DOM/store conditions
// after a DOM mutation we don't have a proper event for. Each poll
// re-evaluates `produce()` so we always see fresh data.
async function waitForStore<T>(
  produce: () => T | null | undefined,
  description: string,
  timeoutMs = 10000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = produce();
    if (value !== null && value !== undefined) {
      return value as T;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await sleep(50);
  }
}

export interface NewContractDraftResult {
  // The naturalId of the freshly-created draft (e.g. "CD-NRHS-7461").
  newNaturalId: string;
}

/**
 * 创建流程串行化。
 *
 * `createDraftAndOpen` 靠「调用开始时记下的已知草案快照」来认出刚建好的那一张。
 * 两次发送如果挤在一起，而第一张新草案还没进入 store，两次快照都不含它，于是
 * 两次都会认它是「自己要的」——结果共用同一张草案，后一次的 JSON 覆盖前一次，
 * 前一次的物料丢失，还多出一张没人填的空草案。
 *
 * 排队执行即可：后一次要等前一次拿到 naturalId 之后才开始取快照。
 */
let draftCreationQueue: Promise<unknown> = Promise.resolve();

function serializeDraftCreation<T>(task: () => Promise<T>): Promise<T> {
  const result = draftCreationQueue.then(task, task);
  // 前一次失败不能卡住后面的调用。
  draftCreationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

// Drives the "create a new contract draft and auto-fill it" flow.
// See the file header for the rationale. Throws on any failure —
// callers should be prepared to surface the error to the user.
//
// `json` is the contract JSON string that will be parked on the
// contgen-output workspace key. The auto-fill panel reads it on
// mount; the value is consumed and cleared by the consumer, so a
// second call without re-mounting the panel leaves the previous
// draft untouched.
export async function newContractDraftAndFill(json: string): Promise<NewContractDraftResult> {
  return serializeDraftCreation(() => createDraftAndOpen(json, 'contgen-output'));
}

/**
 * 新建一张草案、切到详情视图，把 JSON 交给「内嵌的合同生成器」而不是自动填表。
 *
 * 与 newContractDraftAndFill 的区别只在最后一步：
 *   - 那个写 `contgen-output`，由 contd-auto-fill 直接填进草案字段；
 *   - 这个写 `contgen-import-embed`，由 CONTD 详情里内嵌的 CONTGEN 读走，
 *     把物料与数量摆进生成器表单，玩家可以自己再改数量 / 价格后点填充。
 *
 * INV 右键「发送到合同生成器」走的就是这条路径：先有草案，才有生成器可接收。
 */
export async function newContractDraftToGenerator(json: string): Promise<NewContractDraftResult> {
  return serializeDraftCreation(() => createDraftAndOpen(json, 'contgen-import-embed'));
}

async function createDraftAndOpen(
  json: string,
  workspaceKey: 'contgen-output' | 'contgen-import-embed',
): Promise<NewContractDraftResult> {
  // Snapshot the naturalIds we already know about so we can detect
  // the freshly-created one when the server pushes the
  // CONTRACT_DRAFTS_DRAFT message.
  const knownNaturalIds = new Set<string>(
    (contractDraftsStore.all.value ?? []).map(d => d.naturalId),
  );
  // Make sure a CONTD list panel is open. showBuffer focuses an
  // existing one or opens a new one — the call returns once the
  // Window div is mounted, but the TileFrame registration (which
  // populates activeTiles) happens in a microtask after the DOM
  // mutation. We poll for the tile to be ready.
  await showBuffer('CONTD');
  // tiles.find('CONTD') only matches tiles whose fullCommand is
  // exactly "CONTD" (no parameter) — i.e. the list view, not an
  // individual draft. We need that one because that's where the
  // "新建" button lives.
  const listTile = await waitForStore(
    () => tiles.find('CONTD').find(t => !t.docked),
    'CONTD 列表面板注册',
  );
  // The ActionBar (containing the "新建" button) is rendered by
  // React after the tile frame is mounted. Wait for it.
  const actionBar = await waitForStore(
    () => _$(listTile.anchor, C.ActionBar.container) as HTMLElement | null,
    'CONTD ActionBar',
  );
  const newBtn = await waitForStore(() => findNewDraftButton(actionBar), 'CONTD 「新建」按钮');
  await clickElement(newBtn);
  // The server pushes a CONTRACT_DRAFTS_DRAFT message containing
  // the new draft's naturalId. Watch the store for any naturalId
  // we haven't seen before.
  const newNaturalId = await waitForStore(() => {
    const fresh = (contractDraftsStore.all.value ?? []).find(
      d => !knownNaturalIds.has(d.naturalId),
    );
    return fresh?.naturalId ?? null;
  }, '新合同草稿 naturalId');
  // Park the JSON right before switching the panel, and tag it with the
  // target draft. 场里可能还开着别的 CONTD 详情磁贴，它的自动填充面板一旦先
  // 挂载就会把这个 key 抢过去、填到别人草案上；带上 draftId 后只有目标磁贴
  // （命令为 `CONTD <naturalId>`）才会消费。写入必须早于 switch，因为消费端
  // 是同步读 key 的。
  const workspace = getTileState<{ json?: string; draftId?: string; at?: number }>(workspaceKey);
  workspace.json = json;
  workspace.draftId = newNaturalId;
  workspace.at = Date.now();
  // Switch the same list panel to the new draft's detailed view.
  // PrUn re-renders the panel in place, which causes
  // contd-auto-fill's onTileReady to inject the JSON auto-fill
  // panel and run the fill (and auto-click "填写" because the
  // contgen-output key was just populated by us).
  dispatchClientPrunMessage(UI_TILES_CHANGE_COMMAND(listTile.id, `CONTD ${newNaturalId}`));
  return { newNaturalId };
}
