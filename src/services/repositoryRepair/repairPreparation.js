function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function prepareRepairContexts({
  candidateFiles,
  buildContext,
  concurrency = 6,
  onProgress = null,
}) {
  const files = Array.isArray(candidateFiles) ? candidateFiles : [];
  if (files.length === 0) return new Map();

  const results = new Array(files.length);
  let nextIndex = 0;
  let completed = 0;
  const workerCount = Math.min(
    Math.max(1, Number(concurrency) || 1),
    files.length,
  );

  async function worker() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= files.length) return;
      const file = files[index];
      const context = await buildContext(file);
      results[index] = [file.filePath, context];
      completed += 1;
      await onProgress?.({
        completed,
        total: files.length,
        filePath: file.filePath,
      });
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return new Map(results);
}

export async function waitForRepairBaseline({
  promise,
  heartbeatMs = 5000,
  onHeartbeat = null,
}) {
  if (!promise) return null;
  const startedAt = Date.now();
  const wrapped = Promise.resolve(promise).then(
    (value) => ({ done: true, value }),
    (error) => ({ done: true, error }),
  );

  while (true) {
    const state = await Promise.race([
      wrapped,
      sleep(Math.max(250, Number(heartbeatMs) || 5000)).then(() => ({ done: false })),
    ]);

    if (state.done) {
      if (state.error) throw state.error;
      return state.value;
    }

    await onHeartbeat?.({ elapsedMs: Date.now() - startedAt });
  }
}
