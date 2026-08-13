const OBJECTIVE_KINDS = new Set([
  "test",
  "build",
  "compile",
  "typecheck",
  "syntax",
  "static",
]);

export const VALIDATION_LADDER = Object.freeze([
  "real-tests",
  "build",
  "compile-or-typecheck",
  "syntax-or-static",
]);

export function normalisePlanObjectiveKind(plan = {}) {
  const explicit = String(plan?.objectiveKind ?? "").trim().toLowerCase();
  if (OBJECTIVE_KINDS.has(explicit)) return explicit;

  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (steps.some((step) => String(step?.phase ?? "").toLowerCase() === "test")) return "test";
  // Backward compatibility for persisted plans created before objectiveKind was
  // recorded. Their final non-test objective was already represented by a
  // phase='static' step.
  if (steps.some((step) => String(step?.phase ?? "").toLowerCase() === "static")) return "static";
  return null;
}

export function validatePlanObjectiveShape(plan = {}) {
  const objectiveKind = normalisePlanObjectiveKind(plan);
  if (!objectiveKind) {
    return { valid: false, objectiveKind: null, reason: "Adaptive plan must declare or imply one final validation objective." };
  }

  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const hasTestPhase = steps.some((step) => String(step?.phase ?? "").toLowerCase() === "test");
  const hasStaticPhase = steps.some((step) => String(step?.phase ?? "").toLowerCase() === "static");

  if (objectiveKind === "test" && !hasTestPhase) {
    return { valid: false, objectiveKind, reason: "objectiveKind='test' requires a final test step." };
  }
  if (objectiveKind !== "test" && (!hasStaticPhase || hasTestPhase)) {
    return {
      valid: false,
      objectiveKind,
      reason: "Non-test objectives must terminate in a static validation step and must not contain a test step.",
    };
  }
  return { valid: true, objectiveKind, reason: null };
}

export function planNeedsDependencyPreparation(plan = {}) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  return plan?.useStandardBootstrap === true || steps.some((step) => step?.phase === "prepare");
}

export function buildObjectivePlannerHints(testHints = []) {
  return (Array.isArray(testHints) ? testHints : []).slice(0, 12).map((hint) => ({
    id: hint?.id ?? null,
    ecosystem: hint?.ecosystem ?? null,
    projectPath: hint?.projectPath ?? ".",
    label: hint?.label ?? null,
    commands: (hint?.steps ?? []).map((step) => ({
      command: step?.command ?? null,
      args: step?.args ?? [],
    })),
    dependencyPreparationRequired: hint?.dependencyPreparationRequired !== false,
  }));
}

export function shouldUseCapabilityFirstStatic({ forceAiPrimary = false, staticPlan = null } = {}) {
  return forceAiPrimary !== true && staticPlan?.detected === true;
}
