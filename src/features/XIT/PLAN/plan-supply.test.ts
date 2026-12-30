import { describe, expect, it } from 'vitest';
import {
  buildPlanSupplyActionPackage,
  calculatePlanSupply,
  combineSupplyDailyInputs,
} from './plan-supply';

const productionInputs = { DW: 1.5, RAT: 0.2, OVE: 0.01 };
const workforceInputs = { DW: 0.5, H2O: 0.1 };
const productionOutputs = { DW: 1.25, RAT: 0.05, OVE: 0.02, H2O: 0.05 };

describe('XIT/BPLAN supply', () => {
  it('keeps gross inputs per ticker for initial supply and ignores self-production', () => {
    expect(
      combineSupplyDailyInputs(
        productionInputs,
        workforceInputs,
        productionOutputs,
        'all',
        'initial',
      ),
    ).toEqual({
      DW: 2,
      H2O: 0.1,
      OVE: 0.01,
      RAT: 0.2,
    });
  });

  it('nets self-production from the selected scope in net mode', () => {
    const daily = combineSupplyDailyInputs(
      productionInputs,
      workforceInputs,
      productionOutputs,
      'all',
      'net',
    );
    expect(daily).toMatchObject({
      DW: 0.75,
      H2O: 0.05,
    });
    expect(daily.RAT).toBeCloseTo(0.15, 12);
  });

  it('drops floating-point residuals when self-production balances an input', () => {
    expect(combineSupplyDailyInputs({ DW: 0.1 + 0.2 }, {}, { DW: 0.3 }, 'all', 'net')).toEqual({});
  });

  it('rounds each ticker up once after multiplying the daily amount by days', () => {
    expect(
      calculatePlanSupply(
        productionInputs,
        workforceInputs,
        productionOutputs,
        5,
        'all',
        'initial',
      ),
    ).toEqual({
      DW: 10,
      H2O: 1,
      OVE: 1,
      RAT: 1,
    });
    expect(
      calculatePlanSupply(productionInputs, workforceInputs, productionOutputs, 5, 'all', 'net'),
    ).toEqual({
      DW: 4,
      H2O: 1,
      RAT: 1,
    });
  });

  it('removes floating-point residuals at integer supply boundaries', () => {
    expect(calculatePlanSupply({ RAT: 0.2 }, {}, { RAT: 0.05 }, 20, 'all', 'net')).toEqual({
      RAT: 3,
    });
  });

  it('supports production-only and workforce-only scopes in both modes', () => {
    expect(
      calculatePlanSupply(
        productionInputs,
        workforceInputs,
        productionOutputs,
        5,
        'production',
        'initial',
      ),
    ).toEqual({
      DW: 8,
      OVE: 1,
      RAT: 1,
    });
    expect(
      calculatePlanSupply(
        productionInputs,
        workforceInputs,
        productionOutputs,
        5,
        'workforce',
        'initial',
      ),
    ).toEqual({
      DW: 3,
      H2O: 1,
    });
    expect(
      calculatePlanSupply(
        productionInputs,
        workforceInputs,
        productionOutputs,
        5,
        'production',
        'net',
      ),
    ).toEqual({
      DW: 2,
      RAT: 1,
    });
    expect(
      calculatePlanSupply(
        productionInputs,
        workforceInputs,
        productionOutputs,
        5,
        'workforce',
        'net',
      ),
    ).toEqual({
      H2O: 1,
    });
  });

  it('ignores non-positive or non-finite daily amounts and invalid days', () => {
    expect(
      calculatePlanSupply({ DW: 0, RAT: -1, OVE: Number.NaN }, {}, {}, 5, 'production', 'initial'),
    ).toEqual({});
    expect(
      calculatePlanSupply(
        productionInputs,
        workforceInputs,
        productionOutputs,
        0,
        'all',
        'initial',
      ),
    ).toEqual({});
    expect(
      calculatePlanSupply(
        productionInputs,
        workforceInputs,
        productionOutputs,
        Number.NaN,
        'all',
        'net',
      ),
    ).toEqual({});
  });

  it('builds an initial CX Buy + MTRA package with the initial mode', () => {
    const pkg = buildPlanSupplyActionPackage({
      packageName: 'JIHUACHUSHI VH-192c',
      amounts: { DW: 10, H2O: 1 },
      exchange: 'IC1',
      originWarehouse: 'Hortus Station Warehouse',
      useCXInv: true,
      transferMode: 'base',
      mode: 'initial',
    });
    expect(pkg.global.name).toBe('JIHUACHUSHI VH-192c');
    expect(pkg.groups).toEqual([
      { type: 'Manual', name: '初始补给', materials: { DW: 10, H2O: 1 } },
    ]);
    expect(pkg.actions).toHaveLength(2);
    expect(pkg.actions[0]).toMatchObject({
      type: 'CX Buy',
      name: '采购初始补给',
      group: '初始补给',
      exchange: 'IC1',
      useCXInv: true,
      buyPartial: false,
      allowUnfilled: false,
    });
    expect(pkg.actions[1]).toMatchObject({
      type: 'MTRA',
      group: '初始补给',
      origin: 'Hortus Station Warehouse',
      dest: 'Configure on Execution',
    });
  });

  it('labels the net package separately and can omit the MTRA step', () => {
    const pkg = buildPlanSupplyActionPackage({
      packageName: 'JIHUJING',
      amounts: { DW: 4 },
      exchange: 'IC1',
      originWarehouse: 'Hortus Station Warehouse',
      useCXInv: false,
      transferMode: 'none',
      mode: 'net',
    });
    expect(pkg.groups).toEqual([{ type: 'Manual', name: '净补给', materials: { DW: 4 } }]);
    expect(pkg.actions).toHaveLength(1);
    expect(pkg.actions[0]).toMatchObject({
      type: 'CX Buy',
      name: '采购净补给',
      group: '净补给',
      useCXInv: false,
    });
  });

  it('loads supplies onto a selected ship cargo store', () => {
    const pkg = buildPlanSupplyActionPackage({
      packageName: 'JIHUACHUSHI VH-192c',
      amounts: { DW: 10 },
      exchange: 'IC1',
      originWarehouse: 'Hortus Station Warehouse',
      useCXInv: true,
      transferMode: 'ship',
      shipDestination: 'L-C Cargo',
      mode: 'initial',
    });
    expect(pkg.actions).toHaveLength(2);
    expect(pkg.actions[1]).toMatchObject({
      type: 'MTRA',
      name: '装船到飞船',
      group: '初始补给',
      origin: 'Hortus Station Warehouse',
      dest: 'L-C Cargo',
    });
  });

  it('opens flight controls for the ship with the new base planet as destination', () => {
    const pkg = buildPlanSupplyActionPackage({
      packageName: 'JIHUACHUSHI VH-192c',
      amounts: { DW: 10 },
      exchange: 'IC1',
      originWarehouse: 'Hortus Station Warehouse',
      useCXInv: true,
      transferMode: 'ship',
      shipDestination: 'L-C Cargo',
      includeFlightControl: true,
      flightDestination: 'VH-192c',
      mode: 'initial',
    });
    expect(pkg.actions).toHaveLength(3);
    expect(pkg.actions[2]).toMatchObject({
      type: 'OPEN SFC',
      destination: 'VH-192c',
      shipSourceAction: '装船到飞船',
    });
  });
});
