// Transition shim: re-exports from domain/, solver/, and state/ during Phase 3b migration.
export { targetBuildingsOfBase } from './domain/evaluator';
export type { TargetBuildingCount } from './domain/types';
export {
  buildIndexedPlanetPool,
  buildManualPlanetCandidate,
  estimateResourceFactor,
  evaluateBaseOnPlanet,
  getPlanetActiveCogcIndustries,
  getPlanetActiveCogcProgramTypes,
  getPlanetEnvTags,
  isFertilePlanet,
  isNormalPlanetEnv,
  pickRecommendedAgriculturePlanet,
  planetToSyntheticEnv,
  type CachedPlanetMeta,
  type IndexedPlanetPool,
} from './solver/planet-pool';
export { createPlanetConstraints } from './solver/planet-matcher';
export {
  planChainWithPlanets,
  recommendChainPlanets,
  type PlanChainWithPlanetsParams,
} from './solver/pipeline';
export { buildBasePlanForExport } from './state/export';
