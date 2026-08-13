/**
 * Normalise persisted repair-validation failures before they are fed back into
 * a retry generation. Records created by an older host-dependent validator may
 * report a syntax failure even though only the host tool failed to launch.
 *
 * Current deterministic pre-write failures carry validationMode, so the
 * migration is policy/version based rather than language/framework specific.
 */
export function buildPreviousRepairFailureFeedback(previousFailure) {
  const details =
    previousFailure?.details && typeof previousFailure.details === "object"
      ? previousFailure.details
      : null;

  const staleHostValidatorFailure =
    previousFailure?.reasonCategory === "syntax-validation" &&
    details?.validationMode !== "host-independent-prewrite-safety";

  if (staleHostValidatorFailure) {
    return {
      code: "PREVIOUS_VALIDATOR_RESULT_STALE",
      message:
        "The previous attempt was rejected under an older host-dependent validation policy. Do not treat that validator result as proof that the source was syntactically invalid; repair from the current repository source and analysed issue evidence, then use the current validation pipeline.",
      reasonCategory: "validator-policy-migration",
      validator: null,
      language: previousFailure?.language ?? null,
      line: null,
      column: null,
      failureType: null,
      details: {
        stalePreviousValidation: true,
        previousCode: previousFailure?.code ?? null,
        previousReasonCategory: previousFailure?.reasonCategory ?? null,
      },
    };
  }

  return {
    code: previousFailure?.code ?? null,
    message: previousFailure?.message ?? null,
    reasonCategory: previousFailure?.reasonCategory ?? null,
    validator: previousFailure?.validator ?? null,
    language: previousFailure?.language ?? null,
    line: previousFailure?.line ?? null,
    column: previousFailure?.column ?? null,
    failureType: previousFailure?.failureType ?? null,
    details,
  };
}
