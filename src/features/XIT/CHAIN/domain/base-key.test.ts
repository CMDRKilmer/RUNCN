import { describe, expect, it } from 'vitest';
import {
  extractBaseKeyGroup,
  formatBaseKey,
  isCompetingBaseKey,
  isProbeBaseKey,
  parseBaseKey,
  type BaseKeySpec,
} from './base-key';

describe('XIT CHAIN domain/base-key', () => {
  it('encodes and decodes persistent base keys losslessly', () => {
    const cases: [BaseKeySpec, string][] = [
      [{ kind: 'industry', scope: 'ELECTRONICS', slot: 1 }, 'ind:ELECTRONICS#1'],
      [{ kind: 'industry', scope: 'MANUFACTURING', slot: 12 }, 'ind:MANUFACTURING#12'],
      [
        { kind: 'industry', scope: 'RESOURCE_EXTRACTION:MANUFACTURING', slot: 2 },
        'ind:RESOURCE_EXTRACTION:MANUFACTURING#2',
      ],
      [{ kind: 'industry', scope: 'METALLURGY' }, 'ind:METALLURGY'],
      [{ kind: 'hybrid', scope: 'MANUFACTURING', slot: 1 }, 'hybrid:MANUFACTURING#1'],
      [{ kind: 'hybrid', scope: 'CHEMISTRY' }, 'hybrid:CHEMISTRY'],
      [{ kind: 'extraction', scope: 'RESOURCE_EXTRACTION', slot: 1 }, 'ext:RESOURCE_EXTRACTION#1'],
      [{ kind: 'extraction', scope: 'FEO', slot: 3 }, 'ext:FEO#3'],
      [{ kind: 'extraction', scope: 'H2O' }, 'ext:H2O'],
    ];

    for (const [spec, formatted] of cases) {
      expect(formatBaseKey(spec)).toBe(formatted);
      expect(parseBaseKey(formatted)).toEqual(spec);
    }
  });

  it('encodes and decodes probe/bench/trial keys even when scope contains # and :', () => {
    const cases: [BaseKeySpec, string][] = [
      [{ kind: 'probe', scope: 'PP1#0:RAT' }, 'probe:PP1#0:RAT'],
      [{ kind: 'probe', scope: 'EXT#EXT:FEO' }, 'probe:EXT#EXT:FEO'],
      [
        { kind: 'probe', scope: 'vcomp:ind:ELECTRONICS:abc123' },
        'probe:vcomp:ind:ELECTRONICS:abc123',
      ],
      [{ kind: 'bench', scope: 'BMP#12:AL' }, 'bench:BMP#12:AL'],
      [{ kind: 'bench', scope: 'term-bundle-1' }, 'bench:term-bundle-1'],
      [{ kind: 'trial', scope: 'ind:METALLURGY' }, 'trial:ind:METALLURGY'],
      [{ kind: 'trial', scope: 'hybrid:MANUFACTURING' }, 'trial:hybrid:MANUFACTURING'],
    ];

    for (const [spec, formatted] of cases) {
      expect(formatBaseKey(spec)).toBe(formatted);
      expect(parseBaseKey(formatted)).toEqual(spec);
    }
  });

  it('rejects malformed or unknown base keys', () => {
    expect(parseBaseKey('')).toBeUndefined();
    expect(parseBaseKey('ind')).toBeUndefined();
    expect(parseBaseKey('ind:')).toBeUndefined();
    expect(parseBaseKey('ind:#1')).toBeUndefined();
    expect(parseBaseKey(':ELECTRONICS#1')).toBeUndefined();
    expect(parseBaseKey('unknown:ELECTRONICS#1')).toBeUndefined();
  });

  it('identifies probe/temporary keys accurately', () => {
    expect(isProbeBaseKey('probe:PP1#0:RAT')).toBe(true);
    expect(isProbeBaseKey('bench:EXT#EXT:FEO')).toBe(true);
    expect(isProbeBaseKey('trial:ind:METALLURGY')).toBe(true);
    expect(isProbeBaseKey({ kind: 'probe', scope: 'x' })).toBe(true);
    expect(isProbeBaseKey({ kind: 'bench', scope: 'x' })).toBe(true);
    expect(isProbeBaseKey({ kind: 'trial', scope: 'x' })).toBe(true);

    expect(isProbeBaseKey('ind:ELECTRONICS#1')).toBe(false);
    expect(isProbeBaseKey('hybrid:MANUFACTURING#1')).toBe(false);
    expect(isProbeBaseKey('ext:FEO#1')).toBe(false);
    expect(isProbeBaseKey('unknown:foo')).toBe(false);
  });

  it('extracts group prefix cleanly', () => {
    expect(extractBaseKeyGroup('ind:ELECTRONICS#1')).toBe('ind:ELECTRONICS');
    expect(extractBaseKeyGroup('ind:RESOURCE_EXTRACTION:MANUFACTURING#2')).toBe(
      'ind:RESOURCE_EXTRACTION:MANUFACTURING',
    );
    expect(extractBaseKeyGroup('hybrid:MANUFACTURING#1')).toBe('hybrid:MANUFACTURING');
    expect(extractBaseKeyGroup('ext:FEO#1')).toBe('ext:FEO');
    expect(extractBaseKeyGroup('ext:RESOURCE_EXTRACTION#1')).toBe('ext:RESOURCE_EXTRACTION');
    expect(extractBaseKeyGroup('ind:METALLURGY')).toBe('ind:METALLURGY');
    expect(extractBaseKeyGroup('custom#7')).toBe('custom');
  });

  it('matches competing base key compatibility semantics', () => {
    // Same group never competes
    expect(isCompetingBaseKey('ind:MANUFACTURING#1', 'ind:MANUFACTURING#2')).toBe(false);
    expect(isCompetingBaseKey('hybrid:MANUFACTURING#1', 'hybrid:MANUFACTURING#2')).toBe(false);
    expect(isCompetingBaseKey('ext:FEO#1', 'ext:FEO#2')).toBe(false);

    // Hybrid competes with same-industry split, attached extraction, and extraction groups
    expect(isCompetingBaseKey('hybrid:MANUFACTURING#1', 'ind:MANUFACTURING#1')).toBe(true);
    expect(
      isCompetingBaseKey('hybrid:MANUFACTURING#1', 'ind:RESOURCE_EXTRACTION:MANUFACTURING#1'),
    ).toBe(true);
    expect(isCompetingBaseKey('hybrid:MANUFACTURING#1', 'ext:FEO#1')).toBe(true);
    expect(isCompetingBaseKey('hybrid:MANUFACTURING#1', 'ext:RESOURCE_EXTRACTION#1')).toBe(true);
    // Symmetric
    expect(isCompetingBaseKey('ind:MANUFACTURING#1', 'hybrid:MANUFACTURING#1')).toBe(true);
    expect(isCompetingBaseKey('ext:FEO#1', 'hybrid:MANUFACTURING#1')).toBe(true);

    // Hybrid does NOT compete with unrelated processing industries
    expect(isCompetingBaseKey('hybrid:MANUFACTURING#1', 'ind:ELECTRONICS#1')).toBe(false);
    expect(
      isCompetingBaseKey('hybrid:MANUFACTURING#1', 'ind:RESOURCE_EXTRACTION:ELECTRONICS#1'),
    ).toBe(false);

    // Merged extraction competes with single-resource extraction & attached extraction
    expect(isCompetingBaseKey('ext:RESOURCE_EXTRACTION#1', 'ext:FEO#1')).toBe(true);
    expect(
      isCompetingBaseKey('ext:RESOURCE_EXTRACTION#1', 'ind:RESOURCE_EXTRACTION:MANUFACTURING#1'),
    ).toBe(true);
    expect(isCompetingBaseKey('ext:FEO#1', 'ind:RESOURCE_EXTRACTION:MANUFACTURING#1')).toBe(true);

    // Distinct single-resource extractions do NOT compete with each other
    expect(isCompetingBaseKey('ext:FEO#1', 'ext:H2O#1')).toBe(false);

    // Distinct processing industries do NOT compete with each other
    expect(isCompetingBaseKey('ind:MANUFACTURING#1', 'ind:ELECTRONICS#1')).toBe(false);

    // Invalid keys never compete
    expect(isCompetingBaseKey('invalid', 'ind:MANUFACTURING#1')).toBe(false);
  });
});
