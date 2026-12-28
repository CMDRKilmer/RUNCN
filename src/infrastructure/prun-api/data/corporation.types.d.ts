declare namespace PrunApi {
  interface CorporationShareholder {
    company: {
      id: string;
      name: string;
      code: string | null;
    };
    shares: number;
    relativeShare: number;
  }

  interface CorporationData {
    id: string;
    name: string;
    code: string;
    country?: {
      id: string;
      code: string;
      name: string;
    } | null;
    currency?: Currency;
    founded?: Timestamp;
    privateChannelId?: string | null;
    totalShares: number;
    shareholders: CorporationShareholder[];
    balances: CurrencyAmount[];
    representation?: unknown;
  }

  interface CorporationProject {
    id: string;
    naturalId: string;
    type: 'HQ' | string;
    address: Address;
    completionDate: Timestamp | null;
  }

  interface CorporationProjectsData {
    corporationId: string;
    projects: CorporationProject[];
  }
}
