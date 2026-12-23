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
    expect(parseDurationText('1m 30s')).toBeCloseTo(90 / 86400);
    expect(parseDurationText('45s')).toBeCloseTo(45 / 86400);
    expect(parseDurationText('45 sec')).toBeCloseTo(45 / 86400);
    expect(parseDurationText('45 secs')).toBeCloseTo(45 / 86400);
    expect(parseDurationText('1 second')).toBeCloseTo(1 / 86400);
    expect(parseDurationText('45 seconds')).toBeCloseTo(45 / 86400);
    expect(parseDurationText('45秒')).toBeCloseTo(45 / 86400);
    expect(parseDurationText('45秒内')).toBeCloseTo(45 / 86400);
    expect(parseDurationText('0s')).toBe(0);
    expect(parseDurationText('soon')).toBe(0);
    expect(parseDurationText('Soon')).toBe(0);
    expect(parseDurationText('即将')).toBe(0);
  });

  it('rejects text without a valid time unit instead of returning zero', () => {
    expect(parseDurationText('50/50')).toBeUndefined();
    expect(parseDurationText('')).toBeUndefined();
    expect(parseDurationText('days')).toBeUndefined();
    expect(parseDurationText('hours')).toBeUndefined();
    expect(parseDurationText('minutes')).toBeUndefined();
    expect(parseDurationText('seconds')).toBeUndefined();
    expect(parseDurationText('5 status')).toBeUndefined();
    expect(parseDurationText('1500ms')).toBeUndefined();
    expect(parseDurationText('monsoon')).toBeUndefined();
    expect(parseDurationText('sooner')).toBeUndefined();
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
    expect(
      parseCountdownFromCell(cellWithInner, () => ({ textContent: '45s (every 5d)' })),
    ).toBeCloseTo(45 / 86400);
    expect(parseCountdownFromCell(cellWithInner, () => ({ textContent: '即将（每5天）' }))).toBe(0);
    expect(
      parseCountdownFromCell(cellWithInner, () => ({ textContent: 'soon (every 5 days)' })),
    ).toBe(0);

    const cellWithoutInner = {
      textContent: '50/501天 10小时内（每5天）',
      querySelector: () => null,
    };
    expect(parseCountdownFromCell(cellWithoutInner)).toBeUndefined();
  });
});
