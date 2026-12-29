export type BaseKeyKind = 'industry' | 'hybrid' | 'extraction' | 'probe' | 'bench' | 'trial';

export interface BaseKeySpec {
  kind: BaseKeyKind;
  scope: string;
  slot?: number;
}

const KIND_TO_PREFIX: Record<BaseKeyKind, string> = {
  industry: 'ind',
  hybrid: 'hybrid',
  extraction: 'ext',
  probe: 'probe',
  bench: 'bench',
  trial: 'trial',
};

const PREFIX_TO_KIND: Readonly<Record<string, BaseKeyKind>> = {
  ind: 'industry',
  hybrid: 'hybrid',
  ext: 'extraction',
  probe: 'probe',
  bench: 'bench',
  trial: 'trial',
};

const DIGITS_RE = /^\d+$/;

export function formatBaseKey(spec: BaseKeySpec): string {
  const prefix = KIND_TO_PREFIX[spec.kind];
  if (spec.slot !== undefined && Number.isInteger(spec.slot) && spec.slot >= 0) {
    return `${prefix}:${spec.scope}#${spec.slot}`;
  }
  return `${prefix}:${spec.scope}`;
}

export function parseBaseKey(key: string): BaseKeySpec | undefined {
  if (!key) {
    return undefined;
  }
  const colonIdx = key.indexOf(':');
  if (colonIdx <= 0) {
    return undefined;
  }
  const prefix = key.slice(0, colonIdx);
  const kind = PREFIX_TO_KIND[prefix];
  if (!kind) {
    return undefined;
  }
  const rest = key.slice(colonIdx + 1);
  if (!rest) {
    return undefined;
  }
  const hashIdx = rest.lastIndexOf('#');
  if (hashIdx >= 0) {
    const slotPart = rest.slice(hashIdx + 1);
    if (DIGITS_RE.test(slotPart)) {
      const scope = rest.slice(0, hashIdx);
      if (!scope) {
        return undefined;
      }
      return { kind, scope, slot: Number.parseInt(slotPart, 10) };
    }
  }
  return { kind, scope: rest };
}

export function isProbeBaseKey(key: string | BaseKeySpec): boolean {
  const spec = typeof key === 'string' ? parseBaseKey(key) : key;
  if (!spec) {
    return false;
  }
  return spec.kind === 'probe' || spec.kind === 'bench' || spec.kind === 'trial';
}

export function extractBaseKeyGroup(key: string): string {
  const parsed = parseBaseKey(key);
  if (parsed) {
    return formatBaseKey({ kind: parsed.kind, scope: parsed.scope });
  }
  const hashIdx = key.indexOf('#');
  return hashIdx >= 0 ? key.slice(0, hashIdx) : key;
}

const isResourceExtractionInd = (spec: BaseKeySpec) =>
  spec.kind === 'industry' && spec.scope.startsWith('RESOURCE_EXTRACTION:');

const isExtractionGroupSpec = (spec: BaseKeySpec) =>
  spec.kind === 'extraction' || isResourceExtractionInd(spec);

const hybridCompetesWith = (hybridSpec: BaseKeySpec, other: BaseKeySpec): boolean => {
  if (hybridSpec.kind !== 'hybrid') {
    return false;
  }
  return (
    (other.kind === 'industry' &&
      (other.scope === hybridSpec.scope ||
        other.scope === `RESOURCE_EXTRACTION:${hybridSpec.scope}`)) ||
    other.kind === 'extraction'
  );
};

/** 判断两个基地 key 是否属于互斥方案对比（如混合开采 vs 拆分、合并采矿 vs 单矿），避免 Pass 2 互锁。 */
export function isCompetingBaseKey(a: string, b: string): boolean {
  const pa = parseBaseKey(a);
  const pb = parseBaseKey(b);
  if (!pa || !pb) {
    return false;
  }
  if (pa.kind === pb.kind && pa.scope === pb.scope) {
    return false;
  }
  if (hybridCompetesWith(pa, pb) || hybridCompetesWith(pb, pa)) {
    return true;
  }
  if (
    isExtractionGroupSpec(pa) &&
    isExtractionGroupSpec(pb) &&
    ((pa.kind === 'extraction' && pa.scope === 'RESOURCE_EXTRACTION') ||
      (pb.kind === 'extraction' && pb.scope === 'RESOURCE_EXTRACTION') ||
      isResourceExtractionInd(pa) ||
      isResourceExtractionInd(pb))
  ) {
    return true;
  }
  return false;
}
