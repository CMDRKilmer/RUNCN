import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  contractsFetched: true,
  contracts: [] as PrunApi.Contract[],
  draftsFetched: true,
  drafts: [] as PrunApi.ContractDraft[],
  singleDrafts: new Map<string, PrunApi.ContractDraft>(),
  departTargets: [] as Array<{
    key: string;
    registration?: string;
    shipName?: string;
    state: string;
    label: string;
    destinationId: string;
    destinationLabel: string;
    ready: boolean;
    hint: string;
    pickupIds: string[];
  }>,
  openSfcResult: { ok: true } as { ok: boolean; message?: string },
  showBufferResult: undefined as HTMLDivElement | undefined,
  confirmResult: {
    clicksAttempted: 1,
    toastsDismissed: 0,
    stoppedReason: 'no_more_buttons' as 'no_more_buttons' | 'max_iterations' | 'disconnected',
  },
  onConfirm: undefined as (() => void) | undefined,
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

vi.mock('@src/infrastructure/prun-api/data/contracts', () => ({
  contractsStore: {
    fetched: {
      get value() {
        return state.contractsFetched;
      },
    },
    all: {
      get value() {
        return state.contractsFetched || state.contracts.length > 0 ? state.contracts : undefined;
      },
    },
    active: {
      get value() {
        return state.contracts.filter(
          x =>
            x.status === 'CLOSED' ||
            x.status === 'PARTIALLY_FULFILLED' ||
            x.status === 'DEADLINE_EXCEEDED',
        );
      },
    },
    getById: (id: string) => state.contracts.find(x => x.id === id),
  },
  isFactionContract: (c: PrunApi.Contract) => c.partner.countryCode !== undefined,
}));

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
    getByNaturalId: (id?: string | null) => {
      if (!id) {
        return undefined;
      }
      return (
        state.drafts.find(x => x.naturalId.toUpperCase() === id.toUpperCase()) ??
        state.singleDrafts.get(id.toUpperCase())
      );
    },
  },
}));

vi.mock('@src/core/balance/contract-conditions', () => ({
  calculateDeadline: (_contract: PrunApi.Contract, cond: PrunApi.ContractCondition) =>
    cond.deadline?.timestamp ?? Number.POSITIVE_INFINITY,
  selfCurrentConditions: {
    get value() {
      const items: Array<{
        contract: PrunApi.Contract;
        condition: PrunApi.ContractCondition;
        isSelf: boolean;
        deadline: number;
        dependencies: PrunApi.ContractCondition[];
      }> = [];
      for (const contract of state.contracts) {
        for (const condition of contract.conditions) {
          if (condition.party === contract.party && condition.status !== 'FULFILLED') {
            items.push({
              contract,
              condition,
              isSelf: true,
              deadline: condition.deadline?.timestamp ?? Number.POSITIVE_INFINITY,
              dependencies: condition.dependencies
                .map(id => contract.conditions.find(x => x.id === id))
                .filter((x): x is PrunApi.ContractCondition => x !== undefined),
            });
          }
        }
      }
      return items;
    },
  },
  selfNonCurrentConditions: { value: [] },
  partnerCurrentConditions: { value: [] },
}));

vi.mock('@src/core/contract-shipment', () => ({
  buildShipmentIndex: () => new Map(),
  getDepartTargets: () => state.departTargets,
  openSfcAndFill: vi.fn(async () => state.openSfcResult),
}));

vi.mock('@src/features/XIT/CONTSS/delivery-eta', () => ({
  getDeliveryEstimates: () => [],
}));

vi.mock('@src/core/contract-confirm', async importOriginal => {
  const actual = await importOriginal<typeof import('@src/core/contract-confirm')>();
  return {
    ...actual,
    confirmAllConditionsInRoot: vi.fn(async () => {
      state.onConfirm?.();
      return state.confirmResult;
    }),
  };
});

vi.mock('@src/infrastructure/prun-ui/buffers', () => ({
  showBuffer: vi.fn(async () => state.showBufferResult),
}));

vi.mock('@src/infrastructure/prun-ui/buffer-sizes', () => ({
  matchBufferSize: () => [600, 400],
}));

vi.mock('@src/utils/format', () => ({
  fixed02: (value: number) => value.toFixed(2),
}));

vi.mock('@src/utils/sleep', () => ({
  sleep: async () => {},
}));

import { createContractTools } from './contract-tools';
import { openSfcAndFill } from '@src/core/contract-shipment';
import { confirmAllConditionsInRoot } from '@src/core/contract-confirm';

function tool(name: string) {
  const found = createContractTools().find(x => x.name === name);
  if (!found) {
    throw new Error(`tool ${name} not found`);
  }
  return found;
}

function makeContract(overrides?: Partial<PrunApi.Contract>): PrunApi.Contract {
  return {
    id: 'c-1',
    localId: 'CONT-1',
    name: 'Buy RAT',
    date: { timestamp: 1_700_000_000_000 },
    dueDate: { timestamp: 1_700_100_000_000 },
    party: 'CUSTOMER',
    partner: { id: 'p-1', code: 'ABC', name: 'Alpha Corp' },
    status: 'CLOSED',
    preamble: null,
    extensionDeadline: null,
    canExtend: false,
    canRequestTermination: true,
    terminationSent: false,
    terminationReceived: false,
    agentContract: false,
    relatedContracts: [],
    contractType: 'BUY',
    conditions: [
      {
        id: 'cond-1',
        index: 0,
        type: 'PAYMENT',
        party: 'CUSTOMER',
        status: 'PENDING',
        dependencies: [],
        deadlineDuration: null,
        deadline: { timestamp: 1_000 },
        amount: { amount: 500, currency: 'ICA' },
      },
      {
        id: 'cond-2',
        index: 1,
        type: 'DELIVERY',
        party: 'PROVIDER',
        status: 'PENDING',
        dependencies: ['cond-1'],
        deadlineDuration: null,
        deadline: { timestamp: 2_000 },
        quantity: { material: { ticker: 'RAT' }, amount: 100 } as PrunApi.MaterialAmount,
      },
    ],
    ...overrides,
  };
}

describe('mcp-bridge/contract-tools', () => {
  beforeEach(() => {
    state.contractsFetched = true;
    state.contracts = [makeContract()];
    state.draftsFetched = true;
    state.drafts = [];
    state.singleDrafts = new Map();
    state.departTargets = [];
    state.openSfcResult = { ok: true };
    state.showBufferResult = {
      isConnected: true,
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === 'button' ? [{ textContent: '完成', disabled: false }] : [],
    } as unknown as HTMLDivElement;
    state.confirmResult = {
      clicksAttempted: 1,
      toastsDismissed: 0,
      stoppedReason: 'no_more_buttons',
    };
    state.onConfirm = undefined;
    vi.clearAllMocks();
  });

  it('throws DATA_NOT_READY when contracts store is not fetched', () => {
    state.contractsFetched = false;
    state.contracts = [];
    expect(() => tool('prun_contracts_list').handler({}, { allowWrite: false })).toThrowError(
      expect.objectContaining({ code: 'DATA_NOT_READY' }),
    );
  });

  it('filters contracts and computes multi-currency totals and rollups', async () => {
    state.contracts = [
      makeContract(),
      makeContract({
        id: 'c-2',
        localId: 'CONT-2',
        name: 'Ship DW',
        partner: { id: 'p-2', code: 'XYZ', name: 'Beta Logi' },
        conditions: [
          {
            id: 'cond-21',
            index: 0,
            type: 'PAYMENT',
            party: 'PROVIDER',
            status: 'PENDING',
            dependencies: [],
            deadlineDuration: null,
            deadline: null,
            amount: { amount: 200, currency: 'NCC' },
          },
          {
            id: 'cond-22',
            index: 1,
            type: 'DELIVERY_SHIPMENT',
            party: 'PROVIDER',
            status: 'PENDING',
            dependencies: [],
            deadlineDuration: null,
            deadline: null,
            weight: 10,
            volume: 20,
          },
        ],
      }),
    ];

    const res = (await tool('prun_contracts_list').handler(
      { includeSummary: true },
      { allowWrite: false },
    )) as {
      count: number;
      totals: { hasMixedCurrency: boolean };
      totalsByCurrency: Record<string, { receivable: number; payable: number }>;
      summary: { transport: { shipping: { totalContracts: number } } };
    };
    expect(res.count).toBe(2);
    expect(res.totals.hasMixedCurrency).toBe(true);
    expect(res.totalsByCurrency).toEqual({
      ICA: { receivable: 0, payable: 500 },
      NCC: { receivable: 200, payable: 0 },
    });
    expect(res.summary.transport.shipping.totalContracts).toBe(1);

    const byPartner = (await tool('prun_contracts_list').handler(
      { partner: 'xyz', category: 'haul' },
      { allowWrite: false },
    )) as { count: number; contracts: Array<{ localId: string }> };
    expect(byPartner.count).toBe(1);
    expect(byPartner.contracts[0].localId).toBe('CONT-2');
  });

  it('returns detailed contract conditions and pending actions with ledger', async () => {
    const detail = (await tool('prun_contracts_get').handler(
      { localId: 'cont-1' },
      { allowWrite: false },
    )) as {
      localId: string;
      conditions: Array<{
        id: string;
        depsFulfilled: boolean;
        actionable: boolean;
        overdue: boolean;
      }>;
    };
    expect(detail.localId).toBe('CONT-1');
    expect(detail.conditions[0]).toMatchObject({
      id: 'cond-1',
      depsFulfilled: true,
      actionable: true,
      overdue: true,
    });
    expect(detail.conditions[1]).toMatchObject({
      id: 'cond-2',
      depsFulfilled: false,
      actionable: false,
    });

    const pending = (await tool('prun_contracts_pending_actions').handler(
      { includeLedger: true },
      { allowWrite: false },
    )) as {
      actionableCount: number;
      overdueCount: number;
      ledgerOutstandingCount: number;
    };
    expect(pending.actionableCount).toBe(1);
    expect(pending.overdueCount).toBe(1);
    expect(pending.ledgerOutstandingCount).toBe(2);
  });

  it('falls back to single-draft cache when naturalId requested before full fetch', async () => {
    state.draftsFetched = false;
    state.drafts = [];
    const cachedDraft: PrunApi.ContractDraft = {
      id: 'd-1',
      naturalId: 'CD-TEST-1',
      name: 'Draft 1',
      status: 'VALID',
      preamble: null,
      creation: { timestamp: 1000 },
      conditions: [],
    };
    state.singleDrafts.set('CD-TEST-1', cachedDraft);

    expect(() =>
      tool('prun_contracts_list_drafts').handler({}, { allowWrite: false }),
    ).toThrowError(expect.objectContaining({ code: 'DATA_NOT_READY' }));

    const single = (await tool('prun_contracts_list_drafts').handler(
      { naturalId: 'cd-test-1' },
      { allowWrite: false },
    )) as { count: number; listIncomplete: boolean; drafts: Array<{ naturalId: string }> };
    expect(single.count).toBe(1);
    expect(single.listIncomplete).toBe(true);
    expect(single.drafts[0].naturalId).toBe('CD-TEST-1');
  });

  it('validates depart targets before calling openSfcAndFill', async () => {
    state.departTargets = [
      {
        key: 'cond-d1',
        registration: 'SHP-1',
        shipName: 'Runner',
        state: 'loading',
        label: '起飞',
        destinationId: 'BEN',
        destinationLabel: 'Benten Station',
        ready: false,
        hint: '取货未完成',
        pickupIds: [],
      },
    ];
    await expect(
      tool('prun_contracts_prepare_depart').handler({ localId: 'CONT-1' }, { allowWrite: true }),
    ).rejects.toMatchObject({ code: 'DEPART_NOT_READY' });

    state.departTargets = [
      { ...state.departTargets[0], state: 'ready', ready: true },
      {
        ...state.departTargets[0],
        key: 'cond-d2',
        registration: 'SHP-2',
        state: 'ready',
        ready: true,
      },
    ];
    await expect(
      tool('prun_contracts_prepare_depart').handler({ localId: 'CONT-1' }, { allowWrite: true }),
    ).rejects.toMatchObject({ code: 'AMBIGUOUS_TARGET' });

    const ok = (await tool('prun_contracts_prepare_depart').handler(
      { localId: 'CONT-1', registration: 'SHP-2' },
      { allowWrite: true },
    )) as { ok: boolean; submittedFlight: boolean; registration: string };
    expect(ok).toMatchObject({ ok: true, submittedFlight: false, registration: 'SHP-2' });
    expect(openSfcAndFill).toHaveBeenCalledTimes(1);
  });

  it('enforces preview/allowWrite/confirm/single-flight and returns before/after diff on fulfill', async () => {
    const preview = (await tool('prun_contracts_fulfill').handler(
      { localId: 'CONT-1' },
      { allowWrite: false },
    )) as { mode: string; canExecute: boolean; requiresConfirm: boolean; actionableCount: number };
    expect(preview).toMatchObject({
      mode: 'preview',
      canExecute: true,
      requiresConfirm: true,
      actionableCount: 1,
    });

    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: true },
        { allowWrite: false },
      ),
    ).rejects.toMatchObject({ code: 'WRITE_DISABLED' });

    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1' },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    vi.mocked(confirmAllConditionsInRoot).mockImplementationOnce(async () => {
      await firstBlocked;
      state.contracts[0] = makeContract({
        status: 'PARTIALLY_FULFILLED',
        conditions: [
          { ...state.contracts[0].conditions[0], status: 'FULFILLED' },
          state.contracts[0].conditions[1],
        ],
      });
      return { clicksAttempted: 1, toastsDismissed: 1, stoppedReason: 'no_more_buttons' };
    });

    const p1 = tool('prun_contracts_fulfill').handler(
      { mode: 'execute', localId: 'CONT-1', confirm: true },
      { allowWrite: true },
    );
    // Allow showBuffer await to enter fulfillInFlight critical section
    await Promise.resolve();
    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: true },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'FULFILL_BUSY' });

    releaseFirst();
    const res = (await p1) as {
      beforeStatus: string;
      afterStatus: string;
      clicksAttempted: number;
      toastsDismissed: number;
      changedConditions: Array<{ id: string; beforeStatus: string; afterStatus: string }>;
    };
    expect(res.beforeStatus).toBe('CLOSED');
    expect(res.afterStatus).toBe('PARTIALLY_FULFILLED');
    expect(res.clicksAttempted).toBe(1);
    expect(res.toastsDismissed).toBe(1);
    expect(res.changedConditions).toEqual([
      {
        id: 'cond-1',
        index: 0,
        type: 'PAYMENT',
        beforeStatus: 'PENDING',
        afterStatus: 'FULFILLED',
      },
    ]);
  });

  it('blocks OPEN contracts from execute mode', async () => {
    state.contracts = [makeContract({ status: 'OPEN' })];
    const preview = (await tool('prun_contracts_fulfill').handler(
      { localId: 'CONT-1' },
      { allowWrite: false },
    )) as { canExecute: boolean; warnings: string[] };
    expect(preview.canExecute).toBe(false);
    expect(preview.warnings.length).toBeGreaterThan(0);

    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: true },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'CONTRACT_OPEN' });
  });

  it('handles status:[], invalid filters, and contractId/localId mismatch', () => {
    const empty = tool('prun_contracts_list').handler({ status: [] }, { allowWrite: false }) as {
      count: number;
    };
    expect(empty.count).toBe(0);

    expect(() =>
      tool('prun_contracts_list').handler({ status: ['BOGUS'] }, { allowWrite: false }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_PARAMS' }));
    expect(() =>
      tool('prun_contracts_list').handler({ category: 'bogus' }, { allowWrite: false }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_PARAMS' }));
    expect(() =>
      tool('prun_contracts_list').handler({ party: 'BROKER' }, { allowWrite: false }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_PARAMS' }));

    state.contracts = [
      makeContract({ id: 'c-1', localId: 'CONT-1' }),
      makeContract({ id: 'c-2', localId: 'CONT-2' }),
    ];
    expect(() =>
      tool('prun_contracts_get').handler(
        { contractId: 'c-1', localId: 'CONT-2' },
        { allowWrite: false },
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_PARAMS' }));
    expect(() =>
      tool('prun_contracts_get').handler(
        { contractId: 'c-1', localId: 'CONT-MISSING' },
        { allowWrite: false },
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_PARAMS' }));
  });

  it('suppresses actionable/overdue on OPEN/terminal contracts and rejects missing dependency IDs', () => {
    state.contracts = [
      makeContract({ status: 'OPEN' }),
      makeContract({ id: 'c-done', localId: 'CONT-DONE', status: 'FULFILLED' }),
      makeContract({
        id: 'c-dangling',
        localId: 'CONT-DANGLING',
        conditions: [
          {
            id: 'cond-x',
            index: 0,
            type: 'PAYMENT',
            party: 'CUSTOMER',
            status: 'PENDING',
            dependencies: ['missing-dep'],
            deadlineDuration: null,
            deadline: { timestamp: 1_000 },
            amount: { amount: 100, currency: 'ICA' },
          },
        ],
      }),
    ];

    const openDetail = tool('prun_contracts_get').handler(
      { localId: 'CONT-1' },
      { allowWrite: false },
    ) as { conditions: Array<{ actionable: boolean; overdue: boolean }> };
    expect(openDetail.conditions[0]).toMatchObject({ actionable: false, overdue: false });

    const doneDetail = tool('prun_contracts_get').handler(
      { localId: 'CONT-DONE' },
      { allowWrite: false },
    ) as { conditions: Array<{ actionable: boolean; overdue: boolean }> };
    expect(doneDetail.conditions[0]).toMatchObject({ actionable: false, overdue: false });

    const pending = tool('prun_contracts_pending_actions').handler({}, { allowWrite: false }) as {
      actionableCount: number;
    };
    expect(pending.actionableCount).toBe(0);
  });

  it('validates confirm type, inactive/empty guards, BUFFER_UNAVAILABLE, lock release, and warnings', async () => {
    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: 'true' },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: false },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });

    state.contracts = [makeContract({ status: 'FULFILLED' })];
    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: true },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'CONTRACT_NOT_ACTIVE' });

    state.contracts = [
      makeContract({
        conditions: [{ ...makeContract().conditions[0], status: 'FULFILLED' }],
      }),
    ];
    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: true },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'NO_ACTIONABLE_CONDITIONS' });

    state.contracts = [makeContract()];
    state.showBufferResult = undefined;
    await expect(
      tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: true },
        { allowWrite: true },
      ),
    ).rejects.toMatchObject({ code: 'BUFFER_UNAVAILABLE' });

    // Lock must be released after throw; next call runs and surfaces async render + warnings.
    let polls = 0;
    state.showBufferResult = {
      isConnected: true,
      querySelector: () => null,
      querySelectorAll: (selector: string) => {
        if (selector !== 'button') {
          return [];
        }
        polls += 1;
        return polls >= 2 ? [{ textContent: '完成', disabled: false }] : [];
      },
    } as unknown as HTMLDivElement;

    state.confirmResult = {
      clicksAttempted: 0,
      toastsDismissed: 0,
      stoppedReason: 'no_more_buttons',
    };
    const zeroClick = (await tool('prun_contracts_fulfill').handler(
      { mode: 'execute', localId: 'CONT-1', confirm: true },
      { allowWrite: true },
    )) as { warnings: string[] };
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(zeroClick.warnings.some(w => w.includes('中文「完成」'))).toBe(true);

    state.confirmResult = {
      clicksAttempted: 50,
      toastsDismissed: 0,
      stoppedReason: 'max_iterations',
    };
    const capped = (await tool('prun_contracts_fulfill').handler(
      { mode: 'execute', localId: 'CONT-1', confirm: true },
      { allowWrite: true },
    )) as { warnings: string[] };
    expect(capped.warnings.some(w => w.includes('contractsStore'))).toBe(true);
    expect(capped.warnings.some(w => w.includes('50'))).toBe(true);

    state.confirmResult = {
      clicksAttempted: 1,
      toastsDismissed: 0,
      stoppedReason: 'disconnected',
    };
    const disc = (await tool('prun_contracts_fulfill').handler(
      { mode: 'execute', localId: 'CONT-1', confirm: true },
      { allowWrite: true },
    )) as { warnings: string[] };
    expect(disc.warnings.some(w => w.includes('关闭'))).toBe(true);
  });

  it('skips VIOLATED and FULFILLED self conditions when computing nextSelfDeadline', () => {
    state.contracts = [
      makeContract({
        conditions: [
          {
            id: 'cond-violated',
            index: 0,
            type: 'PAYMENT',
            party: 'CUSTOMER',
            status: 'VIOLATED',
            dependencies: [],
            deadlineDuration: null,
            deadline: { timestamp: 500 },
            amount: { amount: 100, currency: 'ICA' },
          },
          {
            id: 'cond-fulfilled',
            index: 1,
            type: 'PAYMENT',
            party: 'CUSTOMER',
            status: 'FULFILLED',
            dependencies: [],
            deadlineDuration: null,
            deadline: { timestamp: 600 },
            amount: { amount: 100, currency: 'ICA' },
          },
          {
            id: 'cond-pending',
            index: 2,
            type: 'PAYMENT',
            party: 'CUSTOMER',
            status: 'PENDING',
            dependencies: [],
            deadlineDuration: null,
            deadline: { timestamp: 2_000 },
            amount: { amount: 100, currency: 'ICA' },
          },
        ],
      }),
      makeContract({
        id: 'c-term-only',
        localId: 'CONT-TERM',
        conditions: [
          {
            id: 'cond-v-only',
            index: 0,
            type: 'PAYMENT',
            party: 'CUSTOMER',
            status: 'VIOLATED',
            dependencies: [],
            deadlineDuration: null,
            deadline: { timestamp: 500 },
            amount: { amount: 100, currency: 'ICA' },
          },
        ],
      }),
    ];

    const list = tool('prun_contracts_list').handler({}, { allowWrite: false }) as {
      contracts: Array<{ localId: string; nextSelfDeadline: number | null }>;
    };
    const byLocal = new Map(list.contracts.map(c => [c.localId, c.nextSelfDeadline]));
    expect(byLocal.get('CONT-1')).toBe(2_000);
    expect(byLocal.get('CONT-TERM')).toBeNull();
  });

  it('excludes VIOLATED and FULFILLED PAYMENT conditions from totalsByCurrency', () => {
    state.contracts = [
      makeContract({
        conditions: [
          {
            id: 'pay-violated',
            index: 0,
            type: 'PAYMENT',
            party: 'CUSTOMER',
            status: 'VIOLATED',
            dependencies: [],
            deadlineDuration: null,
            deadline: null,
            amount: { amount: 900, currency: 'ICA' },
          },
          {
            id: 'pay-fulfilled',
            index: 1,
            type: 'PAYMENT',
            party: 'PROVIDER',
            status: 'FULFILLED',
            dependencies: [],
            deadlineDuration: null,
            deadline: null,
            amount: { amount: 800, currency: 'ICA' },
          },
          {
            id: 'pay-pending',
            index: 2,
            type: 'PAYMENT',
            party: 'CUSTOMER',
            status: 'PENDING',
            dependencies: [],
            deadlineDuration: null,
            deadline: null,
            amount: { amount: 300, currency: 'ICA' },
          },
          {
            id: 'pay-recv',
            index: 3,
            type: 'PAYMENT',
            party: 'PROVIDER',
            status: 'PENDING',
            dependencies: [],
            deadlineDuration: null,
            deadline: null,
            amount: { amount: 150, currency: 'NCC' },
          },
        ],
      }),
    ];

    const res = tool('prun_contracts_list').handler({}, { allowWrite: false }) as {
      totalsByCurrency: Record<string, { receivable: number; payable: number }>;
    };
    expect(res.totalsByCurrency).toEqual({
      ICA: { receivable: 0, payable: 300 },
      NCC: { receivable: 150, payable: 0 },
    });
  });

  it('requires C.Tile.tile and scopes fulfill clicks to C.TileFrame.anchor when mounted', async () => {
    const prevC = (globalThis as { C?: unknown }).C;
    (globalThis as { C?: unknown }).C = {
      PanelSelector: { input: 'PanelSelector__input' },
      Tile: { tile: 'Tile__tile', warning: 'Tile__warning' },
      TileFrame: { anchor: 'TileFrame__anchor' },
    };
    try {
      // Missing C.Tile.tile rejects with BUFFER_UNAVAILABLE
      state.showBufferResult = {
        isConnected: true,
        querySelector: () => null,
        querySelectorAll: () => [],
      } as unknown as HTMLDivElement;
      await expect(
        tool('prun_contracts_fulfill').handler(
          { mode: 'execute', localId: 'CONT-1', confirm: true },
          { allowWrite: true },
        ),
      ).rejects.toMatchObject({ code: 'BUFFER_UNAVAILABLE' });

      // Mounted tile + anchor scopes clicks strictly to anchorEl (matching cont-confirm-all.ts)
      const anchorEl = {
        isConnected: true,
        querySelectorAll: (selector: string) =>
          selector === 'button' ? [{ textContent: '完成', disabled: false }] : [],
      } as unknown as HTMLElement;
      const tileEl = {
        isConnected: true,
        querySelector: (selector: string) => (selector === '.TileFrame__anchor' ? anchorEl : null),
        querySelectorAll: () => [],
      } as unknown as HTMLElement;
      state.showBufferResult = {
        isConnected: true,
        querySelector: (selector: string) => (selector === '.Tile__tile' ? tileEl : null),
        querySelectorAll: () => [],
      } as unknown as HTMLDivElement;

      state.confirmResult = {
        clicksAttempted: 1,
        toastsDismissed: 0,
        stoppedReason: 'no_more_buttons',
      };
      await tool('prun_contracts_fulfill').handler(
        { mode: 'execute', localId: 'CONT-1', confirm: true },
        { allowWrite: true },
      );
      expect(confirmAllConditionsInRoot).toHaveBeenLastCalledWith(anchorEl);
    } finally {
      if (prevC === undefined) {
        delete (globalThis as { C?: unknown }).C;
      } else {
        (globalThis as { C?: unknown }).C = prevC;
      }
    }
  });
});
