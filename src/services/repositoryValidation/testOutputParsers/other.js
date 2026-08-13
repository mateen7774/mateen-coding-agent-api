export const otherParsers = [
  (output) => {
    const m = output.match(/(?:^|\n)[^\n]*?\+(\d+)(?:\s+-(\d+))?:\s*(?:All tests passed!|Some tests failed\.?)/i);
    if (!m) return null;
    const passed = Number(m[1] ?? 0); const failed = Number(m[2] ?? 0);
    return { passed, failed, skipped: 0, total: passed + failed };
  },
  (output) => {
    const passed = (output.match(/^--- PASS:/gm) ?? []).length;
    const failed = (output.match(/^--- FAIL:/gm) ?? []).length;
    return passed + failed > 0 ? { passed, failed, skipped: 0, total: passed + failed } : null;
  },
  (output) => {
    const m = output.match(/(?:^|\n)\s*(\d+)\s+tests?,\s*(\d+)\s+failures?/im);
    if (!m) return null;
    const total = Number(m[1]); const failed = Number(m[2]);
    return { total, failed, skipped: 0, passed: Math.max(0, total - failed) };
  },
  (output) => {
    const m = output.match(/Tests:\s*succeeded\s*(\d+),\s*failed\s*(\d+),\s*canceled\s*(\d+),\s*ignored\s*(\d+),\s*pending\s*(\d+)/i);
    if (!m) return null;
    const passed = Number(m[1]); const failed = Number(m[2]);
    const skipped = Number(m[3]) + Number(m[4]) + Number(m[5]);
    return { passed, failed, skipped, total: passed + failed + skipped };
  },
  (output) => {
    const m = output.match(/(?:^|\n)[^\n]{0,80}?(\d+)\s+passed[^\n]{0,50}?(\d+)\s+failed/im);
    if (!m) return null;
    const passed = Number(m[1]); const failed = Number(m[2]);
    return { passed, failed, skipped: 0, total: passed + failed };
  },
];
