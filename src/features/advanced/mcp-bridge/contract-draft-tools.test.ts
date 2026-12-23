import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  draftsFetched: true,
  drafts: [] as PrunApi.ContractDraft[],
  cxFetched: true,
  cxPrices: new Map<string, Map<string, { PriceAverage?: number; VWAP7D?: number }>>(),
  exchanges: [] as PrunApi.Exchange[],
  orderBooks: new Map<
    string,
    {
      currency?: { code?: string };
      priceAverage?: { amount?: number };
      sellingOrders: { amount: number | null; limit: { amount: number } }[];
    }
  >(),
  buildPayloadError: undefined as Error | undefined,
  createResult: {
    id: 'draft-new',
    naturalId: 'CD-NEW-1',
    name: 'Test',
    status: 'VALID',
    preamble: null,
    creation: { timestamp: 1000 },
    conditions: [],
  } as PrunApi.ContractDraft,
  createError: undefined as Error | undefined,
  updateResult: {
    id: 'draft-1',
    naturalId: 'CD-OLD-1',
    name: 'Updated',
    status: 'VALID',
    preamble: null,
    creation: { timestamp: 1000 },
    conditions: [],
  } as PrunApi.ContractDraft,
};

vi.mock('@src/infrastructure/mcp/bridge', () => ({
  McpBridgeError: class McpBridgeError extends Error {
    constructor(
      public readonly code: string,
      message: string,
      public readonly details?: unknown,
    ) {
      super(message);
      this.name = 'McpBridgeError';
    }
  },
}));

vi.mock('@src/utils/format', () => ({
  fixed02: (value: number) => value.toFixed(2),
}));

vi.mock('@src/infrastructure/prun-api/data/contracts', () => ({
  contractsStore: { fetched: { value: true }, all: { value: [] } },
  isFactionContract: (c: PrunApi.Contract) => c.partner.countryCode !== undefined,
}));

vi.mock('@src/core/balance/contract-conditions', () => ({
  calculateDeadline: () => Number.POSITIVE_INFINITY,
}));

vi.mock('@src/core/contract-shipment', () => ({
  getDepartTargets: () => [],
}));

vi.mock('@src/features/XIT/CONTSS/delivery-eta', () => ({
  getDeliveryEstimates: () => [],
}));

vi.mock('@src/infrastructure/prun-api/data/api-messages', () => ({
  onApiMessage: () => {},
  onApiMessageForce: () => {},
  onActionAck: () => {},
}));

vi.mock('@src/infrastructure/prun-api/data/user-data', () => ({
  companyContextId: { value: 'ctx-1' },
}));

vi.mock('@src/infrastructure/prun-api/socket-io-middleware', () => ({
  sendServerMessage: vi.fn(() => true),
}));

vi.mock('@src/infrastructure/prun-api/data/sites', () => ({
  sitesStore: { getByPlanetNaturalIdOrName: () => undefined },
}));

vi.mock('@src/infrastructure/prun-api/data/warehouses', () => ({
  warehousesStore: { getByEntityNaturalIdOrName: () => undefined },
}));

vi.mock('@src/infrastructure/prun-api/data/stations', () => ({
  stationsStore: { getByNaturalId: () => undefined, getByName: () => undefined },
}));

vi.mock('@src/infrastructure/prun-api/data/planets', () => ({
  planetsStore: { find: () => undefined },
}));

vi.mock('@src/infrastructure/prun-api/contract-draft-socket', async () => {
  const actual = await vi.importActual<
    typeof import('@src/infrastructure/prun-api/contract-draft-socket')
  >('@src/infrastructure/prun-api/contract-draft-socket');
  return {
    ContractDraftError: actual.ContractDraftError,
    validateDraftConfig: actual.validateDraftConfig,
    buildDraftTemplatePayload: vi.fn(async (cfg: { template: string }) => {
      if (state.buildPayloadError) {
        throw state.buildPayloadError;
      }
      return {
        template: cfg.template,
        parameters: { template: cfg.template, mock: true },
      };
    }),
    createAndFillDraftBySocket: vi.fn(async () => {
      if (state.createError) {
        throw state.createError;
      }
      return state.createResult;
    }),
    applyDraftConfigBySocket: vi.fn(async () => state.updateResult),
  };
});

vi.mock('@src/infrastructure/prun-api/data/contract-drafts', () => ({
  contractDraftsStore: {
    fetched: {
      get value() {
        return state.draftsFetched;
      },
    },
    all: {
      get value() {
        return state.draftsFetched || state.drafts.length > 0 ? state.drafts : undefined;
      },
    },
    getById: (id: string) => state.drafts.find(x => x.id === id),
    getByNaturalId: (id?: string | null) =>
      id ? state.drafts.find(x => x.naturalId.toUpperCase() === id.toUpperCase()) : undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/exchanges', () => {
  const exchanges: PrunApi.Exchange[] = [
    {
      id: 'ex-ic1',
      code: 'IC1',
      name: 'Hortus Station Commodity Exchange',
      currency: { code: 'ICA', name: 'Austral', numericCode: 5, decimals: 2 },
      operator: { id: 'op', code: 'IC', name: 'IC' },
      address: {
        lines: [
          { entity: { id: 'st-hrt', naturalId: 'HRT', name: 'Hortus Station' }, type: 'STATION' },
        ],
      },
    },
    {
      id: 'ex-ci1',
      code: 'CI1',
      name: 'Benten Station Commodity Exchange',
      currency: { code: 'CIS', name: 'Sol', numericCode: 2, decimals: 2 },
      operator: { id: 'op2', code: 'CI', name: 'CI' },
      address: {
        lines: [
          { entity: { id: 'st-ben', naturalId: 'BEN', name: 'Benten Station' }, type: 'STATION' },
        ],
      },
    },
  ];
  return {
    exchangesStore: {
      all: {
        get value() {
          return state.exchanges.length > 0 ? state.exchanges : exchanges;
        },
      },
      getByCode: (code?: string) =>
        (state.exchanges.length > 0 ? state.exchanges : exchanges).find(x => x.code === code),
      getByNaturalId: (nat?: string) =>
        (state.exchanges.length > 0 ? state.exchanges : exchanges).find(
          x => x.address.lines[0]?.entity?.naturalId === nat,
        ),
      getByName: (name?: string) =>
        (state.exchanges.length > 0 ? state.exchanges : exchanges).find(x => x.name === name),
    },
  };
});

vi.mock('@src/infrastructure/prun-api/data/cxob', () => ({
  cxobStore: {
    getByTicker: (ticker: string) => state.orderBooks.get(ticker),
  },
}));

vi.mock('@src/infrastructure/prun-api/data/materials', () => ({
  materialsStore: {
    getByTicker: (t: string) => ({ id: `mat-${t}`, ticker: t.toUpperCase() }),
    getByName: () => undefined,
    getById: () => undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/addresses', () => ({
  encodeAddress: () => undefined,
}));

vi.mock('@src/infrastructure/fio/cx', () => ({
  cxStore: {
    get fetched() {
      return state.cxFetched;
    },
    get prices() {
      return state.cxPrices;
    },
  },
}));

vi.mock('@src/features/XIT/CONTGEN/new-and-fill', () => ({
  openContractDraftBuffer: vi.fn(async () => ({ bufferOpened: true })),
  newContractDraftToGenerator: vi.fn(async () => ({
    newNaturalId: 'CD-GEN-1',
    bufferOpened: true,
  })),
}));

import { createContractDraftTools } from './contract-draft-tools';
import {
  ContractDraftError,
  applyDraftConfigBySocket,
  createAndFillDraftBySocket,
} from '@src/infrastructure/prun-api/contract-draft-socket';
import {
  newContractDraftToGenerator,
  openContractDraftBuffer,
} from '@src/features/XIT/CONTGEN/new-and-fill';

function draftTool() {
  return createContractDraftTools()[0];
}

describe('mcp-bridge/contract-draft-tools', () => {
  beforeEach(() => {
    state.draftsFetched = true;
    state.drafts = [
      {
        id: 'draft-1',
        naturalId: 'CD-OLD-1',
        name: 'Old',
        status: 'VALID',
        preamble: null,
        creation: { timestamp: 1000 },
        conditions: [],
      },
    ];
    state.cxFetched = true;
    state.cxPrices = new Map([
      ['IC1', new Map([['RAT', { PriceAverage: 100 }]])],
      ['CI1', new Map([['RAT', { PriceAverage: 500 }]])],
    ]);
    state.exchanges = [];
    state.orderBooks = new Map();
    state.buildPayloadError = undefined;
    state.createError = undefined;
    vi.clearAllMocks();
  });

  it('allows mode="plan" with allowWrite=false and reports BUY PRICE_TOO_HIGH / SELL PRICE_TOO_LOW', async () => {
    const buyPlan = (await draftTool().handler(
      {
        mode: 'plan',
        config: {
          template: 'BUY',
          currency: 'ICA',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 10, price: 150 }],
        },
      },
      { allowWrite: false },
    )) as {
      estimatedTotal: number;
      sentToPartner: boolean;
      pricing: { guardCode: string; requiresConfirmation: boolean };
    };
    expect(buyPlan.estimatedTotal).toBe(1500);
    expect(buyPlan.sentToPartner).toBe(false);
    expect(buyPlan.pricing.guardCode).toBe('PRICE_TOO_HIGH');
    expect(buyPlan.pricing.requiresConfirmation).toBe(true);

    const sellPlan = (await draftTool().handler(
      {
        mode: 'plan',
        config: {
          template: 'SELL',
          currency: 'ICA',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 10, price: 50 }],
        },
      },
      { allowWrite: false },
    )) as { pricing: { guardCode: string } };
    expect(sellPlan.pricing.guardCode).toBe('PRICE_TOO_LOW');
  });

  it('blocks mismatched currency exchange prices and throws PRICE_UNKNOWN when no same-currency price exists', async () => {
    state.cxPrices = new Map([['CI1', new Map([['RAT', { PriceAverage: 500 }]])]]);
    const res = (await draftTool().handler(
      {
        mode: 'plan',
        config: {
          template: 'BUY',
          currency: 'ICA',
          location: 'CI1',
          items: [{ commodity: 'RAT', amount: 10, price: 100 }],
        },
      },
      { allowWrite: false },
    )) as { pricing: { guardCode: string; items: Array<{ currencyMismatch: boolean }> } };
    expect(res.pricing.guardCode).toBe('PRICE_UNKNOWN');
    expect(res.pricing.items[0].currencyMismatch).toBe(true);

    await expect(
      draftTool().handler(
        {
          mode: 'create',
          config: {
            template: 'BUY',
            currency: 'ICA',
            location: 'CI1',
            items: [{ commodity: 'RAT', amount: 10, price: 100 }],
          },
        },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'PRICE_UNKNOWN' });
  });

  it('enforces allowWrite and price guards on create/update, and honors confirmPriceDeviation', async () => {
    const config = {
      template: 'BUY',
      currency: 'ICA',
      location: 'HRT',
      items: [{ commodity: 'RAT', amount: 10, price: 150 }],
    };

    await expect(
      draftTool().handler({ mode: 'create', config }, { allowWrite: false }),
    ).rejects.toMatchObject({ code: 'WRITE_DISABLED' });

    await expect(
      draftTool().handler({ mode: 'create', config }, { allowWrite: true }),
    ).rejects.toMatchObject({ code: 'PRICE_TOO_HIGH' });

    const created = (await draftTool().handler(
      { mode: 'create', config, confirmPriceDeviation: true, openBuffer: false },
      { allowWrite: true },
    )) as { mode: string; naturalId: string; bufferOpened: boolean; sentToPartner: boolean };
    expect(created).toMatchObject({
      mode: 'create',
      naturalId: 'CD-NEW-1',
      bufferOpened: false,
      sentToPartner: false,
    });
    expect(openContractDraftBuffer).not.toHaveBeenCalled();

    const toGen = (await draftTool().handler(
      { mode: 'create', config, confirmPriceDeviation: true, toGenerator: true },
      { allowWrite: true },
    )) as { toGenerator: boolean; naturalId: string };
    expect(toGen).toMatchObject({ toGenerator: true, naturalId: 'CD-GEN-1' });
    expect(newContractDraftToGenerator).toHaveBeenCalledTimes(1);

    await expect(
      draftTool().handler(
        { mode: 'update', naturalId: 'CD-OLD-1', config, toGenerator: true },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    const updated = (await draftTool().handler(
      { mode: 'update', naturalId: 'CD-OLD-1', config, confirmPriceDeviation: true },
      { allowWrite: true },
    )) as { mode: string; naturalId: string; sentToPartner: boolean };
    expect(updated).toMatchObject({ mode: 'update', naturalId: 'CD-OLD-1', sentToPartner: false });
    expect(applyDraftConfigBySocket).toHaveBeenCalledTimes(1);
  });

  it('skips CX price guard for SHIP and LOAN templates', async () => {
    const ship = (await draftTool().handler(
      {
        mode: 'create',
        openBuffer: false,
        config: {
          template: 'SHIP',
          currency: 'ICA',
          origin: 'HRT',
          destination: 'BEN',
          price: 5000,
          items: [{ commodity: 'RAT', amount: 100 }],
        },
      },
      { allowWrite: true },
    )) as { pricing: null; estimatedTotal: number };
    expect(ship.pricing).toBeNull();
    expect(ship.estimatedTotal).toBe(5000);

    const loan = (await draftTool().handler(
      {
        mode: 'create',
        openBuffer: false,
        config: {
          template: 'LOAN_INTEREST',
          currency: 'ICA',
          role: 'LENDER',
          amount: 10000,
          interestRate: 0.02,
          interval: 7,
          duration: 4,
        },
      },
      { allowWrite: true },
    )) as { pricing: null; estimatedTotal: number };
    expect(loan.pricing).toBeNull();
    expect(loan.estimatedTotal).toBe(10000);
    expect(createAndFillDraftBySocket).toHaveBeenCalledTimes(2);
  });

  it('preserves ContractDraftError stage/outcome/draftId/naturalId details', async () => {
    state.createError = new ContractDraftError('模板写入超时', {
      stage: 'set_template',
      outcome: 'timeout',
      draftId: 'd-partial',
      naturalId: 'CD-PART-1',
    });

    await expect(
      draftTool().handler(
        {
          mode: 'create',
          config: {
            template: 'BUY',
            currency: 'ICA',
            location: 'HRT',
            items: [{ commodity: 'RAT', amount: 10, price: 100 }],
          },
        },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({
      code: 'DRAFT_FAILED',
      details: {
        stage: 'set_template',
        outcome: 'timeout',
        draftId: 'd-partial',
        naturalId: 'CD-PART-1',
      },
    });
  });

  it('covers review edge cases: confirm type, SELL guard, negative threshold, update lookup, toGenerator pre-validation, and currency fail-closed', async () => {
    const sellConfig = {
      template: 'SELL',
      currency: 'ICA',
      location: 'HRT',
      items: [{ commodity: 'RAT', amount: 10, price: 50 }],
    };

    await expect(
      draftTool().handler(
        { mode: 'create', config: sellConfig, confirmPriceDeviation: 'true' },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    await expect(
      draftTool().handler(
        { mode: 'plan', config: sellConfig, maxDeviationPercent: -1 },
        { allowWrite: false },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    await expect(
      draftTool().handler({ mode: 'create', config: sellConfig }, { allowWrite: true }),
    ).rejects.toMatchObject({ code: 'PRICE_TOO_LOW' });

    await expect(
      draftTool().handler(
        { mode: 'update', naturalId: 'CD-OLD-1', config: sellConfig },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'PRICE_TOO_LOW' });

    // draftId + naturalId mismatch
    await expect(
      draftTool().handler(
        {
          mode: 'update',
          draftId: 'draft-1',
          naturalId: 'CD-OTHER',
          config: sellConfig,
          confirmPriceDeviation: true,
        },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    // update NOT_FOUND vs DATA_NOT_READY
    await expect(
      draftTool().handler(
        {
          mode: 'update',
          naturalId: 'CD-MISSING',
          config: sellConfig,
          confirmPriceDeviation: true,
        },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    state.draftsFetched = false;
    state.drafts = [];
    await expect(
      draftTool().handler(
        {
          mode: 'update',
          naturalId: 'CD-MISSING',
          config: sellConfig,
          confirmPriceDeviation: true,
        },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'DATA_NOT_READY' });
    state.draftsFetched = true;

    // toGenerator: true cannot combine with openBuffer: false
    await expect(
      draftTool().handler(
        {
          mode: 'create',
          config: sellConfig,
          confirmPriceDeviation: true,
          toGenerator: true,
          openBuffer: false,
        },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    // toGenerator: true pre-validates material/location before creating empty draft
    state.buildPayloadError = new Error('未找到物料「NOPE」');
    await expect(
      draftTool().handler(
        {
          mode: 'create',
          config: {
            template: 'BUY',
            currency: 'ICA',
            location: 'HRT',
            items: [{ commodity: 'NOPE', amount: 1, price: 1 }],
          },
          confirmPriceDeviation: true,
          toGenerator: true,
        },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_DRAFT_CONFIG' });
    expect(newContractDraftToGenerator).not.toHaveBeenCalled();
    state.buildPayloadError = undefined;

    // Multi-item PRICE_TOO_HIGH + PRICE_UNKNOWN; UNIVERSE and cross-currency exchanges excluded
    state.cxPrices = new Map([
      ['IC1', new Map([['RAT', { PriceAverage: 100 }]])],
      ['CI1', new Map([['XYZ', { PriceAverage: 50 }]])],
      ['UNIVERSE', new Map([['XYZ', { PriceAverage: 50 }]])],
    ]);
    const multiPlan = (await draftTool().handler(
      {
        mode: 'plan',
        config: {
          template: 'BUY',
          currency: 'ICA',
          location: 'HRT',
          items: [
            { commodity: 'RAT', amount: 10, price: 150 },
            { commodity: 'XYZ', amount: 5, price: 50 },
          ],
        },
      },
      { allowWrite: false },
    )) as {
      pricing: {
        guardCode: string;
        tooHighItems: Array<{ ticker: string }>;
        unknownPriceItems: Array<{ ticker: string }>;
      };
    };
    expect(multiPlan.pricing.guardCode).toBe('PRICE_TOO_HIGH');
    expect(multiPlan.pricing.tooHighItems.map(x => x.ticker)).toEqual(['RAT']);
    expect(multiPlan.pricing.unknownPriceItems.map(x => x.ticker)).toEqual(['XYZ']);

    // Missing exchangeCurrency fails closed instead of using local exchangeFio
    state.exchanges = [
      {
        id: 'ex-ic1',
        code: 'IC1',
        name: 'Hortus Station Commodity Exchange',
        currency: { code: '', name: '', numericCode: 0, decimals: 2 },
        operator: { id: 'op', code: 'IC', name: 'IC' },
        address: {
          lines: [
            { entity: { id: 'st-hrt', naturalId: 'HRT', name: 'Hortus Station' }, type: 'STATION' },
          ],
        },
      },
    ];
    state.cxPrices = new Map([['IC1', new Map([['RAT', { PriceAverage: 100 }]])]]);
    const failClosed = (await draftTool().handler(
      {
        mode: 'plan',
        config: {
          template: 'BUY',
          currency: 'ICA',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 10, price: 150 }],
        },
      },
      { allowWrite: false },
    )) as { pricing: { guardCode: string } };
    expect(failClosed.pricing.guardCode).toBe('PRICE_UNKNOWN');
  });
});
