function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/^\/+/, "").trim();
}

function uniquePaths(values) {
  return [...new Set((values ?? []).map(portable).filter(Boolean))];
}

export function canonicalRepairOutcome(result) {
  const status = String(result?.status ?? "").trim().toLowerCase();
  if (status === "applied" && result?.changed === true) return "applied";
  if (status === "rolled_back") return "rolled_back";
  if (status === "already_applied") return "already_applied";
  if (["nothing_changed", "not_applied", "no_change", "noop"].includes(status) || result?.changed === false) return "no_op";
  return "unknown";
}

/**
 * One canonical accounting contract for Repair All.
 *
 * Every candidate file must end in exactly one terminal bucket. Frontend,
 * metrics and AI re-verification can therefore consume the same persisted
 * truth instead of independently deriving "changed/applied" counts.
 */
export function reconcileRepositoryRepairState({ candidateFiles = [], files = [], failures = [] } = {}) {
  const candidatePaths = uniquePaths(candidateFiles.map((item) => item?.filePath ?? item));
  const resultByPath = new Map();
  for (const result of files ?? []) {
    const filePath = portable(result?.filePath);
    if (filePath) resultByPath.set(filePath, result);
  }
  const failureByPath = new Map();
  for (const failure of failures ?? []) {
    const filePath = portable(failure?.filePath);
    if (filePath) failureByPath.set(filePath, failure);
  }

  const allPaths = uniquePaths([
    ...candidatePaths,
    ...resultByPath.keys(),
    ...failureByPath.keys(),
  ]);
  const buckets = {
    applied: [],
    failed: [],
    rolledBack: [],
    alreadyApplied: [],
    noOp: [],
    unaccounted: [],
  };

  for (const filePath of allPaths) {
    if (failureByPath.has(filePath)) {
      buckets.failed.push(filePath);
      continue;
    }
    const result = resultByPath.get(filePath);
    const outcome = canonicalRepairOutcome(result);
    if (outcome === "applied") buckets.applied.push(filePath);
    else if (outcome === "rolled_back") buckets.rolledBack.push(filePath);
    else if (outcome === "already_applied") buckets.alreadyApplied.push(filePath);
    else if (outcome === "no_op") buckets.noOp.push(filePath);
    else buckets.unaccounted.push(filePath);
  }

  const attemptedFileCount = allPaths.length;
  const terminalCount =
    buckets.applied.length +
    buckets.failed.length +
    buckets.rolledBack.length +
    buckets.alreadyApplied.length +
    buckets.noOp.length;

  return {
    schemaVersion: "1.0",
    invariant: "attempted = applied + failed + rolledBack + alreadyApplied + noOp + unaccounted",
    candidateFileCount: candidatePaths.length,
    attemptedFileCount,
    appliedFileCount: buckets.applied.length,
    changedFileCount: buckets.applied.length,
    failedFileCount: buckets.failed.length,
    rolledBackFileCount: buckets.rolledBack.length,
    alreadyAppliedFileCount: buckets.alreadyApplied.length,
    noOpFileCount: buckets.noOp.length,
    unaccountedFileCount: buckets.unaccounted.length,
    terminalFileCount: terminalCount,
    consistent: attemptedFileCount === terminalCount && buckets.unaccounted.length === 0,
    files: buckets,
  };
}
