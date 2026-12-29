export { getMarketSellCap } from './domain/economics';
export {
  calcBasesAddedPermits,
  calcChainEfficiencyBreakdown,
  collectBuildingWorkforceCogcs,
  enumerateExpertSplits,
  isCorporateHqPlanet,
  resolveConfigAddedPermits,
  resolvePlanetBaseCogc,
  resolveSiteCorporateHq,
} from './domain/efficiency';
export { computeGroupRecipeRatios } from './solver/queue-quantizer';
export {
  benchmarkSingleRecipe,
  createPackerContext,
  packAndFillSingleBase,
  withAddedPermits,
  type PackerContext,
  type PackingTask,
} from './solver/base-packer';
export { packGroupIntoBases, type PackGroupOptions } from './solver/group-packer';
export {
  adaptBaseToExistingRetrofitSite,
  applyManualBaseEdit,
  hasManualBaseEdit,
  isBaseVerticalLineProduction,
  pruneCoveredProductionLines,
  stripCoveredTerminalTargets,
} from './solver/manual-edits';
