import dayjs from 'dayjs';
import { diffHours } from '@src/utils/time-diff';
import { timestampEachMinute } from '@src/utils/dayjs';
import { userData } from '@src/store/user-data';
import type { PartialBalanceSheet } from '@src/core/balance/balance-sheet';
import { liveBalanceSheet } from '@src/core/balance/balance-sheet-live';
import { nativeLedger } from '@src/core/finance/sources/native';

// 财务历史快照。V1/V2 是旧格式，只读；新写入一律 V3（估值字段 + 原生期间摘要）。
// V3 的估值字段沿用 V2 的固定 37 项。新增的船舱值必须插在原生摘要之前，
// 否则旧版用 at(-3/-2/-1) 读摘要时会错位；布局标记让新版能区分新旧尾部排列。
const V3_FIELD_COUNT = 37;
const V3_SHIP_INDEX = 37;
const V3_MARKER_INDEX = 38;
const V3_SUMMARY_START = 39;
// 与旧版不冲突的负数标记，旧版反序列化 V2 前 37 项时会忽略这个槽位。
const V3_LAYOUT_MARKER = -1;

interface V3Layout {
  shipInventory: number;
  summaryStart: number;
  transitIncludesShip: boolean;
}

function readV3Layout(data: UserData.BalanceSheetDataV3): V3Layout {
  if (data.length === V3_FIELD_COUNT + 5 && data[V3_MARKER_INDEX] === V3_LAYOUT_MARKER) {
    return {
      shipInventory: data[V3_SHIP_INDEX] ?? 0,
      summaryStart: V3_SUMMARY_START,
      transitIncludesShip: true,
    };
  }
  // 过渡布局（41 项）：船舱值追加在摘要之后，in-transit 槽已只含合同运费。
  if (data.length === V3_FIELD_COUNT + 4) {
    return {
      shipInventory: data.at(-1) ?? 0,
      summaryStart: V3_FIELD_COUNT,
      transitIncludesShip: false,
    };
  }
  // 老布局（40 项）：in-transit 槽含船舱，没有独立的船舱值。
  return { shipInventory: 0, summaryStart: V3_FIELD_COUNT, transitIncludesShip: false };
}

const v1 = computed(() => userData.balanceHistory.v1.map(deserializeBalanceSheetV1Data));
const v2 = computed(() => userData.balanceHistory.v2.map(deserializeBalanceSheetV2Data));
const v3 = computed(() => userData.balanceHistory.v3.map(deserializeBalanceSheetV3Data));

export const balanceHistory = computed(() => v1.value.concat(v2.value, v3.value));

export const lastBalance = computed(() => {
  // 触发 timestampEachMinute 以触发响应式更新，
  // 但使用 Date.now() 因为最新的
  // 历史记录可能不到一分钟前。
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const _ = timestampEachMinute.value;
  const now = Date.now();
  const dayjsNow = dayjs(now);
  const history = balanceHistory.value;
  for (let i = history.length - 1; i >= 0; i--) {
    const timestamp = history[i].timestamp;
    if (now < timestamp) {
      return undefined;
    }
    if (!dayjsNow.isSame(timestamp, 'isoWeek')) {
      return history[i];
    }
  }
  return undefined;
});

export const previousBalance = computed(() => {
  if (!lastBalance.value) {
    return undefined;
  }
  // 触发 timestampEachMinute 以触发响应式更新，
  // 但使用 Date.now() 因为最新的
  // 历史记录可能不到一分钟前。
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const _ = timestampEachMinute.value;
  const lastTimestamp = lastBalance.value.timestamp;
  const lastDayjs = dayjs(lastTimestamp);
  const now = Date.now();
  const history = balanceHistory.value;
  for (let i = history.length - 1; i >= 0; i--) {
    const timestamp = history[i].timestamp;
    if (now < timestamp) {
      return undefined;
    }
    if (lastBalance.value.timestamp < timestamp) {
      continue;
    }
    if (!lastDayjs.isSame(timestamp, 'isoWeek')) {
      return history[i];
    }
  }
  return undefined;
});

/** V3 里记录的原生期间摘要；period 为 0 的条目没有关联会计期间，不返回。 */
export interface NativeSummaryEntry {
  timestamp: number;
  period: number;
  revenue: number;
  expense: number;
}

export const nativeSummaries = computed<NativeSummaryEntry[]>(() => {
  const result: NativeSummaryEntry[] = [];
  for (const data of userData.balanceHistory.v3) {
    const { summaryStart } = readV3Layout(data);
    const period = data[summaryStart] ?? 0;
    if (period <= 0) {
      continue;
    }
    result.push({
      timestamp: data[0],
      period,
      revenue: data[summaryStart + 1] ?? 0,
      expense: data[summaryStart + 2] ?? 0,
    });
  }
  return result;
});

export function canCollectFinDataPoint() {
  return serializeBalanceSheetV3(liveBalanceSheet) !== undefined;
}

export function trackBalanceHistory() {
  setTimeout(trackBalanceHistory, 1000);
  // 将“当前”时间向前偏移 10 分钟，防止在 23:59 记录
  const now = Date.now() - dayjs.duration(10, 'minutes').asMilliseconds();
  const lastRecording = balanceHistory.value.at(-1);
  const hasRecentBalanceRecording =
    lastRecording &&
    (dayjs(lastRecording.timestamp).isSame(now, 'day') ||
      diffHours(lastRecording.timestamp, now) < 8);
  if (!hasRecentBalanceRecording) {
    collectFinDataPoint();
  }
}

export function collectFinDataPoint() {
  const sheet = serializeBalanceSheetV3(liveBalanceSheet);
  if (sheet) {
    userData.balanceHistory.v3.push(sheet);
  }
}

export function deserializeBalanceSheetV1Data(
  data: UserData.BalanceSheetDataV1,
): PartialBalanceSheet {
  const [timestamp, currentAssets, nonCurrentAssets, liabilities] = data;
  return {
    timestamp,

    assets: {
      current: {
        total: currentAssets,
      },
      nonCurrent: {
        total: nonCurrentAssets,
      },
    },

    liabilities: {
      total: liabilities,
    },
  };
}

export function deserializeBalanceSheetV2Data(
  data: UserData.BalanceSheetDataV2,
): PartialBalanceSheet {
  const [
    timestamp,
    cash,
    cx,
    fx,
    mmMaterials,
    accountsReceivableCurrent,
    loansPrincipalCurrent,
    loansInterestCurrent,
    cxListedMaterials,
    cxInventory,
    finishedGoods,
    workInProgress,
    rawMaterials,
    workforceConsumables,
    otherItems,
    fuelTanks,
    materialsInTransitCurrent,
    materialsReceivableCurrent,
    infrastructure,
    resourceExtraction,
    production,
    accumulatedDepreciation,
    shipsMarketValue,
    shipsDepreciation,
    accountsReceivableNonCurrent,
    materialsInTransitNonCurrent,
    materialsReceivableNonCurrent,
    loansPrincipalNonCurrent,
    hqUpgrades,
    arc,
    accountsPayableCurrent,
    materialsPayableCurrent,
    debtsPrincipalCurrent,
    debtsInterestCurrent,
    accountsPayableNonCurrent,
    materialsPayableNonCurrent,
    debtsPrincipalNonCurrent,
  ] = data;

  return {
    timestamp,
    assets: {
      current: {
        cashAndCashEquivalents: {
          cash,
          deposits: {
            cx,
            fx,
          },
          mmMaterials,
        },
        accountsReceivable: accountsReceivableCurrent,
        loansReceivable: {
          principal: loansPrincipalCurrent,
          interest: loansInterestCurrent,
        },
        inventory: {
          cxListedMaterials,
          cxInventory,
          // 老快照的 materialsInTransit 含船舱库存，拆项后没有独立值，补 0 保持总额不变。
          shipInventory: 0,
          materialsInTransit: materialsInTransitCurrent,
          baseInventory: {
            finishedGoods,
            workInProgress,
            rawMaterials,
            workforceConsumables,
            otherItems,
          },
          fuelTanks,
          materialsReceivable: materialsReceivableCurrent,
        },
      },
      nonCurrent: {
        buildings: {
          marketValue: {
            infrastructure,
            resourceExtraction,
            production,
          },
          accumulatedDepreciation,
        },
        ships: {
          marketValue: shipsMarketValue,
          accumulatedDepreciation: shipsDepreciation,
        },
        longTermReceivables: {
          accountsReceivable: accountsReceivableNonCurrent,
          materialsReceivable: materialsReceivableNonCurrent,
          materialsInTransit: materialsInTransitNonCurrent,
          loansPrincipal: loansPrincipalNonCurrent,
        },
        intangibleAssets: {
          hqUpgrades,
          arc,
        },
      },
    },
    liabilities: {
      current: {
        accountsPayable: accountsPayableCurrent,
        materialsPayable: materialsPayableCurrent,
        loansPayable: {
          principal: debtsPrincipalCurrent,
          interest: debtsInterestCurrent,
        },
      },
      nonCurrent: {
        longTermPayables: {
          accountsPayable: accountsPayableNonCurrent,
          materialsPayable: materialsPayableNonCurrent,
          loansPrincipal: debtsPrincipalNonCurrent,
        },
      },
    },
  };
}

export function deserializeBalanceSheetV3Data(
  data: UserData.BalanceSheetDataV3,
): PartialBalanceSheet {
  const layout = readV3Layout(data);
  const sheet = deserializeBalanceSheetV2Data(
    data.slice(0, V3_FIELD_COUNT) as UserData.BalanceSheetDataV2,
  );
  const inventory = sheet.assets?.current?.inventory;
  if (inventory) {
    inventory.shipInventory = layout.shipInventory;
    if (layout.transitIncludesShip) {
      // 新布局的 in-transit 槽保留旧语义（船舱 + 合同在途），扣掉船舱还原合同部分。
      inventory.materialsInTransit -= layout.shipInventory;
    }
  }
  return sheet;
}

export function serializeBalanceSheet(
  data: PartialBalanceSheet,
): UserData.BalanceSheetDataV2 | undefined {
  const sheet = serializeFields(data);
  return sheet as UserData.BalanceSheetDataV2 | undefined;
}

export function serializeBalanceSheetV3(
  data: PartialBalanceSheet,
): UserData.BalanceSheetDataV3 | undefined {
  const fields = serializeFields(data);
  if (fields === undefined) {
    return undefined;
  }
  const period = nativeLedger.periods.at(-1)?.period;
  const totals = period === undefined ? undefined : nativeLedger.periodTotals(period);
  const shipInventory = data.assets?.current?.inventory?.shipInventory ?? 0;
  // in-transit 槽写回船舱 + 合同在途的合计，旧版读这条快照时总额不会少算船舱。
  fields[16] += Math.round(shipInventory);
  return [
    ...fields,
    Math.round(shipInventory),
    V3_LAYOUT_MARKER,
    period ?? 0,
    totals?.revenue ?? 0,
    totals?.expense ?? 0,
    // serializeFields 保证前 37 项齐全，TS 无法从展开数组推断定长。
  ] as unknown as UserData.BalanceSheetDataV3;
}

// 估值字段的固定顺序。任一字段缺失就整条不写，避免把半张表当完整快照存下来。
function serializeFields(data: PartialBalanceSheet): number[] | undefined {
  const sheet: (number | undefined)[] = [
    data.timestamp,
    data.assets?.current?.cashAndCashEquivalents?.cash,
    data.assets?.current?.cashAndCashEquivalents?.deposits?.cx,
    data.assets?.current?.cashAndCashEquivalents?.deposits?.fx,
    data.assets?.current?.cashAndCashEquivalents?.mmMaterials,
    data.assets?.current?.accountsReceivable,
    data.assets?.current?.loansReceivable?.principal,
    data.assets?.current?.loansReceivable?.interest,
    data.assets?.current?.inventory?.cxListedMaterials,
    data.assets?.current?.inventory?.cxInventory,
    data.assets?.current?.inventory?.baseInventory?.finishedGoods,
    data.assets?.current?.inventory?.baseInventory?.workInProgress,
    data.assets?.current?.inventory?.baseInventory?.rawMaterials,
    data.assets?.current?.inventory?.baseInventory?.workforceConsumables,
    data.assets?.current?.inventory?.baseInventory?.otherItems,
    data.assets?.current?.inventory?.fuelTanks,
    data.assets?.current?.inventory?.materialsInTransit,
    data.assets?.current?.inventory?.materialsReceivable,
    data.assets?.nonCurrent?.buildings?.marketValue?.infrastructure,
    data.assets?.nonCurrent?.buildings?.marketValue?.resourceExtraction,
    data.assets?.nonCurrent?.buildings?.marketValue?.production,
    data.assets?.nonCurrent?.buildings?.accumulatedDepreciation,
    data.assets?.nonCurrent?.ships?.marketValue,
    data.assets?.nonCurrent?.ships?.accumulatedDepreciation,
    data.assets?.nonCurrent?.longTermReceivables?.accountsReceivable,
    data.assets?.nonCurrent?.longTermReceivables?.materialsInTransit,
    data.assets?.nonCurrent?.longTermReceivables?.materialsReceivable,
    data.assets?.nonCurrent?.longTermReceivables?.loansPrincipal,
    data.assets?.nonCurrent?.intangibleAssets?.hqUpgrades,
    data.assets?.nonCurrent?.intangibleAssets?.arc,
    data.liabilities?.current?.accountsPayable,
    data.liabilities?.current?.materialsPayable,
    data.liabilities?.current?.loansPayable?.principal,
    data.liabilities?.current?.loansPayable?.interest,
    data.liabilities?.nonCurrent?.longTermPayables?.accountsPayable,
    data.liabilities?.nonCurrent?.longTermPayables?.materialsPayable,
    data.liabilities?.nonCurrent?.longTermPayables?.loansPrincipal,
  ];
  if (sheet.some(x => x === undefined)) {
    return undefined;
  }
  return sheet.map(x => Math.round(x!));
}
