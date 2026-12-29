import { buildShippingActions, type TransferMode } from './plan-transfer';

export type SupplyScope = 'all' | 'production' | 'workforce';
export type SupplyMode = 'initial' | 'net';

type InputMap = Record<string, number>;

// 计划里同一物料的消耗与自产由浮点运算得到，平衡时可能留下 1e-15 级残差。
// 小于该值的净值视为自产已完全覆盖，避免净补给模式多买 1 个。
const NET_INPUT_EPSILON = 1e-6;
const SUPPLY_QUANTITY_TOLERANCE = 1e-9;

function ceilSupplyQuantity(amount: number, days: number) {
  const total = amount * days;
  const nearest = Math.round(total);
  return Math.abs(total - nearest) <= SUPPLY_QUANTITY_TOLERANCE ? nearest : Math.ceil(total);
}

function sortedPositiveEntries(input: InputMap) {
  return Object.entries(input)
    .filter(([, amount]) => Number.isFinite(amount) && amount > 0)
    .sort(([a], [b]) => a.localeCompare(b));
}

export function combineSupplyDailyInputs(
  productionInputs: InputMap,
  workforceInputs: InputMap,
  productionOutputs: InputMap,
  scope: SupplyScope,
  mode: SupplyMode,
): InputMap {
  const result: InputMap = {};
  const add = (inputs: InputMap) => {
    for (const [ticker, amount] of sortedPositiveEntries(inputs)) {
      result[ticker] = (result[ticker] ?? 0) + amount;
    }
  };
  if (scope !== 'workforce') {
    add(productionInputs);
  }
  if (scope !== 'production') {
    add(workforceInputs);
  }
  if (mode === 'initial') {
    return result;
  }
  const net: InputMap = {};
  for (const [ticker, amount] of sortedPositiveEntries(result)) {
    const remaining = amount - (productionOutputs[ticker] ?? 0);
    if (remaining > NET_INPUT_EPSILON) {
      net[ticker] = remaining;
    }
  }
  return net;
}

export function calculatePlanSupply(
  productionInputs: InputMap,
  workforceInputs: InputMap,
  productionOutputs: InputMap,
  days: number,
  scope: SupplyScope,
  mode: SupplyMode,
): InputMap {
  if (!Number.isFinite(days) || days <= 0) {
    return {};
  }
  const daily = combineSupplyDailyInputs(
    productionInputs,
    workforceInputs,
    productionOutputs,
    scope,
    mode,
  );
  const result: InputMap = {};
  for (const [ticker, amount] of sortedPositiveEntries(daily)) {
    const quantity = ceilSupplyQuantity(amount, days);
    if (quantity > 0) {
      result[ticker] = quantity;
    }
  }
  return result;
}

export interface PlanSupplyPackageOptions {
  packageName: string;
  amounts: InputMap;
  exchange: string;
  originWarehouse: string;
  useCXInv: boolean;
  transferMode: TransferMode;
  shipDestination?: string;
  includeFlightControl?: boolean;
  flightDestination?: string;
  mode: SupplyMode;
}

export function buildPlanSupplyActionPackage({
  packageName,
  amounts,
  exchange,
  originWarehouse,
  useCXInv,
  transferMode,
  shipDestination,
  includeFlightControl = false,
  flightDestination,
  mode,
}: PlanSupplyPackageOptions): UserData.ActionPackageData {
  const label = mode === 'net' ? '净补给' : '初始补给';
  const groupName = label;
  const actions: UserData.ActionData[] = [
    {
      type: 'CX Buy',
      name: `采购${label}`,
      group: groupName,
      exchange,
      buyPartial: false,
      allowUnfilled: false,
      useCXInv,
    },
  ];
  actions.push(
    ...buildShippingActions({
      group: groupName,
      originWarehouse,
      transferMode,
      shipDestination,
      includeFlightControl,
      flightDestination,
    }),
  );
  return {
    global: { name: packageName },
    groups: [
      {
        type: 'Manual',
        name: groupName,
        materials: { ...Object.fromEntries(sortedPositiveEntries(amounts)) },
      },
    ],
    actions,
  };
}
