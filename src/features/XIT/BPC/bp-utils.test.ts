import { describe, expect, it } from 'vitest';
import {
  buildBpcActPackageName,
  diffBlueprintNeeds,
  getBpcEmptyMessage,
  sanitizeBpcAsciiName,
} from '@src/features/XIT/BPC/bp-utils';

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

  it('returns empty when either blueprint is undefined', () => {
    expect(diffBlueprintNeeds(undefined, blueprint([['A', 30]]))).toEqual([]);
    expect(diffBlueprintNeeds(blueprint([['A', 30]]), undefined)).toEqual([]);
    expect(diffBlueprintNeeds(undefined, undefined)).toEqual([]);
  });

  it('aggregates duplicate tickers and handles empty blueprints', () => {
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

  it('ignores negative and non-finite quantities', () => {
    expect(diffBlueprintNeeds(blueprint([['OLD', -5]]), blueprint([['NEW', 10]]))).toEqual([
      {
        ticker: 'NEW',
        name: 'NEW',
        originAmount: 0,
        targetAmount: 10,
        amount: 10,
      },
    ]);
    expect(diffBlueprintNeeds(blueprint([['A', -5]]), blueprint([['A', 10]]))).toEqual([
      {
        ticker: 'A',
        name: 'A',
        originAmount: 0,
        targetAmount: 10,
        amount: 10,
      },
    ]);
    expect(diffBlueprintNeeds(blueprint([['A', 10]]), blueprint([['A', -5]]))).toEqual([]);
    expect(diffBlueprintNeeds(blueprint([['A', Number.NaN]]), blueprint([['A', 10]]))).toEqual([]);
    expect(
      diffBlueprintNeeds(blueprint([['A', Number.POSITIVE_INFINITY]]), blueprint([['A', 10]])),
    ).toEqual([]);
    expect(diffBlueprintNeeds(blueprint([['A', 10]]), blueprint([['A', Number.NaN]]))).toEqual([]);
    expect(
      diffBlueprintNeeds(blueprint([['A', 10]]), blueprint([['A', Number.POSITIVE_INFINITY]])),
    ).toEqual([]);
  });
});

describe('XIT/BPC getBpcEmptyMessage', () => {
  it('distinguishes upgrade empty-diff reasons', () => {
    const base = {
      isUpgrade: true,
      needsCount: 0,
      allCoveredByInventory: false,
      transferToShip: false,
      shipsFetched: true,
      hasShips: true,
      hasSelectedShip: true,
      hasOriginBlueprint: true,
      hasTargetBlueprint: true,
      sameBlueprint: false,
    };

    expect(getBpcEmptyMessage({ ...base, shipsFetched: false, hasShips: false })).toBe(
      '舰船数据尚未加载，请稍候。',
    );
    expect(getBpcEmptyMessage({ ...base, shipsFetched: false, hasShips: true })).toBe(
      '新蓝图相对现有舰船没有需要补的物料。',
    );
    expect(getBpcEmptyMessage({ ...base, hasShips: false })).toBe('当前没有可用舰船。');
    expect(getBpcEmptyMessage({ ...base, hasSelectedShip: false })).toBe('请先选择现有舰船。');
    expect(getBpcEmptyMessage({ ...base, hasOriginBlueprint: false })).toBe(
      '无法读取现有舰船当前蓝图的物料清单，暂不能计算升级差额。',
    );
    expect(getBpcEmptyMessage({ ...base, hasTargetBlueprint: false })).toBe('请先选择新蓝图。');
    expect(getBpcEmptyMessage({ ...base, sameBlueprint: true })).toBe(
      '现有舰船与新蓝图没有需要补的物料（物料清单一致）。',
    );
    expect(getBpcEmptyMessage(base)).toBe('新蓝图相对现有舰船没有需要补的物料。');
  });

  it('handles purchase, inventory-covered, and search-empty states', () => {
    expect(
      getBpcEmptyMessage({
        isUpgrade: false,
        needsCount: 0,
        allCoveredByInventory: false,
        transferToShip: false,
      }),
    ).toBe('该蓝图暂无物料清单。');
    expect(
      getBpcEmptyMessage({
        isUpgrade: true,
        needsCount: 3,
        allCoveredByInventory: true,
        transferToShip: false,
      }),
    ).toBe('全部需补物料已由 CX 仓库满足，无需采购；勾选「转移到飞船」可生成搬运包。');
    expect(
      getBpcEmptyMessage({
        isUpgrade: true,
        needsCount: 3,
        allCoveredByInventory: true,
        transferToShip: true,
      }),
    ).toBe('全部需补物料已由 CX 仓库满足，可生成搬运包。');
    expect(
      getBpcEmptyMessage({
        isUpgrade: false,
        needsCount: 3,
        allCoveredByInventory: false,
        transferToShip: false,
      }),
    ).toBe('没有匹配的配件。');
  });
});

describe('XIT/BPC ACT package naming', () => {
  it('sanitizes names to ASCII letters, digits, hyphens, and single spaces', () => {
    expect(sanitizeBpcAsciiName('  HWS (Mk.II) & 防御!  ')).toBe('HWS Mk II');
    expect(sanitizeBpcAsciiName('纯中文名称')).toBe('');
    expect(sanitizeBpcAsciiName('BP-DHEZ-4037')).toBe('BP-DHEZ-4037');
    expect(sanitizeBpcAsciiName(undefined)).toBe('');
  });

  it('keeps purchase package names unchanged and ignores originShipRegistration', () => {
    expect(
      buildBpcActPackageName({
        blueprintNaturalId: 'BP-DHEZ-4037',
        blueprintName: 'HWS Defense Missile',
        isUpgrade: false,
        transferOnly: false,
        originShipRegistration: 'SH-001',
      }),
    ).toBe('BP-DHEZ-4037 HWS Defense Missile Buy');
    expect(
      buildBpcActPackageName({
        blueprintNaturalId: 'BP-DHEZ-4037',
        blueprintName: '中文',
        isUpgrade: false,
        transferOnly: true,
      }),
    ).toBe('BP-DHEZ-4037 Move');
    expect(
      buildBpcActPackageName({
        isUpgrade: false,
        transferOnly: false,
      }),
    ).toBe('Blueprint Buy');
  });

  it('includes sanitized originShipRegistration in Upgrade and UpgradeMove package names', () => {
    const ship1Upgrade = buildBpcActPackageName({
      blueprintNaturalId: 'BP-NEW-1',
      blueprintName: 'Hauler Mk2',
      isUpgrade: true,
      transferOnly: false,
      originShipRegistration: 'SH-001',
    });
    const ship2Upgrade = buildBpcActPackageName({
      blueprintNaturalId: 'BP-NEW-1',
      blueprintName: 'Hauler Mk2',
      isUpgrade: true,
      transferOnly: false,
      originShipRegistration: 'SH-002',
    });
    expect(ship1Upgrade).toBe('BP-NEW-1 Hauler Mk2 SH-001 Upgrade');
    expect(ship2Upgrade).toBe('BP-NEW-1 Hauler Mk2 SH-002 Upgrade');
    expect(ship1Upgrade).not.toBe(ship2Upgrade);

    expect(
      buildBpcActPackageName({
        blueprintNaturalId: 'BP-NEW-1',
        blueprintName: 'Hauler Mk2',
        isUpgrade: true,
        transferOnly: true,
        originShipRegistration: '船 / AB-12!',
      }),
    ).toBe('BP-NEW-1 Hauler Mk2 AB-12 UpgradeMove');
    expect(
      buildBpcActPackageName({
        blueprintNaturalId: 'BP-NEW-1',
        blueprintName: '中文船',
        isUpgrade: true,
        transferOnly: true,
        originShipRegistration: 'SH-009',
      }),
    ).toBe('BP-NEW-1 SH-009 UpgradeMove');
    expect(
      buildBpcActPackageName({
        blueprintNaturalId: 'BP-NEW-1',
        blueprintName: 'Hauler Mk2',
        isUpgrade: true,
        transferOnly: false,
      }),
    ).toBe('BP-NEW-1 Hauler Mk2 Upgrade');
  });
});
