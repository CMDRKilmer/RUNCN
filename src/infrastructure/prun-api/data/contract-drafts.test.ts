import { describe, expect, it } from 'vitest';
import { dispatch } from '@src/infrastructure/prun-api/data/api-messages';
import { contractDraftsStore } from './contract-drafts';

function makeDraft(id: string, naturalId: string): PrunApi.ContractDraft {
  return {
    id,
    name: naturalId,
    naturalId,
    status: 'VALID',
    preamble: null,
    creation: { timestamp: 1797948232052 },
    conditions: [],
  };
}

describe('contractDraftsStore', () => {
  it('resolves single CONTRACT_DRAFTS_DRAFT pushes before full list fetch and clears on reconnect/list fetch', () => {
    dispatch({ type: 'CLIENT_CONNECTION_OPENED' });
    expect(contractDraftsStore.fetched.value).toBe(false);

    const created = makeDraft('draft-1', 'CD-ONLY-0001');
    dispatch({ type: 'CONTRACT_DRAFTS_DRAFT', data: created });

    expect(contractDraftsStore.fetched.value).toBe(false);
    expect(contractDraftsStore.all.value).toBeUndefined();
    expect(contractDraftsStore.getByNaturalId('cd-only-0001')).toEqual(created);

    // 完整列表到达后以列表为准，旧的单条暂存被清除。
    const listDraft = makeDraft('draft-2', 'CD-LIST-0002');
    dispatch({ type: 'CONTRACT_DRAFTS_DRAFTS', data: { drafts: [listDraft] } });
    expect(contractDraftsStore.fetched.value).toBe(true);
    expect(contractDraftsStore.getByNaturalId('CD-ONLY-0001')).toBeUndefined();
    expect(contractDraftsStore.getByNaturalId('CD-LIST-0002')).toEqual(listDraft);

    // 重连后清空。
    dispatch({ type: 'CLIENT_CONNECTION_OPENED' });
    expect(contractDraftsStore.getByNaturalId('CD-LIST-0002')).toBeUndefined();
  });
});
