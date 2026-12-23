import { createEntityStore } from '@src/infrastructure/prun-api/data/create-entity-store';
import { onApiMessage } from '@src/infrastructure/prun-api/data/api-messages';
import { createMapGetter } from '@src/infrastructure/prun-api/data/create-map-getter';

const store = createEntityStore<PrunApi.ContractDraft>();
const state = store.state;
// `CONTRACT_DRAFTS_DRAFT` 可能在完整列表（`CONTRACT_DRAFTS_DRAFTS`）到达前由新建草案
// 等操作单独下发；此时 `store.state.fetched` 仍为 false，`all` 不可见。按 naturalId
// 暂存单条推送，确保直接打开 `CONTD <naturalId>` 时也能读取并填充该草案。
const singleDraftsByNaturalId = shallowReactive(new Map<string, PrunApi.ContractDraft>());

onApiMessage({
  CLIENT_CONNECTION_OPENED() {
    singleDraftsByNaturalId.clear();
  },
  CONTRACT_DRAFTS_DRAFTS(data: { drafts: PrunApi.ContractDraft[] }) {
    singleDraftsByNaturalId.clear();
    store.setAll(data.drafts);
    store.setFetched();
  },
  CONTRACT_DRAFTS_DRAFT(data: PrunApi.ContractDraft) {
    store.setOne(data);
    if (!state.fetched.value && data.naturalId) {
      singleDraftsByNaturalId.set(data.naturalId.toUpperCase(), data);
    }
  },
});

const getListByNaturalId = createMapGetter(state.all, x => x.naturalId);
const getByNaturalId = (value?: string | null) => {
  const fromList = getListByNaturalId(value);
  if (fromList !== undefined || !value) {
    return fromList;
  }
  return singleDraftsByNaturalId.get(value.toUpperCase());
};

export const contractDraftsStore = {
  ...state,
  getByNaturalId,
};
