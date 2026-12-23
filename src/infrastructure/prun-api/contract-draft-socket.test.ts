import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchActionAck, dispatchForce } from '@src/infrastructure/prun-api/data/api-messages';

const {
  sendServerMessageMock,
  companyContextIdMock,
  materialsByTicker,
  hrtAddress,
  promitorAddress,
  promitorGatewayAddress,
  baseSiteAddress,
} = vi.hoisted(() => {
  const hrt: PrunApi.Address = {
    lines: [
      {
        entity: { id: 'f2f57766ebaca9d69efae41ccf4d8853', naturalId: 'VH-331', name: 'Hortus' },
        type: 'SYSTEM',
      },
      {
        entity: {
          id: '0deca369a92788b8079e7ac245be66f7',
          naturalId: 'HRT',
          name: 'Hortus Station',
        },
        type: 'STATION',
      },
    ],
  };
  const promitor: PrunApi.Address = {
    lines: [
      {
        entity: { id: 'f2f57766ebaca9d69efae41ccf4d8853', naturalId: 'VH-331', name: 'Hortus' },
        type: 'SYSTEM',
      },
      {
        entity: { id: '99eb57fefd18101662bf834cbeea34ed', naturalId: 'VH-331a', name: 'Promitor' },
        type: 'PLANET',
      },
    ],
  };
  const gateway: PrunApi.Address = {
    lines: [
      ...promitor.lines,
      {
        entity: {
          id: '591907a51808d785f82d5dc9bca206f1',
          naturalId: 'GTW-BDG-566',
          name: 'Promitor -> Doujiang',
        },
        type: 'SATELLITE',
      },
    ],
  };
  const baseSite: PrunApi.Address = {
    lines: [
      {
        entity: { id: '49b6615d39ccba05752b3be77b2ebf36', naturalId: 'OT-580', name: 'Moria' },
        type: 'SYSTEM',
      },
      {
        entity: { id: '11111111111111111111111111111111', naturalId: 'OT-580b', name: 'Montem' },
        type: 'PLANET',
      },
    ],
  };
  return {
    sendServerMessageMock: vi.fn(),
    companyContextIdMock: { value: 'ctx-company-1' as string | undefined },
    materialsByTicker: {
      RAT: { id: '83dd61885cf6879ff49fe1419f068f10', ticker: 'RAT', name: 'rations' },
      AST: {
        id: '5a3934eb6d4ffc642fab7a358c3fb1b8',
        ticker: 'AST',
        name: 'aluminiumTitaniumAlloy',
      },
    } as Record<string, { id: string; ticker: string; name: string }>,
    hrtAddress: hrt,
    promitorAddress: promitor,
    promitorGatewayAddress: gateway,
    baseSiteAddress: baseSite,
  };
});

vi.mock('@src/infrastructure/prun-api/socket-io-middleware', () => ({
  sendServerMessage: (...args: unknown[]) => sendServerMessageMock(...args),
}));

vi.mock('@src/infrastructure/prun-api/data/user-data', () => ({
  companyContextId: companyContextIdMock,
}));

vi.mock('@src/infrastructure/prun-api/data/materials', () => ({
  materialsStore: {
    getByTicker: (v?: string | null) => (v ? materialsByTicker[v.trim().toUpperCase()] : undefined),
    getByName: (v?: string | null) =>
      v
        ? Object.values(materialsByTicker).find(
            m => m.name.toUpperCase() === v.trim().toUpperCase(),
          )
        : undefined,
    getById: (v?: string | null) =>
      v ? Object.values(materialsByTicker).find(m => m.id === v.trim()) : undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/stations', () => ({
  stationsStore: {
    getByNaturalId: (v?: string | null) =>
      v?.trim().toUpperCase() === 'HRT'
        ? { naturalId: 'HRT', name: 'Hortus Station', address: hrtAddress }
        : undefined,
    getByName: (v?: string | null) =>
      v?.trim().toUpperCase() === 'HORTUS STATION'
        ? { naturalId: 'HRT', name: 'Hortus Station', address: hrtAddress }
        : undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/exchanges', () => ({
  exchangesStore: {
    getByCode: (v?: string | null) =>
      v?.trim().toUpperCase() === 'IC1' ? { code: 'IC1', address: hrtAddress } : undefined,
    getByName: () => undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/sites', () => ({
  sitesStore: {
    getByPlanetNaturalIdOrName: (v?: string | null) =>
      v && ['OT-580B', 'MONTEM'].includes(v.trim().toUpperCase())
        ? { address: baseSiteAddress }
        : undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/warehouses', () => ({
  warehousesStore: {
    getByEntityNaturalIdOrName: () => undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/planets', () => ({
  planetsStore: {
    find: (v?: string | null) =>
      v && ['VH-331A', 'PROMITOR'].includes(v.trim().toUpperCase())
        ? { naturalId: 'VH-331a', name: 'Promitor' }
        : undefined,
  },
}));

import {
  applyDraftConfigBySocket,
  clearContractAddressCache,
  ContractDraftError,
  createAndFillDraftBySocket,
  parseAndValidateDraftConfig,
  resolveContractAddress,
  socketCreateDraft,
  validateDraftConfig,
} from './contract-draft-socket';

const HRT_ENCODED = 'f2f57766ebaca9d69efae41ccf4d8853|STA,0deca369a92788b8079e7ac245be66f7';
const PROMITOR_ENCODED = 'f2f57766ebaca9d69efae41ccf4d8853|PLA,99eb57fefd18101662bf834cbeea34ed';
const MONTEM_ENCODED = '49b6615d39ccba05752b3be77b2ebf36|PLA,11111111111111111111111111111111';

function makeDraft(overrides: Partial<PrunApi.ContractDraft> = {}): PrunApi.ContractDraft {
  return {
    id: 'draft-id-1',
    name: 'CD-LUGP-0105',
    naturalId: 'CD-LUGP-0105',
    status: 'VALID',
    preamble: null,
    creation: { timestamp: 1797948232052 },
    conditions: [],
    ...overrides,
  };
}

function mockDraftServer() {
  let current = makeDraft();
  sendServerMessageMock.mockImplementation(
    (msg: { messageType: string; payload: Record<string, unknown> }) => {
      const actionId = msg.payload.actionId as string;
      if (msg.messageType === 'NOMENCLATURE_QUERY_ADDRESSES') {
        const query = String(msg.payload.query ?? '').toUpperCase();
        const addresses =
          query === 'VH-331A' || query === 'PROMITOR'
            ? [promitorGatewayAddress, promitorAddress]
            : [];
        const data = { queryId: msg.payload.queryId as string, addresses };
        queueMicrotask(() => {
          dispatchActionAck({
            actionId,
            status: 0,
            message: { messageType: 'NOMENCLATURE_ADDRESSES_QUERY_DATA', payload: data },
          });
          dispatchForce({ type: 'NOMENCLATURE_ADDRESSES_QUERY_DATA', data, actionId });
        });
        return true;
      }

      if (msg.messageType === 'CONTRACT_DRAFTS_CREATE_DRAFT') {
        current = makeDraft();
      } else if (msg.messageType === 'CONTRACT_DRAFT_SET_INFO') {
        current = {
          ...current,
          name: msg.payload.name as string,
          preamble: msg.payload.preamble as string,
        };
      } else if (msg.messageType === 'CONTRACT_DRAFT_SET_DRAFT_TEMPLATE') {
        current = { ...current, status: 'IN_PROGRESS' };
      } else if (msg.messageType === 'CONTRACT_DRAFT_SAVE_CONDITIONS') {
        current = { ...current, status: 'VALID' };
      }

      const snapshot = { ...current };
      queueMicrotask(() => {
        dispatchActionAck({
          actionId,
          status: 0,
          message: { messageType: 'CONTRACT_DRAFTS_DRAFT', payload: snapshot },
        });
        dispatchForce({ type: 'CONTRACT_DRAFTS_DRAFT', data: snapshot, actionId });
      });
      return true;
    },
  );
}

describe('contract-draft-socket', () => {
  beforeEach(() => {
    sendServerMessageMock.mockReset();
    companyContextIdMock.value = 'ctx-company-1';
    clearContractAddressCache();
  });

  describe('validateDraftConfig', () => {
    it('normalizes BUY/SELL config and supports top-level fallback price', () => {
      const cfg = validateDraftConfig({
        template: 'buy',
        currency: 'ica',
        location: 'hrt',
        price: 10,
        items: [
          { commodity: 'RAT', amount: 22, price: 14 },
          { commodity: 'AST', amount: 5 },
        ],
      });
      expect(cfg.template).toBe('BUY');
      expect(cfg.currency).toBe('ICA');
      expect(cfg.items).toEqual([
        { commodity: 'RAT', amount: 22, price: 14 },
        { commodity: 'AST', amount: 5, price: 10 },
      ]);
    });

    it('rejects SHIP contracts with identical origin and destination aliases', () => {
      expect(() =>
        validateDraftConfig({
          template: 'SHIP',
          currency: 'ICA',
          origin: 'HRT',
          destination: 'Hortus Station',
          price: 100,
          items: [{ commodity: 'RAT', amount: 10 }],
        }),
      ).toThrow('must be different');
    });

    it('normalizes Chinese loan roles and enforces principal minimum 100', () => {
      const cfg = validateDraftConfig({
        template: 'LOAN_STABLE',
        currency: 'ICA',
        role: '借入方',
        amount: 1000000,
        interestRate: 0.02,
        interval: 7,
        repaymentRate: 0.12,
      });
      expect(cfg.role).toBe('BORROWER');
      expect(() =>
        validateDraftConfig({
          template: 'LOAN_STABLE',
          currency: 'ICA',
          role: 'LENDER',
          amount: 99,
          interestRate: 0.02,
          interval: 7,
          repaymentRate: 0.12,
        }),
      ).toThrow('at least 100');
    });
  });

  describe('resolveContractAddress', () => {
    it('resolves stations, exchanges, and player bases locally without socket calls', async () => {
      expect(await resolveContractAddress('HRT')).toBe(HRT_ENCODED);
      expect(await resolveContractAddress('Hortus Station')).toBe(HRT_ENCODED);
      expect(await resolveContractAddress('IC1')).toBe(HRT_ENCODED);
      expect(await resolveContractAddress('OT-580b')).toBe(MONTEM_ENCODED);
      expect(await resolveContractAddress(PROMITOR_ENCODED)).toBe(PROMITOR_ENCODED);
      expect(sendServerMessageMock).not.toHaveBeenCalled();
    });

    it('queries nomenclature-registry, skips SATELLITE gateways, and caches the planet result', async () => {
      mockDraftServer();
      const first = await resolveContractAddress('VH-331A');
      expect(first).toBe(PROMITOR_ENCODED);
      expect(sendServerMessageMock).toHaveBeenCalledTimes(1);
      expect(sendServerMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'nomenclature-registry',
          messageType: 'NOMENCLATURE_QUERY_ADDRESSES',
          contextId: 'ctx-company-1',
          payload: expect.objectContaining({
            query: 'VH-331a',
            types: ['PLANET', 'SATELLITE', 'STATION'],
          }),
        }),
      );

      // Cached under both naturalId and planet name.
      expect(await resolveContractAddress('VH-331a')).toBe(PROMITOR_ENCODED);
      expect(await resolveContractAddress('Promitor')).toBe(PROMITOR_ENCODED);
      expect(sendServerMessageMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('createAndFillDraftBySocket', () => {
    it('sends CREATE -> SET_INFO -> SET_DRAFT_TEMPLATE -> SAVE_CONDITIONS for BUY matching real capture', async () => {
      mockDraftServer();
      const config = parseAndValidateDraftConfig(
        JSON.stringify({
          template: 'BUY',
          currency: 'ICA',
          name: 'hrt',
          location: 'HRT',
          deadline: 3,
          items: [
            { commodity: 'RAT', amount: 22, price: 14 },
            { commodity: 'AST', amount: 123, price: 56 },
          ],
        }),
      );

      const saved = await createAndFillDraftBySocket(config);
      expect(saved.status).toBe('VALID');
      expect(saved.naturalId).toBe('CD-LUGP-0105');

      const types = sendServerMessageMock.mock.calls.map(c => c[0].messageType);
      expect(types).toEqual([
        'CONTRACT_DRAFTS_CREATE_DRAFT',
        'CONTRACT_DRAFT_SET_INFO',
        'CONTRACT_DRAFT_SET_DRAFT_TEMPLATE',
        'CONTRACT_DRAFT_SAVE_CONDITIONS',
      ]);
      // None of the 4 draft messages carry a `to` field.
      for (const [msg] of sendServerMessageMock.mock.calls) {
        expect(msg).not.toHaveProperty('to');
      }
      expect(sendServerMessageMock.mock.calls[1][0].payload).toMatchObject({
        id: 'draft-id-1',
        name: 'hrt',
        preamble: '',
        repeating: false,
      });
      expect(sendServerMessageMock.mock.calls[2][0].payload).toMatchObject({
        draftId: 'draft-id-1',
        template: 'BUY',
        parameters: {
          template: 'BUY',
          trades: [
            {
              amount: '22',
              material: '83dd61885cf6879ff49fe1419f068f10',
              pricePerUnit: { amount: 14, currency: 'ICA' },
            },
            {
              amount: '123',
              material: '5a3934eb6d4ffc642fab7a358c3fb1b8',
              pricePerUnit: { amount: 56, currency: 'ICA' },
            },
          ],
          location: HRT_ENCODED,
          deadline: 3,
        },
      });
    });

    it('sends SHIP template with string price amount, shipments, origin/destination, and autoProvisionStoreId: null', async () => {
      mockDraftServer();
      const config = validateDraftConfig({
        template: 'SHIP',
        currency: 'ICA',
        origin: 'HRT',
        destination: 'VH-331A',
        price: 123,
        items: [
          { commodity: 'RAT', amount: 22 },
          { commodity: 'AST', amount: 123 },
        ],
      });

      await createAndFillDraftBySocket(config);

      // No name provided -> SET_INFO skipped.
      const types = sendServerMessageMock.mock.calls.map(c => c[0].messageType);
      expect(types).toEqual([
        'NOMENCLATURE_QUERY_ADDRESSES',
        'CONTRACT_DRAFTS_CREATE_DRAFT',
        'CONTRACT_DRAFT_SET_DRAFT_TEMPLATE',
        'CONTRACT_DRAFT_SAVE_CONDITIONS',
      ]);
      expect(sendServerMessageMock.mock.calls[2][0].payload).toMatchObject({
        draftId: 'draft-id-1',
        template: 'SHIP',
        parameters: {
          template: 'SHIP',
          shipments: [
            { material: '83dd61885cf6879ff49fe1419f068f10', amount: '22' },
            { material: '5a3934eb6d4ffc642fab7a358c3fb1b8', amount: '123' },
          ],
          price: { amount: '123', currency: 'ICA' },
          origin: HRT_ENCODED,
          destination: PROMITOR_ENCODED,
          autoProvisionStoreId: null,
          deadline: 3,
        },
      });
    });

    it('maps LOAN_STABLE, LOAN_ANNUITY, and LOAN_INTEREST fields and LENDER/BORROWER party accurately', async () => {
      mockDraftServer();

      await createAndFillDraftBySocket(
        validateDraftConfig({
          template: 'LOAN_STABLE',
          currency: 'ICA',
          role: 'BORROWER',
          amount: 1000000,
          interestRate: 0.02,
          repaymentRate: 0.12,
          interval: 7,
        }),
      );
      expect(sendServerMessageMock.mock.calls[1][0].payload.parameters).toEqual({
        template: 'LOAN_STABLE',
        party: 'OTHER',
        loan: { amount: '1000000', currency: 'ICA' },
        interestRate: 0.02,
        repaymentRate: 0.12,
        interval: 7,
      });

      sendServerMessageMock.mockClear();
      await createAndFillDraftBySocket(
        validateDraftConfig({
          template: 'LOAN_ANNUITY',
          currency: 'ICA',
          role: 'LENDER',
          amount: 1000000,
          interestRate: 0.02,
          initialRepaymentRate: 0.12,
          interval: 7,
        }),
      );
      expect(sendServerMessageMock.mock.calls[1][0].payload.parameters).toEqual({
        template: 'LOAN_ANNUITY',
        party: 'SELF',
        loan: { amount: '1000000', currency: 'ICA' },
        interestRate: 0.02,
        repayment: 0.12,
        interval: 7,
      });

      sendServerMessageMock.mockClear();
      await createAndFillDraftBySocket(
        validateDraftConfig({
          template: 'LOAN_INTEREST',
          currency: 'ICA',
          role: 'BORROWER',
          amount: 1000000,
          interestRate: 0.02,
          duration: 10,
          interval: 7,
        }),
      );
      expect(sendServerMessageMock.mock.calls[1][0].payload.parameters).toEqual({
        template: 'LOAN_INTEREST',
        party: 'OTHER',
        loan: { amount: '1000000', currency: 'ICA' },
        interestRate: 0.02,
        duration: 10,
        interval: 7,
      });
    });

    it('defaults omitted deadline to captured 3 days for BUY and SELL templates', async () => {
      mockDraftServer();

      await createAndFillDraftBySocket(
        validateDraftConfig({
          template: 'BUY',
          currency: 'ICA',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 10, price: 12 }],
        }),
      );
      expect(sendServerMessageMock.mock.calls[1][0].payload.parameters).toMatchObject({
        template: 'BUY',
        deadline: 3,
      });

      sendServerMessageMock.mockClear();
      await createAndFillDraftBySocket(
        validateDraftConfig({
          template: 'SELL',
          currency: 'ICA',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 10, price: 12 }],
        }),
      );
      expect(sendServerMessageMock.mock.calls[1][0].payload.parameters).toMatchObject({
        template: 'SELL',
        deadline: 3,
      });
    });

    it('fails before creating a draft when material or location cannot be resolved or SHIP endpoints collide', async () => {
      mockDraftServer();
      await expect(
        createAndFillDraftBySocket(
          validateDraftConfig({
            template: 'BUY',
            currency: 'ICA',
            location: 'HRT',
            items: [{ commodity: 'NOPE', amount: 1, price: 10 }],
          }),
        ),
      ).rejects.toThrow('未找到物料');
      expect(sendServerMessageMock).not.toHaveBeenCalled();

      await expect(
        createAndFillDraftBySocket(
          validateDraftConfig({
            template: 'SHIP',
            currency: 'ICA',
            origin: 'IC1',
            destination: 'HRT',
            price: 100,
            items: [{ commodity: 'RAT', amount: 1 }],
          }),
        ),
      ).rejects.toThrow('解析为同一地点');
      expect(sendServerMessageMock).not.toHaveBeenCalled();

      await expect(
        createAndFillDraftBySocket(
          validateDraftConfig({
            template: 'SHIP',
            currency: 'ICA',
            origin: 'HRT',
            destination: HRT_ENCODED.toUpperCase(),
            price: 100,
            items: [{ commodity: 'RAT', amount: 1 }],
          }),
        ),
      ).rejects.toThrow('解析为同一地点');
      expect(sendServerMessageMock).not.toHaveBeenCalled();
    });

    it('reports stage, outcome, and draftId/naturalId when post-create steps fail', async () => {
      let draftSnapshot = makeDraft({ id: 'draft-fail-1', naturalId: 'CD-FAIL-0001' });
      sendServerMessageMock.mockImplementation(
        (msg: { messageType: string; payload: Record<string, unknown> }) => {
          const actionId = msg.payload.actionId as string;
          if (msg.messageType === 'CONTRACT_DRAFTS_CREATE_DRAFT') {
            queueMicrotask(() => {
              dispatchActionAck({
                actionId,
                status: 0,
                message: { messageType: 'CONTRACT_DRAFTS_DRAFT', payload: draftSnapshot },
              });
              dispatchForce({ type: 'CONTRACT_DRAFTS_DRAFT', data: draftSnapshot, actionId });
            });
            return true;
          }
          if (msg.messageType === 'CONTRACT_DRAFT_SET_DRAFT_TEMPLATE') {
            draftSnapshot = { ...draftSnapshot, status: 'IN_PROGRESS' };
            queueMicrotask(() => {
              dispatchActionAck({
                actionId,
                status: 0,
                message: { messageType: 'CONTRACT_DRAFTS_DRAFT', payload: draftSnapshot },
              });
              dispatchForce({ type: 'CONTRACT_DRAFTS_DRAFT', data: draftSnapshot, actionId });
            });
            return true;
          }
          if (msg.messageType === 'CONTRACT_DRAFT_SAVE_CONDITIONS') {
            queueMicrotask(() => {
              dispatchActionAck({
                actionId,
                status: 2,
                message: { messageType: 'ERROR', payload: { message: 'Invalid conditions' } },
              });
            });
            return true;
          }
          return false;
        },
      );

      let caught: unknown;
      try {
        await createAndFillDraftBySocket(
          validateDraftConfig({
            template: 'BUY',
            currency: 'ICA',
            location: 'HRT',
            items: [{ commodity: 'RAT', amount: 1, price: 10 }],
          }),
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ContractDraftError);
      const draftErr = caught as ContractDraftError;
      expect(draftErr.stage).toBe('save_conditions');
      expect(draftErr.outcome).toBe('rejected');
      expect(draftErr.draftId).toBe('draft-fail-1');
      expect(draftErr.naturalId).toBe('CD-FAIL-0001');
      expect(draftErr.message).toContain('CD-FAIL-0001');
      expect(draftErr.message).toContain('保存条件');
    });

    it('serializes same-draft template apply and save calls within the same tab', async () => {
      const events: string[] = [];
      let releaseFirstTemplate: (() => void) | undefined;
      let markFirstTemplateSent!: () => void;
      const firstTemplateSent = new Promise<void>(resolve => {
        markFirstTemplateSent = resolve;
      });
      let templateCalls = 0;

      sendServerMessageMock.mockImplementation(
        (msg: { messageType: string; payload: Record<string, unknown> }) => {
          const actionId = msg.payload.actionId as string;
          const finish = (draft: PrunApi.ContractDraft) => {
            dispatchActionAck({
              actionId,
              status: 0,
              message: { messageType: 'CONTRACT_DRAFTS_DRAFT', payload: draft },
            });
            dispatchForce({ type: 'CONTRACT_DRAFTS_DRAFT', data: draft, actionId });
          };
          if (msg.messageType === 'CONTRACT_DRAFT_SET_DRAFT_TEMPLATE') {
            const callNo = ++templateCalls;
            events.push(`set_template_${callNo}`);
            if (callNo === 1) {
              releaseFirstTemplate = () =>
                finish(
                  makeDraft({ id: 'shared-1', naturalId: 'CD-SHAR-0001', status: 'IN_PROGRESS' }),
                );
              markFirstTemplateSent();
              return true;
            }
            queueMicrotask(() =>
              finish(
                makeDraft({ id: 'shared-1', naturalId: 'CD-SHAR-0001', status: 'IN_PROGRESS' }),
              ),
            );
            return true;
          }
          if (msg.messageType === 'CONTRACT_DRAFT_SAVE_CONDITIONS') {
            const callNo = templateCalls;
            events.push(`save_${callNo}`);
            queueMicrotask(() =>
              finish(makeDraft({ id: 'shared-1', naturalId: 'CD-SHAR-0001', status: 'VALID' })),
            );
            return true;
          }
          return false;
        },
      );

      const draft = makeDraft({ id: 'shared-1', naturalId: 'CD-SHAR-0001' });
      const cfg = validateDraftConfig({
        template: 'BUY',
        currency: 'ICA',
        location: 'HRT',
        items: [{ commodity: 'RAT', amount: 1, price: 10 }],
      });

      const first = applyDraftConfigBySocket(draft, cfg);
      const second = applyDraftConfigBySocket(draft, cfg);
      await firstTemplateSent;
      await Promise.resolve();
      expect(events).toEqual(['set_template_1']);
      releaseFirstTemplate?.();
      await Promise.all([first, second]);
      expect(events).toEqual(['set_template_1', 'save_1', 'set_template_2', 'save_2']);
    });

    it('re-reads latest draft snapshot after acquiring lock so a queued rename is not repeated', async () => {
      mockDraftServer();
      let latest = makeDraft({ id: 'lock-draft-1', naturalId: 'CD-LOCK-0001', name: 'Old' });
      let setInfoCalls = 0;
      const origImpl = sendServerMessageMock.getMockImplementation()!;
      sendServerMessageMock.mockImplementation(
        (msg: { messageType: string; payload: Record<string, unknown> }) => {
          if (msg.messageType === 'CONTRACT_DRAFT_SET_INFO') {
            setInfoCalls++;
            latest = {
              ...latest,
              name: msg.payload.name as string,
              preamble: msg.payload.preamble as string,
            };
          }
          return origImpl(msg);
        },
      );

      const cfg = validateDraftConfig({
        template: 'BUY',
        currency: 'ICA',
        name: 'Target Name',
        location: 'HRT',
        items: [{ commodity: 'RAT', amount: 1, price: 10 }],
      });

      const staleSnapshot = { ...latest };
      await Promise.all([
        applyDraftConfigBySocket(staleSnapshot, cfg, { getLatestDraft: () => latest }),
        applyDraftConfigBySocket(staleSnapshot, cfg, { getLatestDraft: () => latest }),
      ]);

      expect(setInfoCalls).toBe(1);
    });
  });

  describe('applyDraftConfigBySocket', () => {
    it('preserves existing draft preamble and sends repeating: false when renaming', async () => {
      mockDraftServer();
      const existing = makeDraft({
        id: 'existing-draft-9',
        name: 'CD-OLD-0009',
        preamble: 'Keep this note',
      });
      await applyDraftConfigBySocket(
        existing,
        validateDraftConfig({
          template: 'SELL',
          currency: 'ICA',
          name: 'Updated Name',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 5, price: 20 }],
        }),
      );

      expect(sendServerMessageMock.mock.calls[0][0]).toMatchObject({
        messageType: 'CONTRACT_DRAFT_SET_INFO',
        payload: expect.objectContaining({
          id: 'existing-draft-9',
          name: 'Updated Name',
          preamble: 'Keep this note',
          repeating: false,
        }),
      });
      expect(sendServerMessageMock.mock.calls[2][0]).toMatchObject({
        messageType: 'CONTRACT_DRAFT_SAVE_CONDITIONS',
        payload: expect.objectContaining({ draftId: 'existing-draft-9' }),
      });
    });

    it('prefers live unsaved preamble override over stored draft preamble when renaming', async () => {
      mockDraftServer();
      const existing = makeDraft({
        id: 'existing-draft-10',
        name: 'CD-OLD-0010',
        preamble: 'Old saved note',
      });
      await applyDraftConfigBySocket(
        existing,
        validateDraftConfig({
          template: 'BUY',
          currency: 'ICA',
          name: 'New Name',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 1, price: 10 }],
        }),
        { preamble: 'Unsaved header note' },
      );

      expect(sendServerMessageMock.mock.calls[0][0]).toMatchObject({
        messageType: 'CONTRACT_DRAFT_SET_INFO',
        payload: expect.objectContaining({
          id: 'existing-draft-10',
          name: 'New Name',
          preamble: 'Unsaved header note',
          repeating: false,
        }),
      });
    });

    it('skips CONTRACT_DRAFT_SET_INFO when config name matches existing draft name', async () => {
      mockDraftServer();
      const existing = makeDraft({
        id: 'existing-draft-11',
        name: 'Same Name',
        preamble: 'Existing note',
      });
      await applyDraftConfigBySocket(
        existing,
        validateDraftConfig({
          template: 'BUY',
          currency: 'ICA',
          name: 'Same Name',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 2, price: 15 }],
        }),
      );

      const types = sendServerMessageMock.mock.calls.map(c => c[0].messageType);
      expect(types).toEqual([
        'CONTRACT_DRAFT_SET_DRAFT_TEMPLATE',
        'CONTRACT_DRAFT_SAVE_CONDITIONS',
      ]);
    });
  });

  describe('error handling', () => {
    it('rejects when socket is not ready or contextId is missing or server returns non-zero status', async () => {
      sendServerMessageMock.mockReturnValue(false);
      await expect(socketCreateDraft()).rejects.toThrow('socket 未就绪');

      companyContextIdMock.value = undefined;
      await expect(socketCreateDraft()).rejects.toThrow('公司上下文未就绪');
      companyContextIdMock.value = 'ctx-company-1';

      sendServerMessageMock.mockImplementation((msg: { payload: { actionId: string } }) => {
        queueMicrotask(() => {
          dispatchActionAck({
            actionId: msg.payload.actionId,
            status: 2,
            message: { messageType: 'ERROR', payload: { message: 'Draft limit reached' } },
          });
        });
        return true;
      });
      await expect(socketCreateDraft()).rejects.toThrow('新建合同草案失败：Draft limit reached');

      sendServerMessageMock.mockImplementation(() => {
        throw new Error('socket closed');
      });
      await expect(socketCreateDraft()).rejects.toMatchObject({
        name: 'ContractDraftError',
        stage: 'create',
        outcome: 'not_sent',
      });

      await expect(resolveContractAddress('ZZ-999z')).rejects.toThrow(
        '查询地点「ZZ-999z」失败：socket closed',
      );
    });
  });
});
