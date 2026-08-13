import { AsyncLocalStorage } from "node:async_hooks";

const validationExecutionStorage = new AsyncLocalStorage();

function validationBudgetError(context = null) {
  const error = new Error("AUTO Validation exceeded its wall-clock time budget and was stopped.");
  error.statusCode = 504;
  error.code = "REPOSITORY_VALIDATION_TIME_BUDGET_EXCEEDED";
  error.details = {
    profile: context?.profile ?? "fast-validation-only",
    phase: context?.phase ?? null,
    budgetMs: Number(context?.budgetMs ?? 0) || null,
    deadlineAtMs: Number(context?.deadlineAtMs ?? 0) || null,
  };
  return error;
}

function safeInteger(value, fallback, min, max) {
  const numeric = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

export function fastValidationTotalBudgetMs() {
  return safeInteger(
    process.env.REPOSITORY_FAST_VALIDATION_TOTAL_BUDGET_MS,
    300_000,
    60_000,
    600_000,
  );
}

export function fastValidationBaselineBudgetMs() {
  return safeInteger(
    process.env.REPOSITORY_FAST_VALIDATION_BASELINE_BUDGET_MS,
    150_000,
    30_000,
    300_000,
  );
}

export function createFastValidationExecutionContext(extra = {}) {
  const startedAtMs = Date.now();
  const budgetMs = fastValidationTotalBudgetMs();
  const abortController = new AbortController();
  return {
    profile: "fast-validation-only",
    startedAtMs,
    budgetMs,
    deadlineAtMs: startedAtMs + budgetMs,
    abortController,
    signal: abortController.signal,
    ...extra,
  };
}

export async function withValidationExecutionContext(context, callback) {
  const supplied = { ...(context ?? {}) };
  const abortController = supplied.abortController instanceof AbortController
    ? supplied.abortController
    : new AbortController();
  const activeContext = {
    ...supplied,
    abortController,
    signal: abortController.signal,
  };

  const deadline = Number(activeContext.deadlineAtMs ?? 0);
  if (!(Number.isFinite(deadline) && deadline > 0)) {
    return validationExecutionStorage.run(activeContext, callback);
  }

  const remaining = Math.max(0, deadline - Date.now());
  let timer = null;
  let rejectDeadline = null;
  const deadlinePromise = new Promise((_, reject) => {
    rejectDeadline = reject;
    timer = setTimeout(() => {
      const error = validationBudgetError(activeContext);
      try { abortController.abort(error); } catch { /* noop */ }
      reject(error);
    }, remaining);
  });

  if (remaining <= 0) {
    const error = validationBudgetError(activeContext);
    try { abortController.abort(error); } catch { /* noop */ }
    rejectDeadline?.(error);
  }

  try {
    return await validationExecutionStorage.run(
      activeContext,
      () => Promise.race([Promise.resolve().then(callback), deadlinePromise]),
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function currentValidationExecutionContext() {
  return validationExecutionStorage.getStore() ?? null;
}

export function fastValidationOnlyActive() {
  return currentValidationExecutionContext()?.profile === "fast-validation-only";
}

export function validationAbortSignal() {
  return currentValidationExecutionContext()?.signal ?? null;
}

export function validationDeadlineAtMs() {
  const deadline = Number(currentValidationExecutionContext()?.deadlineAtMs ?? 0);
  return Number.isFinite(deadline) && deadline > 0 ? deadline : null;
}

export function validationRemainingBudgetMs() {
  const deadline = validationDeadlineAtMs();
  if (!deadline) return null;
  return Math.max(0, deadline - Date.now());
}

export function clampTimeoutToValidationBudget(timeoutMs, { minimumMs = 1_000 } = {}) {
  const requested = Math.max(1, Number(timeoutMs) || 1);
  if (!fastValidationOnlyActive()) return requested;
  const remaining = validationRemainingBudgetMs();
  if (remaining == null) return requested;
  // Never allow a single child operation to outlive the request/phase wall-clock
  // budget. The tiny minimum lets existing process wrappers terminate cleanly
  // and capture timeout evidence instead of hanging after the request deadline.
  return Math.max(1, Math.min(requested, Math.max(minimumMs, remaining)));
}

export function validationBudgetExpired() {
  const remaining = validationRemainingBudgetMs();
  return remaining != null && remaining <= 0;
}

export function withValidationPhaseBudget({ maxMs, phase }, callback) {
  const parent = currentValidationExecutionContext();
  if (!parent || parent.profile !== "fast-validation-only") return callback();

  const now = Date.now();
  const parentDeadline = Number(parent.deadlineAtMs ?? 0) || (now + fastValidationTotalBudgetMs());
  const requested = Math.max(1_000, Number(maxMs) || 1_000);
  const phaseDeadline = Math.min(parentDeadline, now + requested);

  return validationExecutionStorage.run({
    ...parent,
    phase: String(phase ?? "validation-phase"),
    phaseStartedAtMs: now,
    deadlineAtMs: phaseDeadline,
  }, callback);
}

export function fastValidationExecutionContextForTesting() {
  const context = currentValidationExecutionContext();
  return context ? { ...context, remainingMs: validationRemainingBudgetMs() } : null;
}
