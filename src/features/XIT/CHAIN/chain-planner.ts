// Transition shim: re-exports from domain/ and solver/ during Phase 3b migration.
export { calcNetFlowProfits } from './domain/economics';
export { planIndustrialChain, type PlanIndustrialChainParams } from './solver/pipeline';
