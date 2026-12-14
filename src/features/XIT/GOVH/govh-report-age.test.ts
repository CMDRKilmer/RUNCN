import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  parseReportAge,
  REPORT_CYCLE_MS,
  reportCacheRemainingMs,
} from '@src/features/XIT/GOVH/govh-report-age';

describe('XIT/GOVH/govh-report-age', () => {
  // Regression 269be94f: CN and EN labels parse identically, and cache remaining time
  // uses the upper bound of the rounding interval so stale data never crosses a cycle rollover.
  it('parses CN and EN day+hour labels identically and never overestimates remaining time', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 23 }),
        (days, hours) => {
          const cn = parseReportAge(`报告#43/${days}天 ${hours}小时前`);
          const en = parseReportAge(`Report #43 / ${days}d ${hours}h ago`);
          expect(cn).toEqual(en);
          expect(cn).toBeDefined();
          const rem = reportCacheRemainingMs(cn!);
          const maxPossibleAge = (days * 24 + hours + 1) * 3_600_000;
          expect(rem).toBe(REPORT_CYCLE_MS - maxPossibleAge);
          if (days === 6 && hours === 23) {
            expect(rem).toBe(0);
          }
        },
      ),
    );
  });

  it('day-only labels use 1-day precision so day 6 refuses caching', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 6 }), days => {
        const age = parseReportAge(`报告#10/${days}天前`);
        expect(age).toBeDefined();
        expect(age!.precisionMs).toBe(24 * 3_600_000);
        if (days === 6) {
          expect(reportCacheRemainingMs(age!)).toBe(0);
        }
      }),
    );
  });

  it('returns undefined on unparseable or missing labels', () => {
    expect(parseReportAge(undefined)).toBeUndefined();
    expect(parseReportAge('刚刚')).toBeUndefined();
  });
});
