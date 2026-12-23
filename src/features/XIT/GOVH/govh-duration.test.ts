import { describe, expect, it } from 'vitest';
import {
  parseCountdownFromCell,
  parseDurationText,
  parseIntervalText,
} from '@src/features/XIT/GOVH/govh-duration';

describe('GOVH POPID duration parsing', () => {
  it('parses Chinese, English, and abbreviated countdowns', () => {
    expect(parseDurationText('1天 10小时内')).toBeCloseTo(34 / 24);
    expect(parseDurationText('1 day 10 hours')).toBeCloseTo(34 / 24);
    expect(parseDurationText('1d 10h')).toBeCloseTo(34 / 24);
    expect(parseDurationText('1d 10h 30m')).toBeCloseTo(34.5 / 24);
    expect(parseDurationText('30m')).toBeCloseTo(30 / 1440);
  });

  it('rejects text without a time unit instead of returning zero', () => {
    expect(parseDurationText('50/50')).toBeUndefined();
    expect(parseDurationText('')).toBeUndefined();
  });

  it('parses interval text including abbreviated English and rejects zero', () => {
    expect(parseIntervalText('每5天')).toBe(5);
    expect(parseIntervalText('every 5 days')).toBe(5);
    expect(parseIntervalText('every 5d')).toBe(5);
    expect(parseIntervalText('every 0d')).toBeUndefined();
    expect(parseIntervalText('每0天')).toBeUndefined();
    expect(parseIntervalText('1 day 10 hours')).toBeUndefined();
  });

  it('reads only consumptionInner when cell text includes progress counters', () => {
    const cellWithInner = {
      textContent: '50/501天 10小时内（每5天）',
      querySelector: (selector: string) =>
        selector === '[class*="consumptionInner"]'
          ? { textContent: '1天 10小时内（每5天）' }
          : null,
    };
    expect(parseCountdownFromCell(cellWithInner)).toBeCloseTo(34 / 24);
    expect(
      parseCountdownFromCell(cellWithInner, () => ({ textContent: '2d 6h (every 5d)' })),
    ).toBeCloseTo(54 / 24);

    const cellWithoutInner = {
      textContent: '50/501天 10小时内（每5天）',
      querySelector: () => null,
    };
    expect(parseCountdownFromCell(cellWithoutInner)).toBeUndefined();
  });
});
