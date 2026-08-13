import {
  discoverRepositoryStaticValidationPlan,
  executeRepositoryStaticValidation,
} from "../repositoryStaticValidationService.js";
import {
  buildObjectivePlannerHints,
  shouldUseCapabilityFirstStatic,
  VALIDATION_LADDER,
} from "../repositoryEnvironment/environmentPlanPolicy.js";

import {
  createTestError,
  repositoryBackedRuntimeRequirement,
  staticExecutableCheckCount,
  staticRecoveryDeterministicPlan,
  staticValidatorNeedsAdaptiveRecovery,
} from "./validationPolicy.js";
import {
  buildBaselineObjectiveContract,
  isPostRepairTestDiscoveryRegression,
  reconcileBaselineProvenSilentSuccess,
} from "./objectiveContract.js";
import { discoverTasks } from "./deterministicPlanDiscovery.js";
import {
  adaptiveEnvironmentFailure,
  applyDynamicExecutionInterpretation,
  executeTask,
  taskNeedsAdaptiveRecovery,
  tryPackageCacheHydrationRecovery,
} from "./taskExecution.js";
import {
  adaptiveAttemptProducedExecutableEvidence,
  tryAdaptiveRecovery,
} from "./adaptiveRecovery.js";

export async function executeValidationObjective({
  repositoryId,
  analysisId,
  stage,
  metadata,
  repositoryRoot,
  existing,
  dependencyPreparation,
  aiExecutionMode,
  forceAiPrimary,
  initialStaticPlan,
  initialTestHints = [],
  testSuiteIntegrity,
}) {
  const discovered = forceAiPrimary
    ? []
    : await discoverTasks({ metadata, repositoryRoot });

  let tasks = [];
  let evidenceType = "tests";
  const adaptiveEvents = [];
  const baselineAdaptivePlans = new Map(
    (existing.baseline?.tasks ?? [])
      .map((task) => task?.adaptiveExecution?.plan)
      .filter((plan) => plan?.outcome === "execute")
      .map((plan) => [`${plan.ecosystem}:${plan.projectPath ?? "."}`, plan]),
  );
  const baselineAdaptivePlanFor = (ecosystem, projectPath = ".") => {
    const exact = baselineAdaptivePlans.get(`${ecosystem}:${projectPath}`);
    if (exact) return exact;
    // AI may describe an ecosystem more specifically than deterministic
    // discovery (for example `python-uv` versus `python`). Project path is a
    // stronger reproducibility key than the descriptive ecosystem label.
    return [...baselineAdaptivePlans.values()].find((plan) => (plan?.projectPath ?? ".") === projectPath) ?? null;
  };

  if (discovered.length > 0) {
    for (const task of discovered) {
      const reusablePlan = stage === "post-repair"
        ? baselineAdaptivePlanFor(task.ecosystem, task.projectPath ?? ".")
        : null;
      const baselineObjectiveContract = stage === "post-repair"
        ? buildBaselineObjectiveContract(existing.baseline, task)
        : null;
      const deterministicPlan = {
        id: task.id,
        ecosystem: task.ecosystem,
        projectPath: task.projectPath ?? ".",
        label: task.label,
        commands: (task.steps ?? []).map((step) => ({ command: step.command, args: step.args ?? [] })),
        dependencyPreparation: {
          status: dependencyPreparation?.status ?? null,
          summary: dependencyPreparation?.summary ?? null,
        },
        baselineObjectiveContract,
      };

      // In the default `always` mode Gemini is not merely a last-resort parser.
      // It independently reads repository evidence and produces the Docker
      // execution plan before a framework-specific task is trusted. The
      // deterministic task remains a hint/fallback, so an unseen repository can
      // correct project root, runtime, image, package manager or runner at run
      // time without a backend source-code change.
      if (forceAiPrimary) {
        const aiPrimary = await tryAdaptiveRecovery({
          repositoryId,
          analysisId,
          repositoryRoot,
          metadata,
          task: {
            id: `ai-orchestrate:${task.id}`,
            ecosystem: task.ecosystem,
            projectPath: task.projectPath ?? ".",
            successful: false,
            failureKind: null,
            runnerError: null,
            stdout: "",
            stderr: "",
          },
          mode: stage === "post-repair" ? "orchestrate-post-repair-tests" : "orchestrate-baseline-tests",
          reusablePlan,
          deterministicPlan,
          failure: null,
        });
        if (aiPrimary) adaptiveEvents.push(aiPrimary.adaptiveExecution);
        if (aiPrimary?.successful) {
          tasks.push(aiPrimary);
          continue;
        }
      }

      let result = await executeTask(task);
      result = await applyDynamicExecutionInterpretation({
        repositoryId,
        analysisId,
        stage: stage,
        metadata,
        result,
      });

      // A repository-owned harness may be silent on success. Before declaring
      // that baseline tests disappeared, reconcile against stronger immutable
      // evidence: same objective, byte-identical tests and a clean exit.
      if (stage === "post-repair") {
        result = reconcileBaselineProvenSilentSuccess({
          baseline: existing.baseline,
          task,
          result,
          testSuiteIntegrity,
        });
      }

      if (
        stage === "post-repair" &&
        isPostRepairTestDiscoveryRegression({ baseline: existing.baseline, task, result })
      ) {
        result.baselineObjectiveContract = baselineObjectiveContract;
        result.failureKind = "test-discovery-regression";
        result.executionState = "baseline-tests-disappeared-after-repair";
        result.runnerError = {
          kind: "test-discovery-regression",
          message: baselineObjectiveContract?.expectedTotalTests
            ? `The immutable baseline executed ${baselineObjectiveContract.expectedTotalTests} test(s), but the post-repair run discovered none. The backend will attempt repository-evidence-backed recovery without changing tests.`
            : "The immutable baseline executed a real test suite, but the post-repair run discovered none. The backend will attempt repository-evidence-backed recovery without changing tests.",
          command: result.commands?.at(-1)?.command ?? null,
          exitCode: result.commands?.at(-1)?.exitCode ?? null,
          timedOut: Boolean(result.commands?.at(-1)?.timedOut),
          environment: result.executionEnvironment ?? null,
          dockerImage: result.dockerImage ?? null,
        };
      }

      if (aiExecutionMode !== "off" && taskNeedsAdaptiveRecovery(result)) {
        // Package-cache hydration is useful for environment/package failures,
        // but a baseline-proven test-discovery regression requires objective
        // recovery even when the command itself exited 0. Do not overwrite the
        // regression evidence with a package-cache attempt unless the current
        // result is actually an environment failure.
        if (result?.failureKind !== "test-discovery-regression" && adaptiveEnvironmentFailure(result)) {
          const cacheRecovery = await tryPackageCacheHydrationRecovery({
            repositoryId,
            analysisId,
            stage: stage,
            metadata,
            task,
            interpretedResult: result,
          });
          if (cacheRecovery) {
            if (!adaptiveEnvironmentFailure(cacheRecovery)) {
              cacheRecovery.recoveredFrom = {
                id: result.id,
                failureKind: result.failureKind,
                runnerError: result.runnerError,
                recovery: "package-cache-hydration",
              };
              tasks.push(cacheRecovery);
              continue;
            }
            result = cacheRecovery;
          }
        }

        const adaptive = await tryAdaptiveRecovery({
          repositoryId,
          analysisId,
          repositoryRoot,
          metadata,
          task: result,
          mode: result?.failureKind === "test-discovery-regression"
            ? "recover-test-discovery-regression"
            : "recover-tests",
          reusablePlan: forceAiPrimary ? null : reusablePlan,
          deterministicPlan,
          failure: result?.failureKind === "test-discovery-regression"
            ? {
                ...result,
                baselineObjectiveContract,
                recoveryGoal: "Re-establish the same real test objective proven by the immutable baseline. Do not modify tests or weaken the objective.",
              }
            : undefined,
        });
        if (adaptive) {
          adaptiveEvents.push(adaptive.adaptiveExecution);
          if (adaptive.successful) {
            adaptive.recoveredFrom = {
              id: result.id,
              failureKind: result.failureKind,
              runnerError: result.runnerError,
            };
            tasks.push(adaptive);
            continue;
          }
          result.adaptiveExecution = adaptive.adaptiveExecution;
        }
      }
      tasks.push(result);
    }
  } else {
    // Capability-first compatibility path. In the default AI-first mode this
    // branch is deliberately skipped so a weak syntax validator cannot preempt
    // a stronger repository-declared build/compile objective. Deterministic
    // validators remain available when capability-first mode is explicitly on.
    let capabilityStatic = null;
    let capabilityExecutableChecks = 0;
    if (shouldUseCapabilityFirstStatic({ forceAiPrimary, staticPlan: initialStaticPlan })) {
      capabilityStatic = await executeRepositoryStaticValidation({
        repositoryId,
        metadata,
        repositoryRoot,
        runtimePolicy: "evidence-or-syntax-compatible",
      });

      // A repository can expose several independent static capabilities. One
      // cheap structural check may succeed while a stronger compile/build
      // validator remains unavailable because its runtime/toolchain cannot yet
      // be justified. Do not let the weaker successful check hide the stronger
      // unresolved objective. Recover each unavailable validator from repository
      // evidence through the universal adaptive planner. This is deliberately
      // ecosystem-agnostic: there are no repository names, language versions or
      // framework-specific recovery branches here.
      if (aiExecutionMode !== "off" && Array.isArray(capabilityStatic.tasks)) {
        const recoveredStaticTasks = [];
        for (const staticTask of capabilityStatic.tasks) {
          if (!staticValidatorNeedsAdaptiveRecovery(staticTask)) {
            recoveredStaticTasks.push(staticTask);
            continue;
          }

          const reusablePlan = stage === "post-repair"
            ? baselineAdaptivePlanFor(staticTask.ecosystem, staticTask.projectPath ?? ".")
            : null;
          const deterministicStaticPlan = staticRecoveryDeterministicPlan({
            task: staticTask,
            dependencyPreparation,
          });
          const adaptive = await tryAdaptiveRecovery({
            repositoryId,
            analysisId,
            repositoryRoot,
            metadata,
            task: staticTask,
            mode: stage === "post-repair"
              ? "recover-post-repair-static-validator"
              : "recover-baseline-static-validator",
            reusablePlan,
            deterministicPlan: deterministicStaticPlan,
            failure: {
              ...staticTask,
              runtimeRequirement: repositoryBackedRuntimeRequirement(staticTask.runtimeRequirement),
              recoveryGoal: "Execute the same static/compile/build objective in an isolated environment selected only from repository evidence. Do not assume a backend default runtime; infer a compatible toolchain or leave the objective unresolved.",
            },
          });

          if (adaptive) adaptiveEvents.push(adaptive.adaptiveExecution);
          const adaptiveProducedStaticEvidence = Boolean(
            adaptive?.evidenceType === "static-validation" &&
            adaptive?.toolchainUnavailable !== true &&
            Number(adaptive?.validationCounts?.total ?? 0) > 0
          );

          if (adaptiveProducedStaticEvidence) {
            adaptive.recoveredFrom = {
              id: staticTask.id,
              failureKind: staticTask.failureKind,
              recovery: "repository-evidence-backed-static-toolchain",
            };
            recoveredStaticTasks.push(adaptive);
          } else {
            if (adaptive?.adaptiveExecution) staticTask.adaptiveExecution = adaptive.adaptiveExecution;
            recoveredStaticTasks.push(staticTask);
          }
        }
        capabilityStatic.tasks = recoveredStaticTasks;
      }

      capabilityExecutableChecks = staticExecutableCheckCount(capabilityStatic.tasks);
      if (capabilityExecutableChecks > 0) {
        tasks = capabilityStatic.tasks;
        evidenceType = "static-validation";
      }
    }

    if (tasks.length === 0) {
      const reusablePlan = stage === "post-repair"
        ? [...baselineAdaptivePlans.values()][0] ?? null
        : null;
      const adaptive = aiExecutionMode === "off" ? null : await tryAdaptiveRecovery({
        repositoryId,
        analysisId,
        repositoryRoot,
        metadata,
        task: {
          id: "adaptive-discovery",
          ecosystem: reusablePlan?.ecosystem ?? metadata?.projectDetection?.primaryProjectType ?? "generic",
          projectPath: reusablePlan?.projectPath ?? ".",
          successful: false,
          failureKind: "no-deterministic-test-runner",
          runnerError: {
            kind: "no-deterministic-test-runner",
            message: "No directly executable real-test/static capability completed. The AI repository planner may now recover an unknown runner, build command or environment from repository evidence.",
          },
          stdout: "",
          stderr: "",
        },
        mode: stage === "post-repair" ? "orchestrate-post-repair-objective-validation" : "orchestrate-baseline-objective-validation",
        reusablePlan,
        deterministicPlan: {
          testsDetected: Array.isArray(initialTestHints) && initialTestHints.length > 0,
          testHints: buildObjectivePlannerHints(initialTestHints),
          staticValidation: initialStaticPlan,
          objectivePolicy: {
            ladder: VALIDATION_LADDER,
            testsAreMandatoryOnlyWhenRealSuiteIsProven: true,
            doNotInventTests: true,
          },
          dependencyPreparation: {
            status: dependencyPreparation?.status ?? null,
            summary: dependencyPreparation?.summary ?? null,
            executionOwner: forceAiPrimary ? "adaptive-docker-plan" : (dependencyPreparation?.executionMode ?? null),
          },
        },
        failure: null,
      });

      if (adaptive) adaptiveEvents.push(adaptive.adaptiveExecution);
      if (adaptive?.evidenceType === "static-validation") {
        const adaptiveExecutableChecks = Number(adaptive?.validationCounts?.total ?? 0);
        const preferCapabilities = Boolean(
          capabilityStatic && (
            capabilityExecutableChecks > adaptiveExecutableChecks ||
            (adaptive?.toolchainUnavailable === true && capabilityExecutableChecks > 0)
          )
        );
        tasks = preferCapabilities ? capabilityStatic.tasks : [adaptive];
        evidenceType = "static-validation";
      } else if (adaptive?.successful) {
        tasks = [adaptive];
        evidenceType = "tests";
      } else if (adaptiveAttemptProducedExecutableEvidence(adaptive)) {
        tasks = [adaptive];
        evidenceType = adaptive?.evidenceType ?? "tests";
      } else {
        const fallbackStaticPlan = initialStaticPlan ?? await discoverRepositoryStaticValidationPlan({ repositoryId, metadata, repositoryRoot });
        if (fallbackStaticPlan?.detected) {
          evidenceType = "static-validation";
          const staticResult = capabilityStatic ?? await executeRepositoryStaticValidation({
            repositoryId,
            metadata,
            repositoryRoot,
            runtimePolicy: "evidence-or-syntax-compatible",
          });
          tasks = staticResult.tasks;
        } else {
          throw createTestError(
            "The repository could not be converted into a safe executable test/build/static plan. Capability-first execution and AI recovery were unable to produce objective evidence.",
            409,
            "REPOSITORY_OBJECTIVE_EVIDENCE_UNRESOLVED",
            {
              adaptiveAttempted: Boolean(adaptive),
              adaptiveExecution: adaptive?.adaptiveExecution ?? null,
              aiExecutionMode,
              detectedProjectTypes: metadata?.projectDetection?.detectedProjectTypes ?? [],
              detectedLanguages: metadata?.projectDetection?.detectedLanguages ?? [],
              note: "This is an unresolved environment capability, not a source-code failure. Private credentials, proprietary SDKs, unavailable hardware/services or unsupported container requirements may legitimately remain unresolved.",
            },
          );
        }
      }
    }
  }
  // Final generic reconciliation pass. Individual execution branches (deterministic,
  // AI-primary and adaptive recovery) can all produce the same semantic
  // post-repair objective. Reconcile once more at the convergence point so a
  // branch cannot bypass immutable-baseline silent-runner evidence. No
  // repository, language, framework, command or test count is encoded here.
  if (stage === "post-repair" && evidenceType === "tests" && Array.isArray(tasks)) {
    tasks = tasks.map((resultTask) => reconcileBaselineProvenSilentSuccess({
      baseline: existing.baseline,
      task: resultTask,
      result: resultTask,
      testSuiteIntegrity,
    }));
  }
  return { tasks, evidenceType, adaptiveEvents };
}
