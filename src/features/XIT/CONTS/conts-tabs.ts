export type ContsTabId =
  'overview' | 'conditions' | 'haul' | 'loan' | 'faction' | 'ledger' | 'draft';

/** 标签与内容区的 DOM id，供 `aria-controls` / `aria-labelledby` 关联。 */
export function contsTabId(prefix: string, id: ContsTabId) {
  return `${prefix}-tab-${id}`;
}

export function contsPanelId(prefix: string, id: ContsTabId) {
  return `${prefix}-panel-${id}`;
}

export const CONTS_TAB_ALIASES: Record<string, ContsTabId> = {
  OVERVIEW: 'overview',
  ALL: 'overview',
  CONTS: 'overview',
  CONTSS: 'overview',
  CONDITIONS: 'conditions',
  CONTC: 'conditions',
  HAUL: 'haul',
  HAULS: 'haul',
  LOAN: 'loan',
  LOANS: 'loan',
  FACTION: 'faction',
  CONTFF: 'faction',
  LEDGER: 'ledger',
  PARTNER: 'ledger',
  DRAFT: 'draft',
  CONTGEN: 'draft',
  CGEN: 'draft',
};
