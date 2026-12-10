declare namespace PrunApi {
  interface Cogc {
    id: string;
    planet: AddressEntity;
    status: string;
    programs: CogcProgram[];
    upkeep: CogcUpkeep | null;
  }

  interface CogcProgram {
    type: string | null;
    start: DateTime;
    end: DateTime;
  }

  interface CogcUpkeep {
    billOfMaterial: CogcBillEntry[];
    contributions: PopulationProjectContribution[];
    dueDate: DateTime;
  }

  interface CogcBillEntry {
    material: Material;
    amount: number;
    currentAmount: number;
  }
}
