import {
  type ActionAck,
  onActionAck,
  onApiMessageForce,
} from '@src/infrastructure/prun-api/data/api-messages';
import { companyContextId } from '@src/infrastructure/prun-api/data/user-data';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import { stationsStore } from '@src/infrastructure/prun-api/data/stations';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { planetsStore } from '@src/infrastructure/prun-api/data/planets';
import { encodeAddress } from '@src/infrastructure/prun-api/data/addresses';
import { sendServerMessage } from '@src/infrastructure/prun-api/socket-io-middleware';

/**
 * 合同草案（CONTD）WebSocket 协议封装。
 *
 * 协议字段均来自游戏实采（2026-12-22，覆盖 BUY / SELL / SHIP /
 * LOAN_STABLE / LOAN_ANNUITY / LOAN_INTEREST 全部模板与借贷双方）：
 * 1. 新建草案：
 *    请求 `{ messageType: 'CONTRACT_DRAFTS_CREATE_DRAFT', payload: { actionId }, contextId }`
 *    回执 `ACTION_COMPLETED { actionId, status: 0, message: { messageType: 'CONTRACT_DRAFTS_DRAFT', payload } }`
 * 2. 设置基础信息（名称/合同注解）：
 *    请求 `{ messageType: 'CONTRACT_DRAFT_SET_INFO', payload: { id, name, preamble, repeating: false, actionId }, contextId }`
 *    回执 `ACTION_COMPLETED { actionId, status: 0, message: { messageType: 'CONTRACT_DRAFTS_DRAFT', payload } }`
 *    （2026-12-22/23 实采确认：游戏「周期重复」功能尚未开放，服务端 `CONTRACT_DRAFTS_DRAFT`
 *    不含 `repeating` 字段，原生客户端请求固定发送 `repeating: false`）
 * 3. 应用模板：
 *    请求 `{ messageType: 'CONTRACT_DRAFT_SET_DRAFT_TEMPLATE', payload: { draftId, template, parameters, actionId }, contextId }`
 *    回执 `ACTION_COMPLETED { actionId, status: 0, message: { messageType: 'CONTRACT_DRAFTS_DRAFT', payload } }`
 *    （此时服务端返回 `status: 'IN_PROGRESS'`，尚未落盘生效）
 * 4. 保存条件：
 *    请求 `{ messageType: 'CONTRACT_DRAFT_SAVE_CONDITIONS', payload: { draftId, actionId }, contextId }`
 *    回执 `ACTION_COMPLETED { actionId, status: 0, message: { messageType: 'CONTRACT_DRAFTS_DRAFT', payload } }`
 *    （此时服务端返回 `status: 'VALID'`，草案可直接发送）
 *
 * 注意：上述 4 条合同草案请求实采均不带 `to` 字段；地址查询
 * `NOMENCLATURE_QUERY_ADDRESSES` 带 `to: 'nomenclature-registry'`，且所有请求
 * 的 `actionId`（UUID）位于 `payload` 内。
 */

const CONTRACT_DRAFT_TIMEOUT_MS = 15000;
/**
 * 非贷款模板的默认截止天数。
 * 2026-12-22 实采 BUY / SELL / SHIP 三个模板在未修改原生限期输入框时，
 * 客户端均向 `CONTRACT_DRAFT_SET_DRAFT_TEMPLATE` 显式发送 `deadline: 3`；
 * 协议未实采省略 `deadline` 字段的行为，因此按模板显式兜底为实采默认值。
 */
const DEFAULT_TEMPLATE_DEADLINE_DAYS: Record<'BUY' | 'SELL' | 'SHIP', number> = {
  BUY: 3,
  SELL: 3,
  SHIP: 3,
};
const ENCODED_ADDRESS_RE = /^[0-9a-f]{32}\|(?:PLA|STA),[0-9a-f]{32}$/i;

export const LOAN_TEMPLATES = ['LOAN_STABLE', 'LOAN_ANNUITY', 'LOAN_INTEREST'] as const;
export type LoanTemplateType = (typeof LOAN_TEMPLATES)[number];
export type DraftTemplateType = 'BUY' | 'SELL' | 'SHIP' | LoanTemplateType;

export interface DraftItemConfig {
  amount: number;
  commodity: string;
  price?: number;
}

export interface DraftConfig {
  template: DraftTemplateType;
  currency: string;
  items: DraftItemConfig[];
  location?: string;
  origin?: string;
  destination?: string;
  price?: number;
  deadline?: number;
  name?: string;
  role?: 'LENDER' | 'BORROWER';
  amount?: number;
  interestRate?: number;
  interval?: number;
  duration?: number;
  repaymentRate?: number;
  initialRepaymentRate?: number;
}

export type DraftTemplateParameters =
  | {
      template: 'BUY' | 'SELL';
      trades: {
        amount: string;
        material: string;
        pricePerUnit: { amount: number; currency: string };
      }[];
      location: string;
      deadline: number;
    }
  | {
      template: 'SHIP';
      shipments: { material: string; amount: string }[];
      price: { amount: string; currency: string };
      origin: string;
      destination: string;
      autoProvisionStoreId: null;
      deadline: number;
    }
  | {
      template: 'LOAN_STABLE';
      party: 'SELF' | 'OTHER';
      loan: { amount: string; currency: string };
      interestRate: number;
      repaymentRate: number;
      interval: number;
    }
  | {
      template: 'LOAN_ANNUITY';
      party: 'SELF' | 'OTHER';
      loan: { amount: string; currency: string };
      interestRate: number;
      repayment: number;
      interval: number;
    }
  | {
      template: 'LOAN_INTEREST';
      party: 'SELF' | 'OTHER';
      loan: { amount: string; currency: string };
      interestRate: number;
      duration: number;
      interval: number;
    };

/**
 * 合同草案操作失败阶段与结果状态，供调用方区分「尚未建单」「已建单但拒绝」与
 * 「已建单但超时（服务端结果未知）」，避免在已建单后盲目提示重试新建。
 */
export type DraftActionStage = 'create' | 'set_info' | 'set_template' | 'save_conditions';

export type DraftActionOutcome = 'not_sent' | 'rejected' | 'timeout';

export class ContractDraftError extends Error {
  readonly stage: DraftActionStage;
  readonly outcome: DraftActionOutcome;
  readonly draftId?: string;
  readonly naturalId?: string;

  constructor(
    message: string,
    details: {
      stage: DraftActionStage;
      outcome: DraftActionOutcome;
      draftId?: string;
      naturalId?: string;
      cause?: unknown;
    },
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'ContractDraftError';
    this.stage = details.stage;
    this.outcome = details.outcome;
    this.draftId = details.draftId;
    this.naturalId = details.naturalId;
  }
}

const STAGE_LABELS: Record<DraftActionStage, string> = {
  create: '新建草案',
  set_info: '设置名称',
  set_template: '应用模板',
  save_conditions: '保存条件',
};

function wrapDraftStageError(
  error: unknown,
  stage: DraftActionStage,
  draft: Pick<PrunApi.ContractDraft, 'id' | 'naturalId'>,
): ContractDraftError {
  const outcome: DraftActionOutcome =
    error instanceof ContractDraftError ? error.outcome : 'rejected';
  const rawMessage = error instanceof Error ? error.message : String(error);
  const stageLabel = STAGE_LABELS[stage];
  const hint =
    outcome === 'timeout'
      ? `服务端结果未知，请打开 CONTD ${draft.naturalId} 确认后再操作，勿重复新建`
      : outcome === 'not_sent'
        ? `请求未发出，请恢复连接后打开 CONTD ${draft.naturalId} 重试`
        : `草案已保留，请打开 CONTD ${draft.naturalId} 续办`;
  return new ContractDraftError(
    `草案 ${draft.naturalId} 在${stageLabel}时失败（${hint}）：${rawMessage}`,
    {
      stage,
      outcome,
      draftId: draft.id,
      naturalId: draft.naturalId,
      cause: error,
    },
  );
}

// 同一标签页内按草案 ID 串行化「应用模板 → 保存条件」，降低同标签双窗口交错风险；
// 跨标签页 / 跨会话的原子性仍需服务端协议支持版本绑定或原子应用保存。
const draftWriteQueues = new Map<string, Promise<unknown>>();

function runWithDraftLock<T>(draftId: string, fn: () => Promise<T>): Promise<T> {
  const prev = draftWriteQueues.get(draftId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  draftWriteQueues.set(draftId, next);
  return next.finally(() => {
    if (draftWriteQueues.get(draftId) === next) {
      draftWriteQueues.delete(draftId);
    }
  });
}

interface PendingDraftRequest {
  label: string;
  stage: DraftActionStage;
  draftId?: string;
  resolve: (draft: PrunApi.ContractDraft) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingAddressQuery {
  queryId: string;
  resolve: (addresses: PrunApi.Address[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingDrafts = new Map<string, PendingDraftRequest>();
const pendingAddressesByAction = new Map<string, PendingAddressQuery>();
const pendingAddressesByQuery = new Map<string, { actionId: string; req: PendingAddressQuery }>();

// 地址查询缓存（key 为规范化后的大写查询词，value 为编码后的 `{systemId}|PLA|STA,{bodyId}`）。
const addressCache = new Map<string, string>();

const STATION_ALIASES: Record<string, string> = {
  HRT: 'Hortus Station',
  ANT: 'Antares Station',
  BEN: 'Benten Station',
  MOR: 'Moria Station',
  HUB: 'Hubur Station',
  ARC: 'Arclight Station',
};

export function clearContractAddressCache() {
  addressCache.clear();
}

function isMessageOfType(message: unknown, expectedType: string): boolean {
  if (!message || typeof message !== 'object') {
    return false;
  }
  return (message as { messageType?: unknown }).messageType === expectedType;
}

function extractAckMessage(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') {
    return typeof message === 'string' && message.trim() ? message.trim() : undefined;
  }
  const obj = message as { messageType?: unknown; payload?: unknown };
  if (typeof obj.payload === 'string' && obj.payload.trim()) {
    return obj.payload.trim();
  }
  if (obj.payload && typeof obj.payload === 'object') {
    const payload = obj.payload as Record<string, unknown>;
    for (const key of ['message', 'reason', 'error', 'code']) {
      if (typeof payload[key] === 'string' && payload[key].trim()) {
        return payload[key].trim();
      }
    }
  }
  if (typeof obj.messageType === 'string' && obj.messageType.trim()) {
    return obj.messageType.trim();
  }
  return undefined;
}

function formatAckError(prefix: string, status: number | undefined, message: unknown): string {
  const detail = extractAckMessage(message);
  if (detail) {
    return `${prefix}：${detail}`;
  }
  if (status !== undefined && status !== 0) {
    return `${prefix}（状态码 ${status}）`;
  }
  return prefix;
}

onApiMessageForce({
  CONTRACT_DRAFTS_DRAFT(data: PrunApi.ContractDraft, actionId?: string) {
    if (!actionId) {
      return;
    }
    const req = pendingDrafts.get(actionId);
    if (!req) {
      return;
    }
    clearTimeout(req.timer);
    pendingDrafts.delete(actionId);
    req.resolve(data);
  },
  NOMENCLATURE_ADDRESSES_QUERY_DATA(
    data: { queryId?: string; addresses?: PrunApi.Address[] },
    actionId?: string,
  ) {
    let req: PendingAddressQuery | undefined;
    let resolvedActionId = actionId;
    if (actionId) {
      req = pendingAddressesByAction.get(actionId);
    }
    if (!req && data.queryId) {
      const entry = pendingAddressesByQuery.get(data.queryId);
      if (entry) {
        req = entry.req;
        resolvedActionId = entry.actionId;
      }
    }
    if (!req) {
      return;
    }
    clearTimeout(req.timer);
    if (resolvedActionId) {
      pendingAddressesByAction.delete(resolvedActionId);
    }
    pendingAddressesByQuery.delete(req.queryId);
    req.resolve(data.addresses ?? []);
  },
});

onActionAck((ack: ActionAck) => {
  const { actionId, status, message } = ack;
  if (!actionId) {
    return;
  }

  const draftReq = pendingDrafts.get(actionId);
  if (draftReq) {
    if (status === 0 && isMessageOfType(message, 'CONTRACT_DRAFTS_DRAFT')) {
      // 紧随其后的 CONTRACT_DRAFTS_DRAFT 强制分发会完成 resolve。
      return;
    }
    clearTimeout(draftReq.timer);
    pendingDrafts.delete(actionId);
    draftReq.reject(
      new ContractDraftError(formatAckError(draftReq.label, status, message), {
        stage: draftReq.stage,
        outcome: 'rejected',
        draftId: draftReq.draftId,
      }),
    );
    return;
  }

  const addrReq = pendingAddressesByAction.get(actionId);
  if (addrReq) {
    if (status === 0 && isMessageOfType(message, 'NOMENCLATURE_ADDRESSES_QUERY_DATA')) {
      return;
    }
    clearTimeout(addrReq.timer);
    pendingAddressesByAction.delete(actionId);
    pendingAddressesByQuery.delete(addrReq.queryId);
    addrReq.reject(new Error(formatAckError('查询地点失败', status, message)));
  }
});

function requireContextId(): string {
  const contextId = companyContextId.value;
  if (!contextId) {
    throw new Error('公司上下文未就绪，请稍后重试');
  }
  return contextId;
}

function sendDraftAction(
  messageType: string,
  payload: Record<string, unknown>,
  label: string,
  stage: DraftActionStage,
  draftId?: string,
  timeoutMs = CONTRACT_DRAFT_TIMEOUT_MS,
): Promise<PrunApi.ContractDraft> {
  let contextId: string;
  try {
    contextId = requireContextId();
  } catch (error) {
    return Promise.reject(
      new ContractDraftError(error instanceof Error ? error.message : String(error), {
        stage,
        outcome: 'not_sent',
        draftId,
        cause: error,
      }),
    );
  }
  const actionId = crypto.randomUUID();
  return new Promise<PrunApi.ContractDraft>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingDrafts.delete(actionId);
      reject(
        new ContractDraftError(`${label}超时，请检查网络连接`, {
          stage,
          outcome: 'timeout',
          draftId,
        }),
      );
    }, timeoutMs);
    pendingDrafts.set(actionId, { label, stage, draftId, resolve, reject, timer });

    let sent = false;
    let sendError: unknown;
    try {
      sent = sendServerMessage({
        messageType,
        payload: {
          ...payload,
          actionId,
        },
        contextId,
      });
    } catch (error) {
      sendError = error;
    }
    if (!sent) {
      clearTimeout(timer);
      pendingDrafts.delete(actionId);
      reject(
        new ContractDraftError(
          sendError !== undefined
            ? `发送请求失败：${sendError instanceof Error ? sendError.message : String(sendError)}`
            : '游戏 socket 未就绪，请刷新页面后重试',
          {
            stage,
            outcome: 'not_sent',
            draftId,
            cause: sendError,
          },
        ),
      );
    }
  });
}

function queryNomenclatureAddresses(
  query: string,
  timeoutMs = CONTRACT_DRAFT_TIMEOUT_MS,
): Promise<PrunApi.Address[]> {
  let contextId: string;
  try {
    contextId = requireContextId();
  } catch (error) {
    return Promise.reject(error);
  }
  const actionId = crypto.randomUUID();
  const queryId = crypto.randomUUID();
  return new Promise<PrunApi.Address[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingAddressesByAction.delete(actionId);
      pendingAddressesByQuery.delete(queryId);
      reject(new Error(`查询地点「${query}」超时`));
    }, timeoutMs);
    const req: PendingAddressQuery = { queryId, resolve, reject, timer };
    pendingAddressesByAction.set(actionId, req);
    pendingAddressesByQuery.set(queryId, { actionId, req });

    let sent = false;
    let sendError: unknown;
    try {
      sent = sendServerMessage({
        to: 'nomenclature-registry',
        messageType: 'NOMENCLATURE_QUERY_ADDRESSES',
        payload: {
          queryId,
          query,
          types: ['PLANET', 'SATELLITE', 'STATION'],
          actionId,
        },
        contextId,
      });
    } catch (error) {
      sendError = error;
    }
    if (!sent) {
      clearTimeout(timer);
      pendingAddressesByAction.delete(actionId);
      pendingAddressesByQuery.delete(queryId);
      reject(
        sendError !== undefined
          ? new Error(
              `查询地点「${query}」失败：${sendError instanceof Error ? sendError.message : String(sendError)}`,
            )
          : new Error('游戏 socket 未就绪，请刷新页面后重试'),
      );
    }
  });
}

/** 通过游戏 socket 新建一张空合同草案。 */
export function socketCreateDraft(
  timeoutMs = CONTRACT_DRAFT_TIMEOUT_MS,
): Promise<PrunApi.ContractDraft> {
  return sendDraftAction(
    'CONTRACT_DRAFTS_CREATE_DRAFT',
    {},
    '新建合同草案失败',
    'create',
    undefined,
    timeoutMs,
  );
}

/** 通过游戏 socket 更新草案名称与合同注解（游戏「周期重复」未开放，repeating 固定 false）。 */
export function socketSetDraftInfo(
  params: {
    id: string;
    name: string;
    preamble?: string | null;
  },
  timeoutMs = CONTRACT_DRAFT_TIMEOUT_MS,
): Promise<PrunApi.ContractDraft> {
  return sendDraftAction(
    'CONTRACT_DRAFT_SET_INFO',
    {
      id: params.id,
      name: params.name,
      preamble: params.preamble ?? '',
      repeating: false,
    },
    '设置合同名称失败',
    'set_info',
    params.id,
    timeoutMs,
  );
}

/** 通过游戏 socket 向草案应用合同模板（服务端生成条件并置草案为 IN_PROGRESS）。 */
export function socketSetDraftTemplate(
  draftId: string,
  template: DraftTemplateType,
  parameters: DraftTemplateParameters,
  timeoutMs = CONTRACT_DRAFT_TIMEOUT_MS,
): Promise<PrunApi.ContractDraft> {
  return sendDraftAction(
    'CONTRACT_DRAFT_SET_DRAFT_TEMPLATE',
    {
      draftId,
      template,
      parameters,
    },
    '应用合同模板失败',
    'set_template',
    draftId,
    timeoutMs,
  );
}

/** 通过游戏 socket 保存草案条件（将草案状态从 IN_PROGRESS 转为 VALID）。 */
export function socketSaveDraftConditions(
  draftId: string,
  timeoutMs = CONTRACT_DRAFT_TIMEOUT_MS,
): Promise<PrunApi.ContractDraft> {
  return sendDraftAction(
    'CONTRACT_DRAFT_SAVE_CONDITIONS',
    { draftId },
    '保存合同条件失败',
    'save_conditions',
    draftId,
    timeoutMs,
  );
}

function isLoanTemplate(template: string): template is LoanTemplateType {
  return (LOAN_TEMPLATES as readonly string[]).includes(template);
}

function normalizeLoanRole(raw: unknown): 'LENDER' | 'BORROWER' | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return 'LENDER';
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  const upper = raw.trim().toUpperCase();
  if (upper === 'LENDER' || upper === 'BORROWER') {
    return upper;
  }
  const text = raw.trim();
  if (text === '出借方' || text === '贷款方') {
    return 'LENDER';
  }
  if (text === '借入方' || text === '借款方') {
    return 'BORROWER';
  }
  return undefined;
}

function normalizeLocationKey(input: string): string {
  const upper = input.trim().toUpperCase();
  return (STATION_ALIASES[upper] ?? input.trim()).toUpperCase();
}

function validateLoanConfig(cfg: Record<string, unknown>, template: LoanTemplateType): DraftConfig {
  if (typeof cfg.currency !== 'string' || cfg.currency.trim().length === 0) {
    throw new Error('"currency" is required for loan contracts (e.g. "ICA", "NCC", "CIS")');
  }
  if (typeof cfg.amount !== 'number' || !Number.isFinite(cfg.amount) || cfg.amount <= 0) {
    throw new Error('"amount" must be a positive number for loan contracts');
  }
  if (cfg.amount < 100) {
    throw new Error('"amount" must be at least 100 (in-game minimum for loan contracts)');
  }
  if (
    typeof cfg.interestRate !== 'number' ||
    !Number.isFinite(cfg.interestRate) ||
    cfg.interestRate < 0
  ) {
    throw new Error('"interestRate" must be a non-negative decimal (0.02 means 2% per period)');
  }
  if (typeof cfg.interval !== 'number' || !Number.isFinite(cfg.interval) || cfg.interval < 1) {
    throw new Error('"interval" must be a number of days >= 1');
  }
  const role = normalizeLoanRole(cfg.role);
  if (role === undefined) {
    throw new Error('"role" must be "LENDER" / "BORROWER" (or 出借方 / 借入方)');
  }
  const term: Record<LoanTemplateType, string> = {
    LOAN_STABLE: 'repaymentRate',
    LOAN_ANNUITY: 'initialRepaymentRate',
    LOAN_INTEREST: 'duration',
  };
  const termKey = term[template];
  const termValue = cfg[termKey];
  if (typeof termValue !== 'number' || !Number.isFinite(termValue) || termValue <= 0) {
    throw new Error(
      template === 'LOAN_INTEREST'
        ? '"duration" (number of installments) must be a positive number'
        : `"${termKey}" must be a positive decimal (0.12 means 12% of principal)`,
    );
  }
  if (cfg.name !== undefined && (typeof cfg.name !== 'string' || cfg.name.length === 0)) {
    throw new Error('"name" must be a non-empty string when provided');
  }
  return {
    template,
    currency: cfg.currency.trim().toUpperCase(),
    items: [],
    role,
    amount: cfg.amount,
    interestRate: cfg.interestRate,
    interval: cfg.interval,
    duration: template === 'LOAN_INTEREST' ? termValue : undefined,
    repaymentRate: template === 'LOAN_STABLE' ? termValue : undefined,
    initialRepaymentRate: template === 'LOAN_ANNUITY' ? termValue : undefined,
    name: cfg.name as string | undefined,
  };
}

/** 校验并规范化合同起草配置（兼容 CONTGEN / ORG / FX 与手动粘贴 JSON）。 */
export function validateDraftConfig(raw: unknown): DraftConfig {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('JSON must be an object');
  }
  const cfg = raw as Record<string, unknown>;
  if (typeof cfg.template !== 'string' || cfg.template.trim().length === 0) {
    throw new Error('"template" is required (e.g. "BUY", "SELL", "SHIP")');
  }
  const template = cfg.template.trim().toUpperCase();
  if (isLoanTemplate(template)) {
    return validateLoanConfig(cfg, template);
  }
  if (template !== 'BUY' && template !== 'SELL' && template !== 'SHIP') {
    throw new Error(`Unsupported contract template "${cfg.template}"`);
  }
  if (typeof cfg.currency !== 'string' || cfg.currency.trim().length === 0) {
    throw new Error('"currency" is required (e.g. "NCC", "ICA", "CIS", "AIC")');
  }
  if (!Array.isArray(cfg.items) || cfg.items.length === 0) {
    throw new Error('"items" must be a non-empty array');
  }
  const items: DraftItemConfig[] = [];
  for (let i = 0; i < cfg.items.length; i++) {
    const item = cfg.items[i] as Record<string, unknown> | null;
    if (item === null || typeof item !== 'object') {
      throw new Error(`items[${i}] must be an object`);
    }
    if (typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount <= 0) {
      throw new Error(`items[${i}].amount must be a positive number`);
    }
    if (typeof item.commodity !== 'string' || item.commodity.trim().length === 0) {
      throw new Error(`items[${i}].commodity is required`);
    }
    if (template !== 'SHIP') {
      const rowPrice = item.price ?? cfg.price;
      if (typeof rowPrice !== 'number' || !Number.isFinite(rowPrice) || rowPrice < 0) {
        throw new Error(`items[${i}].price (or top-level "price") must be a non-negative number`);
      }
      items.push({
        commodity: item.commodity.trim(),
        amount: item.amount,
        price: rowPrice,
      });
    } else {
      if (
        item.price !== undefined &&
        (typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price < 0)
      ) {
        throw new Error(`items[${i}].price must be a non-negative number if provided`);
      }
      items.push({
        commodity: item.commodity.trim(),
        amount: item.amount,
      });
    }
  }
  if (template === 'SHIP') {
    if (
      cfg.price === undefined ||
      typeof cfg.price !== 'number' ||
      !Number.isFinite(cfg.price) ||
      cfg.price < 0
    ) {
      throw new Error('"price" is required for SHIP contracts (single price for all items)');
    }
    if (typeof cfg.origin !== 'string' || cfg.origin.trim().length === 0) {
      throw new Error('"origin" is required for SHIP contracts');
    }
    if (typeof cfg.destination !== 'string' || cfg.destination.trim().length === 0) {
      throw new Error('"destination" is required for SHIP contracts');
    }
    const originNorm = normalizeLocationKey(cfg.origin);
    const destinationNorm = normalizeLocationKey(cfg.destination);
    if (originNorm === destinationNorm) {
      throw new Error(
        `"origin" and "destination" must be different for SHIP contracts (both resolved to "${originNorm}")`,
      );
    }
  } else {
    if (typeof cfg.location !== 'string' || cfg.location.trim().length === 0) {
      throw new Error('"location" is required (use "origin" + "destination" for SHIP)');
    }
  }
  if (
    cfg.deadline !== undefined &&
    (typeof cfg.deadline !== 'number' || !Number.isFinite(cfg.deadline) || cfg.deadline <= 0)
  ) {
    throw new Error('"deadline" must be a positive number when provided');
  }
  if (cfg.name !== undefined && (typeof cfg.name !== 'string' || cfg.name.length === 0)) {
    throw new Error('"name" must be a non-empty string when provided');
  }
  return {
    template,
    currency: cfg.currency.trim().toUpperCase(),
    items,
    location: typeof cfg.location === 'string' ? cfg.location.trim() : undefined,
    origin: typeof cfg.origin === 'string' ? cfg.origin.trim() : undefined,
    destination: typeof cfg.destination === 'string' ? cfg.destination.trim() : undefined,
    price: typeof cfg.price === 'number' ? cfg.price : undefined,
    deadline: typeof cfg.deadline === 'number' ? cfg.deadline : undefined,
    name: typeof cfg.name === 'string' ? cfg.name : undefined,
  };
}

export function parseAndValidateDraftConfig(json: string): DraftConfig {
  const parsed: unknown = JSON.parse(json);
  return validateDraftConfig(parsed);
}

/** 将物料代码/名称/ID 解析为游戏内部 materialId。 */
export function resolveMaterialId(commodity: string): string {
  const trimmed = commodity.trim();
  if (!trimmed) {
    throw new Error('物料名称或代码不能为空');
  }
  const byTicker = materialsStore.getByTicker(trimmed);
  if (byTicker) {
    return byTicker.id;
  }
  const byName = materialsStore.getByName(trimmed);
  if (byName) {
    return byName.id;
  }
  const byId = materialsStore.getById(trimmed);
  if (byId) {
    return byId.id;
  }
  throw new Error(`未找到物料「${trimmed}」`);
}

function resolveLocalAddress(raw: string): PrunApi.Address | undefined {
  const station = stationsStore.getByNaturalId(raw) ?? stationsStore.getByName(raw);
  if (station?.address) {
    return station.address;
  }
  const exchange = exchangesStore.getByCode(raw) ?? exchangesStore.getByName(raw);
  if (exchange?.address) {
    return exchange.address;
  }
  const site = sitesStore.getByPlanetNaturalIdOrName(raw);
  if (site?.address) {
    return site.address;
  }
  const warehouse = warehousesStore.getByEntityNaturalIdOrName(raw);
  if (warehouse?.address) {
    return warehouse.address;
  }
  return undefined;
}

function matchAddressLeaf(
  addresses: PrunApi.Address[],
  needles: ReadonlySet<string>,
): PrunApi.Address | undefined {
  // 优先匹配末级为 PLANET 或 STATION 的地址，避免命中同星球下的 SATELLITE（网关）。
  const bodyAddresses = addresses.filter(addr => {
    const leaf = addr.lines.at(-1);
    return leaf?.type === 'PLANET' || leaf?.type === 'STATION';
  });
  const exact = bodyAddresses.find(addr => {
    const entity = addr.lines.at(-1)?.entity;
    if (!entity) {
      return false;
    }
    return needles.has(entity.naturalId.toUpperCase()) || needles.has(entity.name.toUpperCase());
  });
  if (exact) {
    return exact;
  }
  if (bodyAddresses.length === 1) {
    return bodyAddresses[0];
  }
  return undefined;
}

/**
 * 将地点文本（空间站代码/名称、交易所代码、行星自然 ID/名称，或已编码地址）
 * 解析为合同模板协议要求的 `"{systemId}|PLA|STA,{bodyId}"` 字符串。
 */
export async function resolveContractAddress(
  rawLocation: string,
  timeoutMs = CONTRACT_DRAFT_TIMEOUT_MS,
): Promise<string> {
  const trimmed = rawLocation.trim();
  if (!trimmed) {
    throw new Error('地点不能为空');
  }
  if (ENCODED_ADDRESS_RE.test(trimmed)) {
    return trimmed;
  }

  const localAddress = resolveLocalAddress(trimmed);
  if (localAddress) {
    const encoded = encodeAddress(localAddress);
    if (encoded) {
      return encoded;
    }
  }

  const upper = trimmed.toUpperCase();
  const cached = addressCache.get(upper);
  if (cached) {
    return cached;
  }

  const alias = STATION_ALIASES[upper];
  const planet = planetsStore.find(trimmed);
  const query = alias ?? planet?.naturalId ?? trimmed;
  const needles = new Set<string>([upper]);
  if (alias) {
    needles.add(alias.toUpperCase());
  }
  if (planet) {
    needles.add(planet.naturalId.toUpperCase());
    needles.add(planet.name.toUpperCase());
  }

  const addresses = await queryNomenclatureAddresses(query, timeoutMs);
  const matched = matchAddressLeaf(addresses, needles);
  const encoded = matched ? encodeAddress(matched) : undefined;
  if (!encoded) {
    throw new Error(`无法解析地点「${trimmed}」，请确认星球或空间站代码正确`);
  }

  addressCache.set(upper, encoded);
  const leaf = matched?.lines.at(-1)?.entity;
  if (leaf) {
    addressCache.set(leaf.naturalId.toUpperCase(), encoded);
    addressCache.set(leaf.name.toUpperCase(), encoded);
  }
  return encoded;
}

/**
 * 预先解析所有物料 ID 与地点编码并构造模板参数。
 * 在创建或修改服务端草案前完成，避免物料/地点无效时在服务端留下空白或半成品草案。
 */
export async function buildDraftTemplatePayload(
  config: DraftConfig,
): Promise<{ template: DraftTemplateType; parameters: DraftTemplateParameters }> {
  const currency = config.currency.trim().toUpperCase();

  if (config.template === 'LOAN_STABLE') {
    return {
      template: 'LOAN_STABLE',
      parameters: {
        template: 'LOAN_STABLE',
        party: config.role === 'BORROWER' ? 'OTHER' : 'SELF',
        loan: { amount: String(config.amount!), currency },
        interestRate: config.interestRate!,
        repaymentRate: config.repaymentRate!,
        interval: config.interval!,
      },
    };
  }
  if (config.template === 'LOAN_ANNUITY') {
    return {
      template: 'LOAN_ANNUITY',
      parameters: {
        template: 'LOAN_ANNUITY',
        party: config.role === 'BORROWER' ? 'OTHER' : 'SELF',
        loan: { amount: String(config.amount!), currency },
        interestRate: config.interestRate!,
        repayment: config.initialRepaymentRate!,
        interval: config.interval!,
      },
    };
  }
  if (config.template === 'LOAN_INTEREST') {
    return {
      template: 'LOAN_INTEREST',
      parameters: {
        template: 'LOAN_INTEREST',
        party: config.role === 'BORROWER' ? 'OTHER' : 'SELF',
        loan: { amount: String(config.amount!), currency },
        interestRate: config.interestRate!,
        duration: config.duration!,
        interval: config.interval!,
      },
    };
  }

  const deadline = config.deadline ?? DEFAULT_TEMPLATE_DEADLINE_DAYS[config.template];

  if (config.template === 'SHIP') {
    const shipments = config.items.map(item => ({
      material: resolveMaterialId(item.commodity),
      amount: String(item.amount),
    }));
    const [origin, destination] = await Promise.all([
      resolveContractAddress(config.origin!),
      resolveContractAddress(config.destination!),
    ]);
    if (origin.toLowerCase() === destination.toLowerCase()) {
      throw new Error(
        `出发地「${config.origin}」与目的地「${config.destination}」解析为同一地点，运输合同起止点不能相同`,
      );
    }
    return {
      template: 'SHIP',
      parameters: {
        template: 'SHIP',
        shipments,
        price: { amount: String(config.price!), currency },
        origin,
        destination,
        autoProvisionStoreId: null,
        deadline,
      },
    };
  }

  const trades = config.items.map(item => ({
    amount: String(item.amount),
    material: resolveMaterialId(item.commodity),
    pricePerUnit: {
      amount: item.price ?? config.price!,
      currency,
    },
  }));
  const location = await resolveContractAddress(config.location!);
  return {
    template: config.template,
    parameters: {
      template: config.template,
      trades,
      location,
      deadline,
    },
  };
}

async function writeDraftSteps(
  draft: Pick<PrunApi.ContractDraft, 'id' | 'naturalId' | 'name' | 'preamble'>,
  config: DraftConfig,
  template: DraftTemplateType,
  parameters: DraftTemplateParameters,
  preambleOverride?: string,
): Promise<PrunApi.ContractDraft> {
  if (config.name !== undefined && config.name !== draft.name) {
    try {
      await socketSetDraftInfo({
        id: draft.id,
        name: config.name,
        preamble: preambleOverride ?? draft.preamble ?? '',
      });
    } catch (error) {
      throw wrapDraftStageError(error, 'set_info', draft);
    }
  }
  try {
    await socketSetDraftTemplate(draft.id, template, parameters);
  } catch (error) {
    throw wrapDraftStageError(error, 'set_template', draft);
  }
  try {
    return await socketSaveDraftConditions(draft.id);
  } catch (error) {
    throw wrapDraftStageError(error, 'save_conditions', draft);
  }
}

/**
 * 通过 socket 将配置写入已有草案（名称变化时更新表头 → 应用模板 → 保存条件至 VALID）。
 * 若调用方传入 `options.preamble`（例如从 CONTD 表头读取到的未保存「合同注解」），
 * 改名时优先保留该值，避免覆盖玩家刚编辑尚未点击表头保存的内容。
 *
 * 同一标签页内按 `draft.id` 串行执行模板写入与保存；因实采协议未提供版本字段或原子保存
 * 指令，跨标签页 / 跨会话并发编辑同一草案时仍可能互相覆盖。
 * 若在改名、模板应用或保存阶段失败，会抛出带 `stage` / `outcome` / `naturalId` 的
 * `ContractDraftError`，供调用方区分拒绝、未发出与超时结果未知。
 */
export async function applyDraftConfigBySocket(
  draft: Pick<PrunApi.ContractDraft, 'id' | 'naturalId' | 'name' | 'preamble'>,
  config: DraftConfig,
  options?: {
    preamble?: string;
    getLatestDraft?: () =>
      Pick<PrunApi.ContractDraft, 'id' | 'naturalId' | 'name' | 'preamble'> | undefined;
  },
): Promise<PrunApi.ContractDraft> {
  const { template, parameters } = await buildDraftTemplatePayload(config);
  return await runWithDraftLock(draft.id, () =>
    writeDraftSteps(
      options?.getLatestDraft?.() ?? draft,
      config,
      template,
      parameters,
      options?.preamble,
    ),
  );
}

/**
 * 通过 socket 新建草案并写入完整配置。
 * 参数解析与物料/地点校验发生在建单之前，校验失败不会创建空草案；
 * 建单成功（`socketCreateDraft` 返回）后若改名、模板应用或保存失败（实采协议无删除草案指令），
 * 已建草案会保留在服务端，本函数抛出带 `stage` / `outcome` / `draftId` / `naturalId` 的
 * `ContractDraftError`，避免调用方盲目重复建单。
 */
export async function createAndFillDraftBySocket(
  config: DraftConfig,
): Promise<PrunApi.ContractDraft> {
  const { template, parameters } = await buildDraftTemplatePayload(config);
  const created = await socketCreateDraft();
  return await runWithDraftLock(created.id, () =>
    writeDraftSteps(created, config, template, parameters),
  );
}
