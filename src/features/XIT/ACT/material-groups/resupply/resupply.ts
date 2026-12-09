import { act } from '@src/features/XIT/ACT/act-registry';
import Edit from '@src/features/XIT/ACT/material-groups/resupply/Edit.vue';
import Configure from '@src/features/XIT/ACT/material-groups/resupply/Configure.vue';
import { Config } from '@src/features/XIT/ACT/material-groups/resupply/config';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { workforcesStore } from '@src/infrastructure/prun-api/data/workforces';
import { productionStore } from '@src/infrastructure/prun-api/data/production';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { configurableValue } from '@src/features/XIT/ACT/shared-types';
import { calculatePlanetBurn, computeNeed } from '@src/core/burn';
import { fitResupplyDays } from '@src/features/XIT/FLEET/supplies-cap';
import { GreedyResupplyItem, packResupplyGreedy } from '@src/features/XIT/BURN/cargo-greedy';
import { watchWhile } from '@src/utils/watch';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';

act.addMaterialGroup<Config>({
  type: 'Resupply',
  description: data => {
    if (!data.planet || data.days === undefined) {
      return '--';
    }

    const storageLimit = data.limitToStorage === true ? '（按限仓计算）' : '';
    const cargoLimit =
      data.cargoWeight !== undefined && data.cargoVolume !== undefined ? '（按舱容填满）' : '';
    return `为 ${data.planet} 补给 ${data.days} 天的物资${storageLimit}${cargoLimit}`;
  },
  editComponent: Edit,
  configureComponent: Configure,
  needsConfigure: data => data.planet === configurableValue,
  isValidConfig: (data, config) => data.planet !== configurableValue || config.planet !== undefined,
  generateMaterialBill: async ({ data, config, log, setStatus }) => {
    if (!data.planet) {
      log.error('缺少补给星球');
    }
    if (data.days === undefined) {
      log.error('缺少补给天数');
    }

    const exclusions = data.exclusions ?? [];
    const planet = data.planet === configurableValue ? config.planet : data.planet;
    const site = sitesStore.getByPlanetNaturalIdOrName(planet);
    if (!site) {
      log.error(`${data.planet} 上没有基地`);
    }

    if (!site || data.days === undefined) {
      return undefined;
    }

    const workforce = computed(() => workforcesStore.getById(site?.siteId)?.workforces);
    const production = computed(() => productionStore.getBySiteId(site.siteId));
    if (workforce.value === undefined || production.value === undefined) {
      const name =
        getEntityNameFromAddress(site.address) ?? getEntityNaturalIdFromAddress(site.address);
      setStatus(`Loading ${name} burn data...`);
      await watchWhile(
        toRef(() => workforce.value === undefined || production.value === undefined),
      );
    }
    const stores = storagesStore.getByAddressableId(site.siteId);
    const days = typeof data.days === 'number' ? data.days : parseFloat(data.days);
    const includeInputs = data.includeInputs !== false && !data.consumablesOnly;
    const useBaseInv = data.useBaseInv ?? true;

    const planetBurn = calculatePlanetBurn(
      includeInputs ? production.value : undefined,
      workforce.value,
      useBaseInv ? stores : undefined,
    );

    function billForDays(targetDays: number) {
      const bill: Record<string, number> = {};
      for (const [ticker, matBurn] of Object.entries(planetBurn)) {
        if (exclusions.includes(ticker) || matBurn.dailyAmount >= 0) {
          continue;
        }
        if (data.consumablesOnly && matBurn.type !== 'workforce') {
          continue;
        }
        if (
          !data.consumablesOnly &&
          data.includeConsumables === false &&
          matBurn.type === 'workforce'
        ) {
          continue;
        }
        if (!data.consumablesOnly && !includeInputs && matBurn.type === 'input') {
          continue;
        }
        const need = computeNeed(matBurn, targetDays, useBaseInv);
        if (need > 0) {
          bill[ticker] = need;
        }
      }
      return bill;
    }

    const hasCargoLimit = data.cargoWeight !== undefined && data.cargoVolume !== undefined;
    const rawBill = billForDays(days);
    if ((data.limitToStorage === true || hasCargoLimit) && Object.keys(rawBill).length > 0) {
      if (!materialsStore.fetched.value) {
        log.error('材料目录数据未就绪，无法按舱容或限仓计算');
        return undefined;
      }
      for (const ticker of Object.keys(rawBill)) {
        if (materialsStore.getByTicker(ticker) === undefined) {
          log.error(`材料 ${ticker} 数据缺失，无法按舱容或限仓计算`);
          return undefined;
        }
      }
    }

    const targetDays =
      data.limitToStorage === true ? fitResupplyDays(site, days, billForDays) : days;
    if (targetDays === undefined) {
      log.error('基地仓储数据未就绪，无法按限仓计算');
      return undefined;
    }
    const bill = data.limitToStorage === true ? billForDays(targetDays) : rawBill;
    if (!hasCargoLimit) {
      return bill;
    }

    const items: GreedyResupplyItem[] = [];
    for (const [ticker, demand] of Object.entries(bill)) {
      const matBurn = planetBurn[ticker];
      const mat = materialsStore.getByTicker(ticker);
      if (mat === undefined) {
        log.error(`材料 ${ticker} 数据缺失，无法按舱容计算`);
        return undefined;
      }
      items.push({
        ticker,
        demand,
        dailyConsume: -matBurn.dailyAmount,
        inventory: useBaseInv ? matBurn.inventory : 0,
        unitWeight: mat.weight,
        unitVolume: mat.volume,
      });
    }
    const packed = packResupplyGreedy(items, {
      weight: data.cargoWeight!,
      volume: data.cargoVolume!,
    });
    if (items.length > 0 && Object.keys(packed.amounts).length === 0) {
      log.error('当前舱容上限不足以装下任何所需物料');
      return undefined;
    }
    return packed.amounts;
  },
});
