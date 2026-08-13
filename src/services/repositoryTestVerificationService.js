/**
 * Repository objective-validation facade.
 *
 * v4.31 keeps the public API stable while the implementation is split into
 * small components under ./repositoryValidation/. The default execution path
 * is evidence-driven and AI-planned; deterministic ecosystem recipes remain
 * isolated as an explicit compatibility fallback.
 */
export {
  buildPackageCacheHydrationInvocationForTesting,
  staticRecoveryDeterministicPlanForTesting,
  staticValidatorNeedsAdaptiveRecoveryForTesting,
} from "./repositoryValidation/validationPolicy.js";

export {
  buildBaselineObjectiveContractForTesting,
  isPostRepairTestDiscoveryRegressionForTesting,
  reconcileBaselineProvenSilentSuccessForTesting,
} from "./repositoryValidation/objectiveContract.js";

export { parseTestOutput } from "./repositoryValidation/testOutputParsers/index.js";
export { discoverRepositoryTestPlan } from "./repositoryValidation/deterministicPlanDiscovery.js";

export {
  applyExecutionInterpretationToTask,
  taskNeedsAdaptiveRecoveryForTesting,
} from "./repositoryValidation/taskExecution.js";

export {
  adaptiveAttemptProducedExecutableEvidenceForTesting,
  adaptiveTaskFromExecutionForTesting,
} from "./repositoryValidation/adaptiveRecovery.js";

export {
  baselineContainsOnlyEnvironmentFailureForTesting,
  compareTestSnapshots,
  getRepositoryTestVerification,
  invalidateRepositoryPostRepairValidation,
  restoreRepositoryTestVerification,
} from "./repositoryValidation/validationSnapshot.js";

export {
  ensureRepositoryOriginalBaseline,
  runRepositoryTests,
} from "./repositoryValidation/validationOrchestrator.js";
