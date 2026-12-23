import { createEntityStore } from '@src/infrastructure/prun-api/data/create-entity-store';
import { onApiMessage } from '@src/infrastructure/prun-api/data/api-messages';
import { createMapGetter } from '@src/infrastructure/prun-api/data/create-map-getter';

const store = createEntityStore<PrunApi.CXBroker>();
const state = store.state;

const MAX_STALE_BROKER_ACTIONS = 200;
const staleBrokerActionIds = new Set<string>();

/** 标记已超时或跨重连失效的主动盘口请求 actionId，阻止迟到回包覆写 cxobStore。 */
export function markBrokerActionStale(actionId: string) {
  staleBrokerActionIds.add(actionId);
  if (staleBrokerActionIds.size > MAX_STALE_BROKER_ACTIONS) {
    const oldest = staleBrokerActionIds.values().next().value;
    if (oldest !== undefined) {
      staleBrokerActionIds.delete(oldest);
    }
  }
}

onApiMessage({
  COMEX_BROKER_DATA(data: PrunApi.CXBroker, actionId?: string) {
    if (actionId !== undefined && staleBrokerActionIds.delete(actionId)) {
      return;
    }
    store.setOne(data);
    store.setFetched();
  },
});

const getByTicker = createMapGetter(state.all, x => x.ticker);

export const cxobStore = {
  ...state,
  getByTicker,
};
