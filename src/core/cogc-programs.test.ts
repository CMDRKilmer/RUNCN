import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  COGC_PROGRAM_LABELS,
  formatCogcProgramShort,
  formatPliCogcLabel,
  resolvePlanetCogcState,
} from '@src/core/cogc-programs';

describe('core/cogc-programs', () => {
  // Regressions 89ab3a42, c3326675, 52309f76: half-open [start, end) active window and ON_STRIKE priority.
  it('ON_STRIKE always resolves to on_strike regardless of programs', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e12 }), now => {
        const state = resolvePlanetCogcState(
          {
            status: 'ON_STRIKE',
            programs: [
              {
                type: 'ADVERTISING_AGRICULTURE',
                start: { timestamp: now - 1000 },
                end: { timestamp: now + 1000 },
              },
            ],
          },
          now,
        );
        expect(state).toEqual({ kind: 'on_strike' });
      }),
    );
  });

  it('ACTIVE uses half-open [start, end) window and ignores empty/null types', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1000, max: 1e12 }),
        fc.integer({ min: 1, max: 1e7 }),
        fc.constantFrom(...Object.keys(COGC_PROGRAM_LABELS)),
        (start, dur, type) => {
          const info = {
            status: 'ACTIVE',
            programs: [{ type, start: { timestamp: start }, end: { timestamp: start + dur } }],
          };
          expect(resolvePlanetCogcState(info, start - 1)).toEqual({ kind: 'inactive' });
          expect(resolvePlanetCogcState(info, start)).toEqual({
            kind: 'active',
            programType: type,
          });
          expect(resolvePlanetCogcState(info, start + dur)).toEqual({ kind: 'inactive' });
        },
      ),
    );
  });

  it('formatCogcProgramShort maps all known programs and formatPliCogcLabel wraps result', () => {
    for (const [key, label] of Object.entries(COGC_PROGRAM_LABELS)) {
      expect(formatCogcProgramShort(key)).toBe(label);
      expect(
        formatPliCogcLabel(
          {
            status: 'ACTIVE',
            programs: [{ type: key, start: { timestamp: 0 }, end: { timestamp: 10 } }],
          },
          5,
        ),
      ).toBe(`全球商业商会（${label}）`);
    }
  });
});
