import { McpBridgeError, type McpToolDefinition } from '@src/infrastructure/mcp/bridge';
import {
  ContractDraftError,
  applyDraftConfigBySocket,
  buildDraftTemplatePayload,
  createAndFillDraftBySocket,
  validateDraftConfig,
  type DraftConfig,
} from '@src/infrastructure/prun-api/contract-draft-socket';
import { contractDraftsStore } from '@src/infrastructure/prun-api/data/contract-drafts';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { encodeAddress } from '@src/infrastructure/prun-api/data/addresses';
import { cxStore, type TickerPriceInfo } from '@src/infrastructure/fio/cx';
import {
  newContractDraftToGenerator,
  openContractDraftBuffer,
} from '@src/features/XIT/CONTGEN/new-and-fill';
import { calcItemsEstimatedTotal } from '@src/features/XIT/CONTGEN/draft-pricing';
import { optBoolean, optNumber, optRecord, optString, sanitizeJson } from './helpers';
import { DEFAULT_MAX_PREMIUM_PERCENT } from './fleet-pricing';
import {
  evaluateDraftPriceDeviation,
  requireContractDraftsStoreReady,
  summarizeDraft,
  type DraftPriceDeviationSummary,
} from './contract-helpers';

function findExchangeForLocation(location: string | undefined): PrunApi.Exchange | undefined {
  if (!location) {
    return undefined;
  }
  const trimmed = location.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const upper = trimmed.toUpperCase();
  const byDirect =
    exchangesStore.getByCode(upper) ??
    exchangesStore.getByNaturalId(upper) ??
    exchangesStore.getByName(trimmed);
  if (byDirect !== undefined) {
    return byDirect;
  }
  const lower = trimmed.toLowerCase();
  return exchangesStore.all.value?.find(ex => encodeAddress(ex.address)?.toLowerCase() === lower);
}

function evaluateDraftPricingFromStores(
  config: DraftConfig,
  maxDeviationPercent: number,
): DraftPriceDeviationSummary | null {
  if (config.template !== 'BUY' && config.template !== 'SELL') {
    return null;
  }
  const exchange = findExchangeForLocation(config.location);
  const exchangeCode = exchange?.code;
  const exchangeCurrency = exchange?.currency.code ?? null;

  return evaluateDraftPriceDeviation({
    template: config.template,
    currency: config.currency,
    items: config.items,
    fallbackPrice: config.price,
    exchangeCode,
    exchangeCurrency,
    maxDeviationPercent,
    resolveTicker: commodity => {
      const trimmed = commodity.trim();
      const mat =
        materialsStore.getByTicker(trimmed) ??
        materialsStore.getByName(trimmed) ??
        materialsStore.getById(trimmed);
      return mat?.ticker ?? trimmed.toUpperCase();
    },
    getOrderBook: (ticker, code) => cxobStore.getByTicker(`${ticker}.${code}`),
    getFioPrice: (code, ticker) => {
      const prices = cxStore.prices as Map<string, Map<string, TickerPriceInfo>> | undefined;
      if (!cxStore.fetched || prices === undefined) {
        return undefined;
      }
      return prices.get(code)?.get(ticker);
    },
    getSameCurrencyFallbackFioPrices: (ticker, currency) => {
      const prices = cxStore.prices as Map<string, Map<string, TickerPriceInfo>> | undefined;
      if (!cxStore.fetched || prices === undefined) {
        return [];
      }
      const list: TickerPriceInfo[] = [];
      for (const [code, exchangePrices] of prices.entries()) {
        if (code === 'UNIVERSE' || code === exchangeCode) {
          continue;
        }
        const exCurrency = exchangesStore.getByCode(code)?.currency.code?.toUpperCase();
        if (exCurrency !== currency) {
          continue;
        }
        const info = exchangePrices.get(ticker);
        if (info !== undefined) {
          list.push(info);
        }
      }
      return list;
    },
  });
}

function buildDeviationWarning(pricing: DraftPriceDeviationSummary): string | undefined {
  if (!pricing.requiresConfirmation) {
    return undefined;
  }
  const parts: string[] = [];
  if (pricing.tooHighItems.length > 0) {
    parts.push(
      `BUY 单价高于参考均价超 ${pricing.maxDeviationPercent}%：${pricing.tooHighItems
        .map(x => `${x.ticker} (+${x.deviationPercent?.toFixed(1)}%)`)
        .join('、')}`,
    );
  }
  if (pricing.tooLowItems.length > 0) {
    parts.push(
      `SELL 单价低于参考均价超 ${pricing.maxDeviationPercent}%：${pricing.tooLowItems
        .map(x => `${x.ticker} (${x.deviationPercent?.toFixed(1)}%)`)
        .join('、')}`,
    );
  }
  if (pricing.unknownPriceItems.length > 0) {
    parts.push(`缺少同币种参考均价：${pricing.unknownPriceItems.map(x => x.ticker).join('、')}`);
  }
  return `${parts.join('；')}。请核对价格或传入 confirmPriceDeviation: true 确认继续。`;
}

function wrapContractDraftError(error: unknown): McpBridgeError {
  if (error instanceof McpBridgeError) {
    return error;
  }
  if (error instanceof ContractDraftError) {
    return new McpBridgeError('DRAFT_FAILED', error.message, {
      stage: error.stage,
      outcome: error.outcome,
      draftId: error.draftId ?? null,
      naturalId: error.naturalId ?? null,
    });
  }
  return new McpBridgeError(
    'INVALID_DRAFT_CONFIG',
    error instanceof Error ? error.message : String(error),
  );
}

function calcEstimatedDraftTotal(config: DraftConfig): number | null {
  if (config.template === 'BUY' || config.template === 'SELL') {
    return calcItemsEstimatedTotal(
      config.items.map(x => ({
        ticker: x.commodity,
        amount: x.amount,
        price: x.price ?? config.price,
      })),
    );
  }
  if (config.template === 'SHIP') {
    return config.price ?? null;
  }
  return config.amount ?? null;
}

export function createContractDraftTools(): McpToolDefinition[] {
  return [
    {
      name: 'prun_contracts_draft',
      requiresWrite: false,
      handler: async (params, ctx) => {
        const mode = (optString(params, 'mode') ?? 'plan').toLowerCase();
        if (mode !== 'plan' && mode !== 'create' && mode !== 'update') {
          throw new McpBridgeError('INVALID_PARAMS', '参数 mode 必须是 plan / create / update');
        }
        if ((mode === 'create' || mode === 'update') && !ctx.allowWrite) {
          throw new McpBridgeError(
            'WRITE_DISABLED',
            'MCP 写操作未启用，请在 XIT SET -> MCP 中手动开启',
          );
        }

        const rawConfig = optRecord(params, 'config');
        if (rawConfig === undefined) {
          throw new McpBridgeError('INVALID_PARAMS', '缺少必需参数 config');
        }

        const maxDeviationPercent =
          optNumber(params, 'maxDeviationPercent') ?? DEFAULT_MAX_PREMIUM_PERCENT;
        if (maxDeviationPercent < 0) {
          throw new McpBridgeError('INVALID_PARAMS', '参数 maxDeviationPercent 必须大于等于 0');
        }
        const confirmPriceDeviation = optBoolean(params, 'confirmPriceDeviation') ?? false;
        const toGenerator = optBoolean(params, 'toGenerator') ?? false;

        if (mode === 'update' && toGenerator) {
          throw new McpBridgeError('INVALID_PARAMS', 'mode="update" 不支持 toGenerator');
        }

        let config: DraftConfig;
        try {
          config = validateDraftConfig(rawConfig);
        } catch (error) {
          throw wrapContractDraftError(error);
        }

        const pricing = evaluateDraftPricingFromStores(config, maxDeviationPercent);
        const estimatedTotal = calcEstimatedDraftTotal(config);
        const warnings: string[] = [];
        const deviationWarning = pricing !== null ? buildDeviationWarning(pricing) : undefined;
        if (deviationWarning !== undefined) {
          warnings.push(deviationWarning);
        }
        if (pricing?.items.some(x => x.currencyMismatch)) {
          warnings.push('所选交易所币种与合同币种不一致，已跳过该交易所报价并改用同币种参考价。');
        }

        if (mode === 'plan') {
          let payload: Awaited<ReturnType<typeof buildDraftTemplatePayload>>;
          try {
            payload = await buildDraftTemplatePayload(config);
          } catch (error) {
            throw wrapContractDraftError(error);
          }
          return sanitizeJson({
            mode: 'plan',
            config,
            estimatedTotal,
            currency: config.currency,
            parameters: payload.parameters,
            pricing,
            warnings,
            sentToPartner: false,
          });
        }

        if (pricing !== null && pricing.requiresConfirmation && !confirmPriceDeviation) {
          throw new McpBridgeError(
            pricing.guardCode ?? 'PRICE_UNKNOWN',
            deviationWarning ?? '合同价格偏离参考均价或缺少参考报价，请确认后重试。',
            { pricing },
          );
        }

        if (mode === 'create') {
          const openBuffer = optBoolean(params, 'openBuffer') ?? true;
          try {
            if (toGenerator) {
              const result = await newContractDraftToGenerator(JSON.stringify(config));
              return sanitizeJson({
                mode: 'create',
                toGenerator: true,
                naturalId: result.newNaturalId,
                bufferOpened: result.bufferOpened,
                ...(result.bufferError ? { bufferError: result.bufferError } : {}),
                estimatedTotal,
                currency: config.currency,
                pricing,
                warnings,
                sentToPartner: false,
              });
            }

            const draft = await createAndFillDraftBySocket(config);
            const bufferResult = openBuffer
              ? await openContractDraftBuffer(draft.naturalId)
              : { bufferOpened: false };
            return sanitizeJson({
              mode: 'create',
              toGenerator: false,
              ...summarizeDraft(draft),
              ...bufferResult,
              estimatedTotal,
              currency: config.currency,
              pricing,
              warnings,
              sentToPartner: false,
            });
          } catch (error) {
            throw wrapContractDraftError(error);
          }
        }

        // mode === 'update'
        const draftId = optString(params, 'draftId');
        const naturalId = optString(params, 'naturalId');
        if (draftId === undefined && naturalId === undefined) {
          throw new McpBridgeError('INVALID_PARAMS', 'mode="update" 必须提供 draftId 或 naturalId');
        }

        const existing =
          (draftId !== undefined ? contractDraftsStore.getById(draftId) : undefined) ??
          (naturalId !== undefined ? contractDraftsStore.getByNaturalId(naturalId) : undefined);
        if (existing === undefined) {
          if (
            !contractDraftsStore.fetched.value &&
            (contractDraftsStore.all.value?.length ?? 0) === 0
          ) {
            requireContractDraftsStoreReady(
              contractDraftsStore.fetched.value,
              contractDraftsStore.all.value,
            );
          }
          throw new McpBridgeError('NOT_FOUND', `未找到合同草案：${naturalId ?? draftId}`);
        }

        const openBuffer = optBoolean(params, 'openBuffer') ?? false;
        try {
          const updated = await applyDraftConfigBySocket(existing, config, {
            getLatestDraft: () =>
              contractDraftsStore.getById(existing.id) ??
              contractDraftsStore.getByNaturalId(existing.naturalId),
          });
          const bufferResult = openBuffer
            ? await openContractDraftBuffer(updated.naturalId)
            : { bufferOpened: false };
          return sanitizeJson({
            mode: 'update',
            ...summarizeDraft(updated),
            ...bufferResult,
            estimatedTotal,
            currency: config.currency,
            pricing,
            warnings,
            sentToPartner: false,
          });
        } catch (error) {
          throw wrapContractDraftError(error);
        }
      },
    },
  ];
}
