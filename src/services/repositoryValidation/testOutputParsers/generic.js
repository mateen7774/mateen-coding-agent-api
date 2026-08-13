export const genericParsers = [
  (output) => {
    const matches = [...String(output ?? "").matchAll(/(?:^|\n)\s*Tests?\s+([^\n]*?)\((\d+)\)\s*$/gim)];
    if (!matches.length) return null;
    const match = matches.at(-1);
    const summary = match[1];
    const total = Number(match[2]);
    const passedMatch = summary.match(/(\d+)\s+passed\b/i);
    const failedMatch = summary.match(/(\d+)\s+failed\b/i);
    const skippedMatch = summary.match(/(\d+)\s+(?:skipped|ignored|pending)\b/i);
    if (!passedMatch && !failedMatch && !skippedMatch) return null;
    const passed = Number(passedMatch?.[1] ?? 0);
    const failed = Number(failedMatch?.[1] ?? 0);
    const skipped = Number(skippedMatch?.[1] ?? 0);
    return { total, passed, failed, skipped };
  },
  (output) => {
    const matches = [...String(output ?? "").matchAll(/(\d+)\s+tests?\s+completed\s*,\s*(\d+)\s+failed(?:\s*,\s*(\d+)\s+(?:skipped|ignored))?/gi)];
    if (!matches.length) return null;
    const match = matches.at(-1);
    const total = Number(match[1]);
    const failed = Number(match[2]);
    const skipped = Number(match[3] ?? 0);
    return { total, failed, skipped, passed: Math.max(0, total - failed - skipped) };
  },
  (output) => {
    const matches = [...String(output ?? "").matchAll(/(?:^|\n)[^\n]{0,80}?tests?\s*[:=-]?\s*(\d+)\s+passed\s*[,|]\s*(\d+)\s+failed(?:\s*[,|]\s*(\d+)\s+(?:skipped|ignored|pending))?/gim)];
    if (!matches.length) return null;
    const match = matches.at(-1);
    const passed = Number(match[1]);
    const failed = Number(match[2]);
    const skipped = Number(match[3] ?? 0);
    return { passed, failed, skipped, total: passed + failed + skipped };
  },
];
