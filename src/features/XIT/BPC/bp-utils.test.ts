import { describe, expect, it } from 'vitest';
import { diffBlueprintNeeds } from '@src/features/XIT/BPC/bp-utils';

function blueprint(entries: [string, number][]): PrunApi.Blueprint {
  return {
    billOfMaterial: {
      quantities: entries.map(([ticker, amount], index) => ({
        material: { ticker, name: ticker } as PrunApi.Material,
        amount,
        index,
      })),
    },
  } as unknown as PrunApi.Blueprint;
}

describe('XIT/BPC diffBlueprintNeeds', () => {
  it('requires positive target-minus-origin differences', () => {
    const result = diffBlueprintNeeds(
      blueprint([
        ['BHP', 48],
        ['ENGINE', 1],
        ['OLD_PART', 5],
      ]),
      blueprint([
        ['BHP', 64],
        ['ENGINE', 1],
        ['NEW_PART', 7],
      ]),
    );
    expect(result).toEqual([
      {
        ticker: 'BHP',
        name: 'BHP',
        originAmount: 48,
        targetAmount: 64,
        amount: 16,
      },
      {
        ticker: 'NEW_PART',
        name: 'NEW_PART',
        originAmount: 0,
        targetAmount: 7,
        amount: 7,
      },
    ]);
  });

  it('does not credit old-only materials against new materials', () => {
    const result = diffBlueprintNeeds(blueprint([['A', 100]]), blueprint([['B', 30]]));
    expect(result.map(x => [x.ticker, x.amount])).toEqual([['B', 30]]);
  });

  it('treats lower target quantities as zero need', () => {
    const result = diffBlueprintNeeds(blueprint([['A', 100]]), blueprint([['A', 80]]));
    expect(result).toEqual([]);
  });

  it('aggregates duplicate tickers and handles an undefined blueprint', () => {
    expect(diffBlueprintNeeds(undefined, blueprint([['A', 30]]))).toMatchObject([
      { ticker: 'A', originAmount: 0, targetAmount: 30, amount: 30 },
    ]);
    expect(
      diffBlueprintNeeds(
        blueprint([
          ['A', 10],
          ['A', 5],
        ]),
        blueprint([['A', 20]]),
      ),
    ).toMatchObject([{ ticker: 'A', originAmount: 15, targetAmount: 20, amount: 5 }]);
    expect(diffBlueprintNeeds(blueprint([]), blueprint([]))).toEqual([]);
  });
});
