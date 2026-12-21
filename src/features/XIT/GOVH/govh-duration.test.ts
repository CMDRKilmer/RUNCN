import { describe, expect, it } from 'vitest';
import { parseDurationText, parseIntervalText } from '@src/features/XIT/GOVH/govh-duration';

describe('GOVH POPID duration parsing', () => {
  it('parses Chinese, English, and abbreviated countdowns', () => {
    expect(parseDurationText('1天 10小时内')).toBeCloseTo(34 / 24);
    expect(parseDurationText('1 day 10 hours')).toBeCloseTo(34 / 24);
    expect(parseDurationText('1d 10h')).toBeCloseTo(34 / 24);
    expect(parseDurationText('30m')).toBeCloseTo(30 / 1440);
  });

  it('rejects text without a time unit instead of returning zero', () => {
    expect(parseDurationText('50/50')).toBeUndefined();
    expect(parseDurationText('')).toBeUndefined();
  });

  it('parses interval text including abbreviated English', () => {
    expect(parseIntervalText('每5天')).toBe(5);
    expect(parseIntervalText('every 5 days')).toBe(5);
    expect(parseIntervalText('every 5d')).toBe(5);
    expect(parseIntervalText('1 day 10 hours')).toBeUndefined();
  });
});
