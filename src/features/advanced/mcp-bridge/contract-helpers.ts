import { McpBridgeError } from '@src/infrastructure/mcp/bridge';
import { calculateDeadline } from '@src/core/balance/contract-conditions';
import type { DepartTarget, ShipmentIndex } from '@src/core/contract-shipment';
import { getDepartTargets } from '@src/core/contract-shipment';
import { getDeliveryEstimates } from '@src/features/XIT/CONTSS/delivery-eta';
import {
  calculateContractReceivable,
  calculateContractTotals,
  calculateProgress,
  canAcceptContract,
  canPartnerAcceptContract,
  formatAddress,
  getContractIcons,
  getStatusText,
  isLoanContract,
  isSelfCondition,
  isTransportContract,
} from '@src/features/XIT/CONTS/utils';
import {
  getLoanSummary,
  getPartnerKey,
  getPartnerLabel,
  getTransportSummary,
  isBorrowingContract,
  isCarrierContract,
} from '@src/features/XIT/CONTS/summaries';
import { isFactionContract } from '@src/infrastructure/prun-api/data/contracts';
import type { TickerPriceInfo } from '@src/infrastructure/fio/cx';
import {
  DEFAULT_MAX_PREMIUM_PERCENT,
  resolveReferenceAverage,
  type OrderBookSnapshot,
} from './fleet-pricing';

export const DEFAULT_ACTIVE_CONTRACT_STATUSES: readonly PrunApi.ContractStatus[] = [
  'OPEN',
  'CLOSED',
  'PARTIALLY_FULFILLED',
  'DEADLINE_EXCEEDED',
];

export const ALL_CONTRACT_STATUSES: readonly PrunApi.ContractStatus[] = [
  'OPEN',
  'CLOSED',
  'CANCELLED',
  'FULFILLED',
  'PARTIALLY_FULFILLED',
  'REJECTED',
  'DEADLINE_EXCEEDED',
  'BREACHED',
  'TERMINATED',
];

const ACTIVE_STATUS_SET = new Set<string>(DEFAULT_ACTIVE_CONTRACT_STATUSES);
const ALL_STATUS_SET = new Set<string>(ALL_CONTRACT_STATUSES);

export type ContractCategoryFilter = 'all' | 'accept' | 'haul' | 'loan' | 'faction';

export function cleanNumber(value: number): number {
  return Number(value.toPrecision(12));
}

function toFiniteTimestamp(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function toIsoOrNull(timestamp: number | null | undefined): string | null {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
    return null;
  }
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function requireContractsStoreReady(fetched: boolean, all: readonly unknown[] | undefined) {
  if (!fetched && (all === undefined || all.length === 0)) {
    throw new McpBridgeError(
      'DATA_NOT_READY',
      '尚未加载合同数据，请先在游戏内打开 CONTS（合同中心）加载后再试。',
    );
  }
}

export function requireContractDraftsStoreReady(
  fetched: boolean,
  all: readonly unknown[] | undefined,
) {
  if (!fetched && (all === undefined || all.length === 0)) {
    throw new McpBridgeError(
      'DATA_NOT_READY',
      '尚未加载合同草案列表，请先在游戏内打开 CONTD（合同草案）加载后再试。',
    );
  }
}

export function normalizeContractStatusFilter(raw: unknown): Set<PrunApi.ContractStatus> {
  if (raw === undefined || raw === null) {
    return new Set<PrunApi.ContractStatus>(DEFAULT_ACTIVE_CONTRACT_STATUSES);
  }
  if (!Array.isArray(raw) || !raw.every(x => typeof x === 'string')) {
    throw new McpBridgeError('INVALID_PARAMS', '参数 status 必须是字符串数组');
  }
  const result = new Set<PrunApi.ContractStatus>();
  for (const item of raw) {
    const normalized = item.trim().toUpperCase();
    if (!ALL_STATUS_SET.has(normalized)) {
      throw new McpBridgeError(
        'INVALID_PARAMS',
        `未知合同状态：${item}（可选：${ALL_CONTRACT_STATUSES.join(', ')}）`,
      );
    }
    result.add(normalized as PrunApi.ContractStatus);
  }
  return result;
}

export function matchesContractCategory(
  contract: PrunApi.Contract,
  category: ContractCategoryFilter,
): boolean {
  switch (category) {
    case 'accept':
      return canAcceptContract(contract);
    case 'haul':
      return isTransportContract(contract);
    case 'loan':
      return isLoanContract(contract);
    case 'faction':
      return isFactionContract(contract);
    default:
      return true;
  }
}

export function matchesContractSearch(contract: PrunApi.Contract, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return true;
  }
  if (
    contract.localId.toLowerCase().includes(needle) ||
    contract.id.toLowerCase() === needle ||
    (contract.name ?? '').toLowerCase().includes(needle) ||
    contract.partner.name.toLowerCase().includes(needle) ||
    (contract.partner.code ?? '').toLowerCase().includes(needle)
  ) {
    return true;
  }
  return contract.conditions.some(
    cond => cond.quantity?.material.ticker.toLowerCase().includes(needle) ?? false,
  );
}

export function resolveContractFromList(
  contracts: readonly PrunApi.Contract[],
  lookup: { contractId?: string; localId?: string },
): PrunApi.Contract {
  const contractId = lookup.contractId?.trim();
  const localId = lookup.localId?.trim();
  if (!contractId && !localId) {
    throw new McpBridgeError('INVALID_PARAMS', '必须提供 contractId 或 localId');
  }
  const byId = contractId
    ? contracts.find(x => x.id === contractId || x.id.toLowerCase() === contractId.toLowerCase())
    : undefined;
  const byLocalId = localId
    ? contracts.find(x => x.localId.toLowerCase() === localId.toLowerCase())
    : undefined;
  if (contractId && localId) {
    if (byId !== undefined && byLocalId !== undefined && byId.id !== byLocalId.id) {
      throw new McpBridgeError(
        'INVALID_PARAMS',
        `contractId（${contractId}）与 localId（${localId}）指向不同合同`,
      );
    }
    if (byId !== undefined && byLocalId === undefined) {
      throw new McpBridgeError(
        'INVALID_PARAMS',
        `contractId（${contractId}）存在，但 localId（${localId}）不匹配该合同`,
      );
    }
    if (byId === undefined && byLocalId !== undefined) {
      throw new McpBridgeError(
        'INVALID_PARAMS',
        `localId（${localId}）存在，但 contractId（${contractId}）不匹配该合同`,
      );
    }
  }
  const matched = byId ?? byLocalId;
  if (matched === undefined) {
    throw new McpBridgeError('NOT_FOUND', `未找到合同：${contractId ?? localId}`);
  }
  return matched;
}

export function isContractActiveStatus(status: PrunApi.ContractStatus): boolean {
  return ACTIVE_STATUS_SET.has(status);
}

export function isConditionActionableForSelf(
  contract: PrunApi.Contract,
  condition: PrunApi.ContractCondition,
): boolean {
  if (!isContractActiveStatus(contract.status) || contract.status === 'OPEN') {
    return false;
  }
  if (!isSelfCondition(contract, condition)) {
    return false;
  }
  if (condition.status === 'FULFILLED' || condition.status === 'VIOLATED') {
    return false;
  }
  return condition.dependencies.every(depId => {
    const dep = contract.conditions.find(x => x.id === depId);
    return dep !== undefined && dep.status === 'FULFILLED';
  });
}

export function getActionableSelfConditions(
  contract: PrunApi.Contract,
): PrunApi.ContractCondition[] {
  return contract.conditions.filter(cond => isConditionActionableForSelf(contract, cond));
}

export function summarizeCondition(
  contract: PrunApi.Contract,
  condition: PrunApi.ContractCondition,
  now: number,
) {
  const rawDeadline = calculateDeadline(contract, condition);
  const deadline = toFiniteTimestamp(rawDeadline);
  const depsFulfilled = condition.dependencies.every(depId => {
    const dep = contract.conditions.find(x => x.id === depId);
    return dep !== undefined && dep.status === 'FULFILLED';
  });
  return {
    id: condition.id,
    index: condition.index,
    type: condition.type,
    status: condition.status,
    party: condition.party,
    isSelf: isSelfCondition(contract, condition),
    dependencies: [...condition.dependencies],
    depsFulfilled,
    actionable: isConditionActionableForSelf(contract, condition),
    deadline,
    deadlineIso: toIsoOrNull(deadline),
    overdue:
      isContractActiveStatus(contract.status) &&
      contract.status !== 'OPEN' &&
      condition.status !== 'FULFILLED' &&
      condition.status !== 'VIOLATED' &&
      deadline !== null &&
      deadline <= now,
    ...(condition.quantity
      ? {
          quantity: {
            ticker: condition.quantity.material.ticker,
            amount: condition.quantity.amount,
          },
        }
      : {}),
    ...(condition.pickedUp
      ? {
          pickedUp: {
            ticker: condition.pickedUp.material.ticker,
            amount: condition.pickedUp.amount,
          },
        }
      : {}),
    ...(condition.amount
      ? { amount: { amount: condition.amount.amount, currency: condition.amount.currency } }
      : {}),
    ...(condition.interest
      ? { interest: { amount: condition.interest.amount, currency: condition.interest.currency } }
      : {}),
    ...(condition.repayment
      ? {
          repayment: {
            amount: condition.repayment.amount,
            currency: condition.repayment.currency,
          },
        }
      : {}),
    ...(condition.total
      ? { total: { amount: condition.total.amount, currency: condition.total.currency } }
      : {}),
    ...(condition.address ? { address: formatAddress(condition.address) } : {}),
    ...(condition.destination ? { destination: formatAddress(condition.destination) } : {}),
    ...(condition.shipmentItemId ? { shipmentItemId: condition.shipmentItemId } : {}),
    ...(condition.blockId ? { blockId: condition.blockId } : {}),
    ...(condition.weight !== undefined ? { weight: condition.weight } : {}),
    ...(condition.volume !== undefined ? { volume: condition.volume } : {}),
  };
}

export function summarizeContractTotalsByCurrency(contracts: readonly PrunApi.Contract[]) {
  const byCurrency: Record<string, { receivable: number; payable: number }> = {};
  for (const contract of contracts) {
    for (const cond of contract.conditions) {
      if (
        cond.type !== 'PAYMENT' ||
        !cond.amount ||
        cond.status === 'FULFILLED' ||
        cond.status === 'VIOLATED'
      ) {
        continue;
      }
      const currency = cond.amount.currency;
      const bucket = (byCurrency[currency] ??= { receivable: 0, payable: 0 });
      if (cond.party !== contract.party) {
        bucket.receivable = cleanNumber(bucket.receivable + cond.amount.amount);
      } else {
        bucket.payable = cleanNumber(bucket.payable + cond.amount.amount);
      }
    }
  }
  return byCurrency;
}

export function summarizeContractRollups(contracts: readonly PrunApi.Contract[]) {
  const transport = contracts.filter(isTransportContract);
  const carrying = transport.filter(isCarrierContract);
  const shipping = transport.filter(x => !isCarrierContract(x));
  const loans = contracts.filter(isLoanContract);
  const borrowed = loans.filter(isBorrowingContract);
  const lent = loans.filter(x => !isBorrowingContract(x));
  const faction = contracts.filter(isFactionContract);
  return {
    transport: {
      carrying: getTransportSummary(carrying),
      shipping: getTransportSummary(shipping),
    },
    loans: {
      borrowed: getLoanSummary(borrowed),
      lent: getLoanSummary(lent),
    },
    faction: {
      count: faction.length,
      totals: calculateContractTotals(faction),
      totalsByCurrency: summarizeContractTotalsByCurrency(faction),
    },
  };
}

function summarizeDepartTarget(target: DepartTarget) {
  return {
    conditionId: target.key,
    state: target.state,
    ready: target.ready,
    label: target.label,
    hint: target.hint,
    registration: target.registration ?? null,
    shipName: target.shipName ?? null,
    destinationId: target.destinationId,
    destinationLabel: target.destinationLabel,
    pickupIds: target.pickupIds,
  };
}

export function summarizeContractRow(
  contract: PrunApi.Contract,
  shipmentIndex: ShipmentIndex,
  now: number,
) {
  let nextSelfDeadline: number | null = null;
  for (const cond of contract.conditions) {
    if (
      !isSelfCondition(contract, cond) ||
      cond.status === 'FULFILLED' ||
      cond.status === 'VIOLATED'
    ) {
      continue;
    }
    const deadline = toFiniteTimestamp(calculateDeadline(contract, cond));
    if (deadline !== null && (nextSelfDeadline === null || deadline < nextSelfDeadline)) {
      nextSelfDeadline = deadline;
    }
  }
  const receivable = calculateContractReceivable(contract);
  const dueDate = contract.dueDate?.timestamp ?? null;
  const departTargets = getDepartTargets(contract, shipmentIndex).map(summarizeDepartTarget);
  const deliveryEtas = getDeliveryEstimates(contract, shipmentIndex, now);

  return {
    id: contract.id,
    localId: contract.localId,
    name: contract.name,
    status: contract.status,
    statusText: getStatusText(contract.status),
    party: contract.party,
    partner: {
      key: getPartnerKey(contract.partner),
      label: getPartnerLabel(contract.partner),
      id: contract.partner.id ?? null,
      code: contract.partner.code ?? null,
      name: contract.partner.name,
      countryCode: contract.partner.countryCode ?? null,
    },
    contractType: contract.contractType,
    date: contract.date?.timestamp ?? null,
    dateIso: toIsoOrNull(contract.date?.timestamp),
    dueDate,
    dueDateIso: toIsoOrNull(dueDate),
    canAccept: canAcceptContract(contract),
    canPartnerAccept: canPartnerAcceptContract(contract),
    isFaction: isFactionContract(contract),
    isLoan: isLoanContract(contract),
    isTransport: isTransportContract(contract),
    progress: calculateProgress(contract),
    receivable: receivable.currency ? receivable : null,
    nextSelfDeadline,
    nextSelfDeadlineIso: toIsoOrNull(nextSelfDeadline),
    icons: getContractIcons(contract),
    departTargets,
    deliveryEtas,
  };
}

export function summarizeContractDetail(
  contract: PrunApi.Contract,
  shipmentIndex: ShipmentIndex,
  now: number,
) {
  const row = summarizeContractRow(contract, shipmentIndex, now);
  return {
    ...row,
    preamble: contract.preamble,
    agentContract: contract.agentContract,
    canExtend: contract.canExtend,
    extensionDeadline: contract.extensionDeadline,
    canRequestTermination: contract.canRequestTermination,
    terminationSent: contract.terminationSent,
    terminationReceived: contract.terminationReceived,
    relatedContracts: [...contract.relatedContracts],
    conditions: contract.conditions.map(cond => summarizeCondition(contract, cond, now)),
  };
}

export function summarizeDraft(draft: PrunApi.ContractDraft) {
  return {
    id: draft.id,
    naturalId: draft.naturalId,
    name: draft.name,
    status: draft.status,
    preamble: draft.preamble,
    creation: draft.creation?.timestamp ?? null,
    creationIso: toIsoOrNull(draft.creation?.timestamp),
    conditionCount: draft.conditions.length,
    conditions: draft.conditions.map(cond => ({
      id: cond.id,
      index: cond.index,
      type: cond.type,
      status: cond.status,
      party: cond.party,
      dependencies: [...cond.dependencies],
      ...(cond.quantity
        ? {
            quantity: {
              ticker: cond.quantity.material.ticker,
              amount: cond.quantity.amount,
            },
          }
        : {}),
      ...(cond.amount
        ? { amount: { amount: cond.amount.amount, currency: cond.amount.currency } }
        : {}),
      ...(cond.address ? { address: formatAddress(cond.address) } : {}),
      ...(cond.destination ? { destination: formatAddress(cond.destination) } : {}),
    })),
  };
}

export interface ConditionStatusSnapshot {
  id: string;
  index: number;
  type: PrunApi.ContractConditionType;
  party: PrunApi.ContractParty;
  isSelf: boolean;
  status: PrunApi.ContractConditionStatus;
}

export function snapshotContractConditions(contract: PrunApi.Contract): ConditionStatusSnapshot[] {
  return contract.conditions.map(cond => ({
    id: cond.id,
    index: cond.index,
    type: cond.type,
    party: cond.party,
    isSelf: isSelfCondition(contract, cond),
    status: cond.status,
  }));
}

export function diffContractConditions(
  before: readonly ConditionStatusSnapshot[],
  after: readonly ConditionStatusSnapshot[],
) {
  const beforeMap = new Map(before.map(x => [x.id, x]));
  const changed: {
    id: string;
    index: number;
    type: PrunApi.ContractConditionType;
    beforeStatus: PrunApi.ContractConditionStatus | null;
    afterStatus: PrunApi.ContractConditionStatus;
  }[] = [];

  for (const cond of after) {
    const prev = beforeMap.get(cond.id);
    if (prev === undefined || prev.status !== cond.status) {
      changed.push({
        id: cond.id,
        index: cond.index,
        type: cond.type,
        beforeStatus: prev?.status ?? null,
        afterStatus: cond.status,
      });
    }
  }

  const stillPending = after.filter(
    cond => cond.isSelf && cond.status !== 'FULFILLED' && cond.status !== 'VIOLATED',
  );

  return { changed, stillPending };
}

export interface DraftPriceDeviationItem {
  ticker: string;
  amount: number;
  unitPrice: number;
  totalPrice: number;
  referenceAverage: number | null;
  priceAverage: number | null;
  vwap7d: number | null;
  averageSource: string | null;
  deviationPercent: number | null;
  isTooHigh: boolean;
  isTooLow: boolean;
  isPriceUnknown: boolean;
  currencyMismatch: boolean;
}

export interface DraftPriceDeviationSummary {
  template: 'BUY' | 'SELL';
  currency: string;
  exchangeCode: string | null;
  maxDeviationPercent: number;
  totalPrice: number;
  requiresConfirmation: boolean;
  guardCode: 'PRICE_TOO_HIGH' | 'PRICE_TOO_LOW' | 'PRICE_UNKNOWN' | null;
  items: DraftPriceDeviationItem[];
  tooHighItems: DraftPriceDeviationItem[];
  tooLowItems: DraftPriceDeviationItem[];
  unknownPriceItems: DraftPriceDeviationItem[];
}

export interface EvaluateDraftPriceDeviationInput {
  template: 'BUY' | 'SELL';
  currency: string;
  items: readonly { commodity: string; amount: number; price?: number }[];
  fallbackPrice?: number;
  exchangeCode?: string;
  exchangeCurrency?: string | null;
  maxDeviationPercent?: number;
  resolveTicker?: (commodity: string) => string;
  getOrderBook?: (ticker: string, exchangeCode: string) => OrderBookSnapshot | undefined;
  getFioPrice?: (exchangeCode: string, ticker: string) => TickerPriceInfo | undefined;
  getSameCurrencyFallbackFioPrices?: (
    ticker: string,
    currency: string,
  ) => readonly TickerPriceInfo[];
}

export function evaluateDraftPriceDeviation(
  input: EvaluateDraftPriceDeviationInput,
): DraftPriceDeviationSummary {
  const maxDeviationPercent = input.maxDeviationPercent ?? DEFAULT_MAX_PREMIUM_PERCENT;
  const currency = input.currency.trim().toUpperCase();
  const exchangeCode =
    input.exchangeCode !== undefined && input.exchangeCode.trim().length > 0
      ? input.exchangeCode.trim().toUpperCase()
      : null;
  const rawExchangeCurrency = input.exchangeCurrency?.trim().toUpperCase() ?? '';
  const exchangeCurrency = rawExchangeCurrency.length > 0 ? rawExchangeCurrency : null;
  const exchangeCurrencyMatches =
    exchangeCode !== null && exchangeCurrency !== null && exchangeCurrency === currency;
  const currencyMismatch =
    exchangeCode !== null && exchangeCurrency !== null && exchangeCurrency !== currency;

  const items: DraftPriceDeviationItem[] = [];
  let totalPrice = 0;

  for (const row of input.items) {
    const ticker = (input.resolveTicker?.(row.commodity) ?? row.commodity).trim().toUpperCase();
    const unitPrice = row.price ?? input.fallbackPrice ?? 0;
    const rowTotal = cleanNumber(unitPrice * row.amount);
    totalPrice += rowTotal;

    const useLocalExchange = exchangeCurrencyMatches;
    const orderBook = useLocalExchange ? input.getOrderBook?.(ticker, exchangeCode) : undefined;
    const rawBookCurrency = orderBook?.currency?.code?.trim().toUpperCase() ?? '';
    const bookCurrency = rawBookCurrency.length > 0 ? rawBookCurrency : null;
    const validOrderBook =
      orderBook !== undefined &&
      (bookCurrency === currency || (bookCurrency === null && exchangeCurrencyMatches))
        ? orderBook
        : undefined;
    const exchangeFio = useLocalExchange ? input.getFioPrice?.(exchangeCode, ticker) : undefined;
    const fallbackFioList = input.getSameCurrencyFallbackFioPrices?.(ticker, currency) ?? [];

    // Do NOT pass UNIVERSE here because FIO UNIVERSE averages may span mixed currencies.
    const { referenceAverage, priceAverage, vwap7d, averageSource } = resolveReferenceAverage({
      exchangeFio,
      fallbackFioList,
      orderBook: validOrderBook,
    });

    const deviationPercent =
      referenceAverage !== null && referenceAverage > 0
        ? cleanNumber(((unitPrice - referenceAverage) / referenceAverage) * 100)
        : null;
    const isTooHigh =
      input.template === 'BUY' &&
      deviationPercent !== null &&
      deviationPercent > maxDeviationPercent;
    const isTooLow =
      input.template === 'SELL' &&
      deviationPercent !== null &&
      deviationPercent < -maxDeviationPercent;
    const isPriceUnknown = referenceAverage === null;

    items.push({
      ticker,
      amount: row.amount,
      unitPrice,
      totalPrice: rowTotal,
      referenceAverage,
      priceAverage,
      vwap7d,
      averageSource,
      deviationPercent,
      isTooHigh,
      isTooLow,
      isPriceUnknown,
      currencyMismatch,
    });
  }

  const tooHighItems = items.filter(x => x.isTooHigh);
  const tooLowItems = items.filter(x => x.isTooLow);
  const unknownPriceItems = items.filter(x => x.isPriceUnknown);

  const guardCode: DraftPriceDeviationSummary['guardCode'] =
    tooHighItems.length > 0
      ? 'PRICE_TOO_HIGH'
      : tooLowItems.length > 0
        ? 'PRICE_TOO_LOW'
        : unknownPriceItems.length > 0
          ? 'PRICE_UNKNOWN'
          : null;

  return {
    template: input.template,
    currency,
    exchangeCode,
    maxDeviationPercent,
    totalPrice: cleanNumber(totalPrice),
    requiresConfirmation: guardCode !== null,
    guardCode,
    items,
    tooHighItems,
    tooLowItems,
    unknownPriceItems,
  };
}
