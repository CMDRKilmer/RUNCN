import { describe, expect, it } from 'vitest';
import { getEffectiveActiveOrderCount, isAutoCyclingProduction } from '@src/core/production';

function makeLine(
  capacity: number,
  orders: Partial<PrunApi.ProductionOrder>[],
): PrunApi.ProductionLine {
  return {
    capacity,
    orders: orders.map(order => ({
      started: null,
      halted: false,
      recurring: true,
      ...order,
    })),
  } as unknown as PrunApi.ProductionLine;
}

describe('core/production auto cycling', () => {
  it('treats a line of recurring, non-halted orders as operating at capacity', () => {
    const line = makeLine(8, [{ started: { timestamp: 1 } }, { started: null }]);
    expect(isAutoCyclingProduction(line)).toBe(true);
    expect(getEffectiveActiveOrderCount(line)).toBe(8);
  });

  it('keeps the real active count when an order is halted', () => {
    const line = makeLine(8, [
      { started: { timestamp: 1 } },
      { started: { timestamp: 1 }, halted: true },
    ]);
    expect(isAutoCyclingProduction(line)).toBe(false);
    expect(getEffectiveActiveOrderCount(line)).toBe(1);
  });

  it('keeps the real active count when the line mixes recurring and one-off orders', () => {
    const line = makeLine(8, [{ started: { timestamp: 1 } }, { started: null, recurring: false }]);
    expect(isAutoCyclingProduction(line)).toBe(false);
    expect(getEffectiveActiveOrderCount(line)).toBe(1);
  });
});
