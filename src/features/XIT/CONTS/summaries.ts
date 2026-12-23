import { isFactionContract } from '@src/infrastructure/prun-api/data/contracts';
import { fixed02 } from '@src/utils/format';

export interface TransportSummary {
  totalPayment: number;
  currency: string;
  hasMixedCurrency: boolean;
  totalContracts: number;
  completedContracts: number;
  totalWeight: number;
  totalVolume: number;
  avgRatePerT: number;
}

export interface LoanSummary {
  totalPrincipal: number;
  totalInterest: number;
  remainingInstallments: number;
  fulfilledInstallments: number;
  currency: string;
  hasMixedCurrency: boolean;
}

export interface LedgerOutstandingItem {
  contract: PrunApi.Contract;
  condition: PrunApi.ContractCondition;
  action: string;
  detail: string;
  isPayable?: boolean;
}

const MATERIAL_ACTIONS: Partial<Record<PrunApi.ContractConditionType, string>> = {
  DELIVERY: '待交付',
  PROVISION: '待供货',
  PROVISION_SHIPMENT: '待供货',
  PICKUP: '待提货',
  COMEX_PURCHASE_PICKUP: '待提货',
};

export function isCarrierContract(contract: PrunApi.Contract): boolean {
  const pickup = contract.conditions.find(x => x.type === 'PICKUP_SHIPMENT');
  if (pickup) {
    return pickup.party === contract.party;
  }
  const delivery = contract.conditions.find(x => x.type === 'DELIVERY_SHIPMENT');
  if (delivery) {
    return delivery.party === contract.party;
  }
  return false;
}

export function getTransportSummary(contracts: readonly PrunApi.Contract[]): TransportSummary {
  let totalPayment = 0;
  let currency = '';
  let hasMixedCurrency = false;
  let completedContracts = 0;
  let totalWeight = 0;
  let totalVolume = 0;
  const shipTypes = ['PROVISION_SHIPMENT', 'PICKUP_SHIPMENT', 'DELIVERY_SHIPMENT'] as const;

  for (const contract of contracts) {
    if (contract.status === 'FULFILLED') {
      completedContracts++;
    }
    for (const cond of contract.conditions) {
      if (cond.type === 'PAYMENT' && cond.amount) {
        totalPayment += cond.amount.amount;
        if (!currency) {
          currency = cond.amount.currency;
        } else if (currency !== cond.amount.currency) {
          hasMixedCurrency = true;
        }
      }
    }
    // 同一批货物出现在多种条件类型中，只取第一种有数据的类型累加。
    for (const type of shipTypes) {
      const conds = contract.conditions.filter(
        x => x.type === type && x.weight != null && x.volume != null,
      );
      if (conds.length > 0) {
        for (const c of conds) {
          totalWeight += c.weight!;
          totalVolume += c.volume!;
        }
        break;
      }
    }
  }

  return {
    totalPayment,
    currency,
    hasMixedCurrency,
    totalContracts: contracts.length,
    completedContracts,
    totalWeight,
    totalVolume,
    avgRatePerT: totalWeight > 0 ? totalPayment / totalWeight : 0,
  };
}

export function isBorrowingContract(contract: PrunApi.Contract): boolean {
  const payout = contract.conditions.find(x => x.type === 'LOAN_PAYOUT');
  if (!payout) {
    return false;
  }
  return payout.party !== contract.party;
}

export function getLoanSummary(contracts: readonly PrunApi.Contract[]): LoanSummary {
  let totalPrincipal = 0;
  let totalPaid = 0;
  let remainingInterest = 0;
  let totalInstallments = 0;
  let fulfilledInstallments = 0;
  let currency = '';
  let hasMixedCurrency = false;

  function trackCurrency(next: string) {
    if (!currency) {
      currency = next;
    } else if (currency !== next) {
      hasMixedCurrency = true;
    }
  }

  for (const contract of contracts) {
    for (const cond of contract.conditions) {
      if (cond.type === 'LOAN_PAYOUT' && cond.amount) {
        totalPrincipal += cond.amount.amount;
        trackCurrency(cond.amount.currency);
      }
      if (cond.type === 'LOAN_INSTALLMENT') {
        totalInstallments++;
        if (cond.status === 'FULFILLED') {
          fulfilledInstallments++;
          if (cond.repayment) {
            totalPaid += cond.repayment.amount;
            trackCurrency(cond.repayment.currency);
          }
        } else if (cond.interest) {
          remainingInterest += cond.interest.amount;
          trackCurrency(cond.interest.currency);
        }
      }
    }
  }

  return {
    totalPrincipal: totalPrincipal - totalPaid,
    totalInterest: remainingInterest,
    remainingInstallments: totalInstallments - fulfilledInstallments,
    fulfilledInstallments,
    currency,
    hasMixedCurrency,
  };
}

export function getPartnerKey(partner: PrunApi.ContractPartner): string {
  return partner.id ?? partner.code ?? partner.name;
}

export function getPartnerLabel(partner: PrunApi.ContractPartner): string {
  return partner.code ? `${partner.name} (${partner.code})` : partner.name;
}

function getConditionPaymentAmount(
  condition: PrunApi.ContractCondition,
): PrunApi.CurrencyAmount | undefined {
  if (condition.type === 'PAYMENT' || condition.type === 'LOAN_PAYOUT') {
    return condition.amount;
  }
  if (condition.type !== 'LOAN_INSTALLMENT') {
    return undefined;
  }
  const { total, repayment, interest } = condition;
  const currency = repayment?.currency ?? interest?.currency;
  return (
    total ??
    (currency === undefined
      ? undefined
      : { currency, amount: (repayment?.amount ?? 0) + (interest?.amount ?? 0) })
  );
}

export function getLedgerOutstanding(
  activeContracts: readonly PrunApi.Contract[],
): LedgerOutstandingItem[] {
  const result: LedgerOutstandingItem[] = [];
  for (const contract of activeContracts) {
    for (const condition of contract.conditions) {
      if (condition.status === 'FULFILLED' || condition.status === 'VIOLATED') {
        continue;
      }
      if (condition.status === 'PARTLY_FULFILLED' && condition.pickedUp == null) {
        continue;
      }

      const party = condition.party === contract.party ? '我方' : '对方';
      const payment = getConditionPaymentAmount(condition);
      if (payment) {
        const detail = `${fixed02(payment.amount)} ${payment.currency}`;
        result.push({
          contract,
          condition,
          action: `${party}待付`,
          detail,
          isPayable: party === '我方',
        });
        continue;
      }

      const action = MATERIAL_ACTIONS[condition.type];
      const quantity = condition.quantity;
      if (
        action === undefined ||
        !quantity?.material.ticker ||
        (condition.type === 'PROVISION_SHIPMENT' && !isFactionContract(contract))
      ) {
        continue;
      }
      const remaining = quantity.amount - (condition.pickedUp?.amount ?? 0);
      if (remaining <= 0) {
        continue;
      }
      const detail = `${fixed02(remaining)} ${quantity.material.ticker}`;
      result.push({ contract, condition, action: `${party}${action}`, detail });
    }
  }
  return result;
}
