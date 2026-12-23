import { McpBridgeError, type McpToolDefinition } from '@src/infrastructure/mcp/bridge';
import { contractsStore } from '@src/infrastructure/prun-api/data/contracts';
import { contractDraftsStore } from '@src/infrastructure/prun-api/data/contract-drafts';
import {
  partnerCurrentConditions,
  selfCurrentConditions,
  selfNonCurrentConditions,
} from '@src/core/balance/contract-conditions';
import { buildShipmentIndex, getDepartTargets, openSfcAndFill } from '@src/core/contract-shipment';
import {
  confirmAllConditionsInRoot,
  findDoneButton,
  findTerminateButton,
} from '@src/core/contract-confirm';
import { calculateContractTotals } from '@src/features/XIT/CONTS/utils';
import {
  getLedgerOutstanding,
  getPartnerKey,
  getPartnerLabel,
} from '@src/features/XIT/CONTS/summaries';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { matchBufferSize } from '@src/infrastructure/prun-ui/buffer-sizes';
import { sleep } from '@src/utils/sleep';
import { optBoolean, optString, sanitizeJson } from './helpers';
import {
  type ContractCategoryFilter,
  diffContractConditions,
  getActionableSelfConditions,
  isConditionActionableForSelf,
  isContractActiveStatus,
  matchesContractCategory,
  matchesContractSearch,
  normalizeContractStatusFilter,
  requireContractDraftsStoreReady,
  requireContractsStoreReady,
  resolveContractFromList,
  snapshotContractConditions,
  summarizeCondition,
  summarizeContractDetail,
  summarizeContractRollups,
  summarizeContractRow,
  summarizeContractTotalsByCurrency,
  summarizeDraft,
} from './contract-helpers';

const VALID_CATEGORIES = new Set<ContractCategoryFilter>([
  'all',
  'accept',
  'haul',
  'loan',
  'faction',
]);

const FULFILL_DOM_CAVEAT =
  'Uses CONT DOM button matching (/^完成/) and success toast (/操作成功/) from cont-confirm-all.ts; does not support English UI button labels, cannot target individual conditionId values, and has no WebSocket ACK guarantee. Check before/after status diff to verify actual results.';

const CONFIRM_SETTLE_DELAY_MS = 500;
const CONT_RENDER_TIMEOUT_MS = 8000;
const CONT_RENDER_POLL_MS = 120;

let fulfillInFlight = false;

function ensureContWindowUsable(
  windowEl: HTMLDivElement | undefined,
  command: string,
): HTMLElement {
  if (windowEl === undefined) {
    throw new McpBridgeError('BUFFER_UNAVAILABLE', `无法打开 ${command} 窗口`);
  }
  if (!windowEl.isConnected) {
    throw new McpBridgeError('BUFFER_UNAVAILABLE', `窗口 ${command} 在打开后已关闭`);
  }
  if (typeof C !== 'undefined') {
    if (C.PanelSelector?.input && windowEl.querySelector(`.${C.PanelSelector.input}`) !== null) {
      throw new McpBridgeError('BUFFER_UNAVAILABLE', `窗口未能切换至 ${command}`);
    }
    if (C.Tile?.warning && windowEl.querySelector(`.${C.Tile.warning}`) !== null) {
      throw new McpBridgeError('BUFFER_UNAVAILABLE', `窗口 ${command} 打开时出现警告`);
    }
    if (C.Tile?.tile) {
      const tileEl = windowEl.querySelector<HTMLElement>(`.${C.Tile.tile}`);
      if (tileEl === null) {
        throw new McpBridgeError('BUFFER_UNAVAILABLE', `窗口未加载磁贴（${command}）`);
      }
      // DOM hierarchy (tiles.ts): windowEl -> C.Tile.tile -> C.TileFrame.frame -> C.TileFrame.anchor.
      // Match cont-confirm-all.ts by scoping clicks/toast traversal to tile.anchor when mounted.
      if (C.TileFrame?.anchor) {
        const anchorEl = tileEl.querySelector<HTMLElement>(`.${C.TileFrame.anchor}`);
        if (anchorEl !== null) {
          return anchorEl;
        }
      }
      return tileEl;
    }
  }
  return windowEl;
}

async function waitForContActionButtons(
  windowEl: HTMLDivElement,
  command: string,
): Promise<HTMLElement> {
  const deadline = Date.now() + CONT_RENDER_TIMEOUT_MS;
  while (true) {
    const scope = ensureContWindowUsable(windowEl, command);
    if (findDoneButton(scope) !== undefined || findTerminateButton(scope) !== undefined) {
      return scope;
    }
    if (Date.now() >= deadline) {
      return scope;
    }
    await sleep(CONT_RENDER_POLL_MS);
  }
}

export function createContractTools(): McpToolDefinition[] {
  return [
    {
      name: 'prun_contracts_list',
      requiresWrite: false,
      handler: params => {
        requireContractsStoreReady(contractsStore.fetched.value, contractsStore.all.value);

        const statusFilter = normalizeContractStatusFilter(params.status);
        const rawCategory = (optString(params, 'category') ?? 'all').toLowerCase();
        if (!VALID_CATEGORIES.has(rawCategory as ContractCategoryFilter)) {
          throw new McpBridgeError(
            'INVALID_PARAMS',
            '参数 category 必须是 all / accept / haul / loan / faction',
          );
        }
        const category = rawCategory as ContractCategoryFilter;
        const rawParty = optString(params, 'party')?.toUpperCase();
        if (rawParty !== undefined && rawParty !== 'CUSTOMER' && rawParty !== 'PROVIDER') {
          throw new McpBridgeError('INVALID_PARAMS', '参数 party 必须是 CUSTOMER 或 PROVIDER');
        }
        const partner = optString(params, 'partner')?.toLowerCase();
        const search = optString(params, 'search');
        const includeTotals = optBoolean(params, 'includeTotals') ?? true;
        const includeSummary = optBoolean(params, 'includeSummary') ?? false;

        const all = contractsStore.all.value ?? [];
        const filtered = all.filter(contract => {
          if (!statusFilter.has(contract.status)) {
            return false;
          }
          if (!matchesContractCategory(contract, category)) {
            return false;
          }
          if (rawParty !== undefined && contract.party !== rawParty) {
            return false;
          }
          if (partner !== undefined) {
            const pKey = getPartnerKey(contract.partner).toLowerCase();
            const pLabel = getPartnerLabel(contract.partner).toLowerCase();
            if (!pKey.includes(partner) && !pLabel.includes(partner)) {
              return false;
            }
          }
          if (search !== undefined && !matchesContractSearch(contract, search)) {
            return false;
          }
          return true;
        });

        const shipmentIndex = buildShipmentIndex();
        const now = Date.now();
        const rows = filtered.map(contract => summarizeContractRow(contract, shipmentIndex, now));

        return sanitizeJson({
          count: rows.length,
          totalStored: all.length,
          statuses: [...statusFilter],
          category,
          contracts: rows,
          ...(includeTotals
            ? {
                totals: calculateContractTotals(filtered),
                totalsByCurrency: summarizeContractTotalsByCurrency(filtered),
              }
            : {}),
          ...(includeSummary ? { summary: summarizeContractRollups(filtered) } : {}),
        });
      },
    },
    {
      name: 'prun_contracts_get',
      requiresWrite: false,
      handler: params => {
        requireContractsStoreReady(contractsStore.fetched.value, contractsStore.all.value);
        const contractId = optString(params, 'contractId');
        const localId = optString(params, 'localId');
        const contract = resolveContractFromList(contractsStore.all.value ?? [], {
          contractId,
          localId,
        });
        const shipmentIndex = buildShipmentIndex();
        return sanitizeJson(summarizeContractDetail(contract, shipmentIndex, Date.now()));
      },
    },
    {
      name: 'prun_contracts_pending_actions',
      requiresWrite: false,
      handler: params => {
        requireContractsStoreReady(contractsStore.fetched.value, contractsStore.all.value);
        const includeUpcoming = optBoolean(params, 'includeUpcoming') ?? false;
        const includePartner = optBoolean(params, 'includePartner') ?? false;
        const includeLedger = optBoolean(params, 'includeLedger') ?? false;
        const partner = optString(params, 'partner')?.toLowerCase();

        const now = Date.now();
        const matchesPartner = (contract: PrunApi.Contract) => {
          if (partner === undefined) {
            return true;
          }
          const key = getPartnerKey(contract.partner).toLowerCase();
          const label = getPartnerLabel(contract.partner).toLowerCase();
          return key.includes(partner) || label.includes(partner);
        };

        const actionable = (selfCurrentConditions.value ?? [])
          .filter(x => matchesPartner(x.contract))
          .filter(x => isConditionActionableForSelf(x.contract, x.condition))
          .map(x => ({
            contractId: x.contract.id,
            localId: x.contract.localId,
            contractName: x.contract.name,
            partner: getPartnerLabel(x.contract.partner),
            condition: summarizeCondition(x.contract, x.condition, now),
          }));

        const overdueCount = actionable.filter(x => x.condition.overdue).length;

        const upcoming = includeUpcoming
          ? (selfNonCurrentConditions.value ?? [])
              .filter(x => matchesPartner(x.contract))
              .map(x => ({
                contractId: x.contract.id,
                localId: x.contract.localId,
                contractName: x.contract.name,
                partner: getPartnerLabel(x.contract.partner),
                condition: summarizeCondition(x.contract, x.condition, now),
              }))
          : undefined;

        const partnerCurrent = includePartner
          ? (partnerCurrentConditions.value ?? [])
              .filter(x => matchesPartner(x.contract))
              .map(x => ({
                contractId: x.contract.id,
                localId: x.contract.localId,
                contractName: x.contract.name,
                partner: getPartnerLabel(x.contract.partner),
                condition: summarizeCondition(x.contract, x.condition, now),
              }))
          : undefined;

        const ledgerOutstanding = includeLedger
          ? getLedgerOutstanding((contractsStore.active.value ?? []).filter(matchesPartner)).map(
              item => ({
                contractId: item.contract.id,
                localId: item.contract.localId,
                partner: getPartnerLabel(item.contract.partner),
                conditionId: item.condition.id,
                conditionType: item.condition.type,
                action: item.action,
                detail: item.detail,
                isPayable: item.isPayable ?? false,
              }),
            )
          : undefined;

        return sanitizeJson({
          actionableCount: actionable.length,
          overdueCount,
          actionable,
          ...(upcoming !== undefined ? { upcomingCount: upcoming.length, upcoming } : {}),
          ...(partnerCurrent !== undefined
            ? { partnerCurrentCount: partnerCurrent.length, partnerCurrent }
            : {}),
          ...(ledgerOutstanding !== undefined
            ? { ledgerOutstandingCount: ledgerOutstanding.length, ledgerOutstanding }
            : {}),
        });
      },
    },
    {
      name: 'prun_contracts_list_drafts',
      requiresWrite: false,
      handler: params => {
        const naturalId = optString(params, 'naturalId');
        const fetched = contractDraftsStore.fetched.value;
        const all = contractDraftsStore.all.value;

        if (naturalId !== undefined) {
          const single = contractDraftsStore.getByNaturalId(naturalId);
          if (single === undefined) {
            if (!fetched && (all === undefined || all.length === 0)) {
              requireContractDraftsStoreReady(fetched, all);
            }
            throw new McpBridgeError('NOT_FOUND', `未找到合同草案：${naturalId}`);
          }
          return sanitizeJson({
            count: 1,
            listIncomplete: !fetched,
            ...(fetched
              ? {}
              : {
                  warning:
                    '仅从单条草案缓存返回，完整草案列表尚未加载；如需查看全部草案请先打开 CONTD。',
                }),
            drafts: [summarizeDraft(single)],
          });
        }

        requireContractDraftsStoreReady(fetched, all);
        const drafts = (all ?? []).map(summarizeDraft);
        return sanitizeJson({
          count: drafts.length,
          listIncomplete: false,
          drafts,
        });
      },
    },
    {
      name: 'prun_contracts_prepare_depart',
      requiresWrite: true,
      handler: async params => {
        requireContractsStoreReady(contractsStore.fetched.value, contractsStore.all.value);
        const contractId = optString(params, 'contractId');
        const localId = optString(params, 'localId');
        const conditionId = optString(params, 'conditionId');
        const registration = optString(params, 'registration')?.toUpperCase();

        const contract = resolveContractFromList(contractsStore.all.value ?? [], {
          contractId,
          localId,
        });
        const targets = getDepartTargets(contract, buildShipmentIndex());
        if (targets.length === 0) {
          throw new McpBridgeError(
            'NO_DEPART_TARGET',
            `合同 ${contract.localId} 没有可起飞的我方货运交付条款`,
          );
        }

        let candidates = targets;
        if (conditionId !== undefined) {
          candidates = candidates.filter(x => x.key === conditionId);
        }
        if (registration !== undefined) {
          candidates = candidates.filter(x => x.registration?.toUpperCase() === registration);
        }
        if (candidates.length === 0) {
          throw new McpBridgeError('NOT_FOUND', `合同 ${contract.localId} 未匹配到指定起飞目标`, {
            targets,
          });
        }

        const readyTargets = candidates.filter(x => x.ready);
        if (readyTargets.length === 0) {
          throw new McpBridgeError(
            'DEPART_NOT_READY',
            `合同 ${contract.localId} 当前尚不可起飞：${candidates[0].hint}`,
            { targets: candidates },
          );
        }
        if (readyTargets.length > 1) {
          throw new McpBridgeError(
            'AMBIGUOUS_TARGET',
            `合同 ${contract.localId} 有多个可起飞目标，请传 conditionId 或 registration 指定`,
            { targets: readyTargets },
          );
        }

        const target = readyTargets[0];
        const result = await openSfcAndFill(target);
        if (!result.ok) {
          throw new McpBridgeError('OPEN_SFC_FAILED', result.message ?? '打开 SFC 失败', {
            target,
          });
        }

        return sanitizeJson({
          ok: true,
          contractId: contract.id,
          localId: contract.localId,
          conditionId: target.key,
          registration: target.registration ?? null,
          shipName: target.shipName ?? null,
          destinationId: target.destinationId,
          destinationLabel: target.destinationLabel,
          submittedFlight: false,
        });
      },
    },
    {
      name: 'prun_contracts_fulfill',
      requiresWrite: false,
      handler: async (params, ctx) => {
        const mode = (optString(params, 'mode') ?? 'preview').toLowerCase();
        if (mode !== 'preview' && mode !== 'execute') {
          throw new McpBridgeError('INVALID_PARAMS', '参数 mode 必须是 preview 或 execute');
        }
        if (mode === 'execute' && !ctx.allowWrite) {
          throw new McpBridgeError(
            'WRITE_DISABLED',
            'MCP 写操作未启用，请在 XIT SET -> MCP 中手动开启',
          );
        }
        const confirm = optBoolean(params, 'confirm') ?? false;
        if (mode === 'execute' && !confirm) {
          throw new McpBridgeError(
            'CONFIRMATION_REQUIRED',
            '执行合同履约会触发真实游戏内点击操作，请先使用 mode="preview" 核对后传入 confirm: true。',
          );
        }

        requireContractsStoreReady(contractsStore.fetched.value, contractsStore.all.value);
        const contractId = optString(params, 'contractId');
        const localId = optString(params, 'localId');
        const contract = resolveContractFromList(contractsStore.all.value ?? [], {
          contractId,
          localId,
        });

        const now = Date.now();
        const isActive = isContractActiveStatus(contract.status);
        const isOpen = contract.status === 'OPEN';
        const actionable = isActive && !isOpen ? getActionableSelfConditions(contract) : [];
        const actionableSummaries = actionable.map(cond => summarizeCondition(contract, cond, now));

        if (mode === 'preview') {
          const warnings: string[] = [];
          if (isOpen) {
            warnings.push(
              'OPEN 状态的合同需要先在游戏内接受；当前仓库无已实采的接受协议/英文选择器，prun_contracts_fulfill 仅处理进行中合同的「完成」按钮。',
            );
          } else if (!isActive) {
            warnings.push(`合同状态为 ${contract.status}，无法履约。`);
          }
          return sanitizeJson({
            mode: 'preview',
            contractId: contract.id,
            localId: contract.localId,
            status: contract.status,
            canExecute: actionable.length > 0,
            requiresConfirm: true,
            actionableCount: actionableSummaries.length,
            actionableConditions: actionableSummaries,
            domCaveat: FULFILL_DOM_CAVEAT,
            warnings,
          });
        }

        if (isOpen) {
          throw new McpBridgeError(
            'CONTRACT_OPEN',
            `合同 ${contract.localId} 处于待接受（OPEN）状态；请先在游戏内接受，本工具仅点击进行中合同的「完成」按钮。`,
          );
        }
        if (!isActive) {
          throw new McpBridgeError(
            'CONTRACT_NOT_ACTIVE',
            `合同 ${contract.localId} 状态为 ${contract.status}，无法执行履约。`,
          );
        }
        if (actionable.length === 0) {
          throw new McpBridgeError(
            'NO_ACTIONABLE_CONDITIONS',
            `合同 ${contract.localId} 当前没有前置依赖已满足的待办我方条件。`,
          );
        }
        if (fulfillInFlight) {
          throw new McpBridgeError(
            'FULFILL_BUSY',
            '当前已有另一个合同履约任务正在运行，请等待完成后重试。',
          );
        }

        fulfillInFlight = true;
        try {
          const before = snapshotContractConditions(contract);
          const command = `CONT ${contract.localId}`;
          const windowEl = await showBuffer(command, {
            autoClose: false,
            size: matchBufferSize(command),
          });
          const scopeEl = await waitForContActionButtons(windowEl!, command);

          const clickResult = await confirmAllConditionsInRoot(scopeEl);
          await sleep(CONFIRM_SETTLE_DELAY_MS);

          const updatedContract = contractsStore.getById(contract.id) ?? contract;
          const after = snapshotContractConditions(updatedContract);
          const diff = diffContractConditions(before, after);
          const warnings: string[] = [];
          if (clickResult.clicksAttempted === 0) {
            warnings.push(
              '未在 CONT 窗口中找到可点击的中文「完成」按钮（游戏界面为英文或该条款需先手动准备材料/飞船）。',
            );
          } else if (diff.changed.length === 0) {
            warnings.push(
              '已尝试点击按钮，但当前 contractsStore 状态尚未发生变化（可能是操作失败、被拦截或服务端推送尚未到达）。',
            );
          }
          if (clickResult.stoppedReason === 'max_iterations') {
            warnings.push('达到最大点击轮次上限（50），可能仍有未完成的按钮。');
          } else if (clickResult.stoppedReason === 'disconnected') {
            warnings.push('CONT 窗口在执行期间被关闭，已中止后续点击。');
          }

          return sanitizeJson({
            mode: 'execute',
            contractId: contract.id,
            localId: contract.localId,
            beforeStatus: contract.status,
            afterStatus: updatedContract.status,
            clicksAttempted: clickResult.clicksAttempted,
            toastsDismissed: clickResult.toastsDismissed,
            stoppedReason: clickResult.stoppedReason,
            before,
            after,
            changedConditions: diff.changed,
            stillPending: diff.stillPending,
            warnings,
            domCaveat: FULFILL_DOM_CAVEAT,
          });
        } finally {
          fulfillInFlight = false;
        }
      },
    },
  ];
}
