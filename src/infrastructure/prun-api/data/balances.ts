import { onApiMessage } from '@src/infrastructure/prun-api/data/api-messages';
import { createEntityStore } from '@src/infrastructure/prun-api/data/create-entity-store';
import { companyContextId } from '@src/infrastructure/prun-api/data/user-data';
import { isCompanyContext } from './context-guard';

interface Payload {
  ownCurrency: PrunApi.Currency;
  currencyAccounts: PrunApi.CurrencyAccount[];
}

const store = createEntityStore<PrunApi.CurrencyAmount>({ selectId: x => x.currency });
const state = store.state;
const ownCurrency = ref('');

// 上一次在**公司上下文**看到的现金余额快照，写进 localStorage 供下次直接以
// 政府管理视图进游戏时兜底（政府视图里服务器根本不下发公司会计数据）。
// 按公司 ID 分键：同一浏览器切换账号后，不会把上一个账号的余额误显示成当前账号的。
const SNAPSHOT_PREFIX = 'rprun-cash-snapshot-';

interface Snapshot {
  // 记录时间（毫秒时间戳），用来告诉玩家这份是"上次同步"的数字。
  at: number;
  amounts: PrunApi.CurrencyAmount[];
}

function readSnapshot(companyId?: string): Snapshot | undefined {
  if (!companyId) {
    return undefined;
  }
  try {
    const raw = localStorage.getItem(SNAPSHOT_PREFIX + companyId);
    if (!raw) {
      return undefined;
    }
    const parsed = JSON.parse(raw) as Snapshot;
    return Array.isArray(parsed?.amounts) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const snapshot = ref<Snapshot | undefined>(undefined);

function writeSnapshot(companyId: string | undefined, amounts: PrunApi.CurrencyAmount[]) {
  if (!companyId) {
    return;
  }
  const next: Snapshot = { at: Date.now(), amounts };
  snapshot.value = next;
  try {
    localStorage.setItem(SNAPSHOT_PREFIX + companyId, JSON.stringify(next));
  } catch {
    // 隐私模式 / 配额满：快照只是兜底，写不进去不影响实时数据显示。
  }
}

// 确认公司身份后再把快照暴露给界面：切换账号 / 进入政府视图但还没拿到公司信息时，
// 不显示上一份（可能是别的账号）的余额，避免政府视图误报上一个账号的数字
// （PR #60 审查 #225）。
watch(
  companyContextId,
  id => {
    snapshot.value = readSnapshot(id);
  },
  { immediate: true },
);

// 政府管理视图（URL 的 `context=` 是管理机构 id）里的现金余额是政府金库的
// 会计数据（通常只有 ICA 有余额），接受它会把公司的四种货币覆盖掉，切回公司
// 视图后还继续显示政府的数字。所以只在公司上下文接受，政府视图用 snapshot 兜底。

onApiMessage({
  ACCOUNTING_CASH_BALANCES(data: Payload) {
    if (!isCompanyContext()) {
      return;
    }
    ownCurrency.value = data.ownCurrency.code;
    const amounts = data.currencyAccounts.map(x => x.currencyBalance);
    store.setAll(amounts);
    store.setFetched();
    writeSnapshot(companyContextId.value, amounts);
  },
  ACCOUNTING_CASH_BOOKINGS(data: { items?: PrunApi.BookingItem[] }) {
    if (!isCompanyContext() || store.state.fetched.value) {
      return;
    }
    const items = data.items;
    if (!Array.isArray(items) || items.length === 0) {
      return;
    }
    // 快照消息（ACCOUNTING_CASH_BALANCES）只在玩家打开原生会计窗口时下发，
    // 而这条现金流水在登录后就到，末条 balance 即各货币当前现金。
    // 只当兜底用：已拿到快照就不再回退到流水里的旧数字。
    let matched = false;
    for (const item of items) {
      if (!item.cash) {
        continue;
      }
      store.setOne(item.balance);
      matched = true;
    }
    // 一条余额都没读到就不算已加载，否则后续推送会被上面的 fetched 守卫丢掉。
    if (matched) {
      store.setFetched();
    }
  },
  ACCOUNTING_BOOKINGS(data: { items: PrunApi.BookingItem[] }) {
    if (!isCompanyContext()) {
      return;
    }
    for (const item of data.items) {
      if (item.accountCategory !== 'LIQUID_ASSETS' && item.accountType !== 1800) {
        continue;
      }

      store.setOne(item.balance);
    }
  },
});

export const balancesStore = {
  ...state,
  ownCurrency,
  // 公司上下文最后一次的余额快照；政府视图里用它撑住右下角的四个数字。
  snapshot,
};
