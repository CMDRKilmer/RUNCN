export { targetBuildingsOfBase } from './domain/evaluator';
export type { TargetBuildingCount } from './domain/types';
export {
  calcRetrofitNetMaterialCost,
  computeBaseRetrofitPlan,
  getChangedRetrofitBuildings,
  normalizeExistingSite,
  summarizeRetrofitPlans,
} from './solver/retrofit';
