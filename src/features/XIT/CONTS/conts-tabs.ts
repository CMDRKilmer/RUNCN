export type ContsTabId =
  'overview' | 'conditions' | 'haul' | 'loan' | 'faction' | 'ledger' | 'draft';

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
