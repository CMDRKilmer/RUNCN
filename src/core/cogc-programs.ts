export interface PlanetCogcProgram {
  type: string | null;
  start: { timestamp: number };
  end: { timestamp: number };
}

export interface PlanetCogcInfo {
  status: string | null;
  programs: PlanetCogcProgram[];
}

export type PlanetCogcState =
  { kind: 'active'; programType: string } | { kind: 'on_strike' } | { kind: 'inactive' };

// COGC 项目的中文短名。
export const COGC_PROGRAM_LABELS: Record<string, string> = {
  ADVERTISING_AGRICULTURE: '农业',
  ADVERTISING_CHEMISTRY: '化工',
  ADVERTISING_CONSTRUCTION: '土木',
  ADVERTISING_ELECTRONICS: '电子',
  ADVERTISING_FOOD_INDUSTRIES: '食品',
  ADVERTISING_FUEL_REFINING: '燃料',
  ADVERTISING_MANUFACTURING: '制造',
  ADVERTISING_METALLURGY: '冶金',
  ADVERTISING_RESOURCE_EXTRACTION: '开采',
  WORKFORCE_PIONEERS: '先驱者',
  WORKFORCE_SETTLERS: '定居者',
  WORKFORCE_TECHNICIANS: '技工',
  WORKFORCE_ENGINEERS: '工程师',
  WORKFORCE_SCIENTISTS: '科学家',
};

export function resolvePlanetCogcState(info: PlanetCogcInfo, now: number): PlanetCogcState {
  if (info.status === 'ON_STRIKE') {
    return { kind: 'on_strike' };
  }
  if (info.status === 'ACTIVE') {
    const active = info.programs.find(
      (x): x is PlanetCogcProgram & { type: string } =>
        typeof x.type === 'string' &&
        x.type !== '' &&
        typeof x.start?.timestamp === 'number' &&
        typeof x.end?.timestamp === 'number' &&
        x.start.timestamp <= now &&
        now < x.end.timestamp,
    );
    if (active !== undefined) {
      return { kind: 'active', programType: active.type };
    }
  }
  return { kind: 'inactive' };
}

export function formatCogcProgramShort(
  programType: string,
  lookupI18n?: (key: string) => string | undefined,
): string {
  const mapped = COGC_PROGRAM_LABELS[programType];
  if (mapped !== undefined) {
    return mapped;
  }
  return (
    lookupI18n?.(`CoGCProgram.${programType}_SHORT`) ??
    lookupI18n?.(`CoGCProgram.${programType}`) ??
    programType
  );
}

export function formatPliCogcLabel(
  info: PlanetCogcInfo,
  now: number,
  lookupI18n?: (key: string) => string | undefined,
): string {
  const state = resolvePlanetCogcState(info, now);
  if (state.kind === 'on_strike') {
    return '全球商业商会（罢工）';
  }
  if (state.kind === 'active') {
    return `全球商业商会（${formatCogcProgramShort(state.programType, lookupI18n)}）`;
  }
  return '全球商业商会（未激活）';
}
