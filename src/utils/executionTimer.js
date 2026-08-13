function elapsedMs(startedAtNs) {
  const diff = process.hrtime.bigint() - startedAtNs;
  return Number((Number(diff) / 1_000_000).toFixed(3));
}

export function createExecutionTimer() {
  const startedAtIso = new Date().toISOString();
  const startedAtNs = process.hrtime.bigint();
  const phases = {};

  async function measure(name, operation) {
    const phaseStartedAtNs = process.hrtime.bigint();

    try {
      return await operation();
    } finally {
      phases[name] = elapsedMs(phaseStartedAtNs);
    }
  }

  function measureSync(name, operation) {
    const phaseStartedAtNs = process.hrtime.bigint();

    try {
      return operation();
    } finally {
      phases[name] = elapsedMs(phaseStartedAtNs);
    }
  }

  function snapshot(extra = {}) {
    return {
      startedAt: startedAtIso,
      completedAt: new Date().toISOString(),
      totalMs: elapsedMs(startedAtNs),
      phases: {
        ...phases,
      },
      ...extra,
    };
  }

  return {
    measure,
    measureSync,
    snapshot,
    getPhases() {
      return {
        ...phases,
      };
    },
  };
}

export function summariseDurations(values) {
  const durations = (values ?? [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((first, second) => first - second);

  if (durations.length === 0) {
    return {
      count: 0,
      totalMs: 0,
      averageMs: 0,
      minMs: 0,
      medianMs: 0,
      maxMs: 0,
    };
  }

  const totalMs = durations.reduce((sum, value) => sum + value, 0);
  const middle = Math.floor(durations.length / 2);
  const medianMs = durations.length % 2 === 0
    ? (durations[middle - 1] + durations[middle]) / 2
    : durations[middle];

  const rounded = (value) => Number(value.toFixed(3));

  return {
    count: durations.length,
    totalMs: rounded(totalMs),
    averageMs: rounded(totalMs / durations.length),
    minMs: rounded(durations[0]),
    medianMs: rounded(medianMs),
    maxMs: rounded(durations[durations.length - 1]),
  };
}
