export const compiledParsers = [
  (output) => {
    const matches = [...output.matchAll(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)/gi)];
    if (!matches.length) return null;
    const m = matches.at(-1);
    const total = Number(m[1]);
    const failed = Number(m[2]) + Number(m[3]);
    const skipped = Number(m[4]);
    return { total, failed, skipped, passed: Math.max(0, total - failed - skipped) };
  },
  (output) => {
    const m = output.match(/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/i);
    return m ? { failed: Number(m[1]), passed: Number(m[2]), skipped: Number(m[3]), total: Number(m[4]) } : null;
  },
  (output) => {
    const m = output.match(/Total tests:\s*(\d+)[\s\S]{0,160}?Passed:\s*(\d+)[\s\S]{0,160}?Failed:\s*(\d+)(?:[\s\S]{0,80}?Skipped:\s*(\d+))?/i);
    return m ? { total: Number(m[1]), passed: Number(m[2]), failed: Number(m[3]), skipped: Number(m[4] ?? 0) } : null;
  },
  (output) => {
    const m = output.match(/(\d+)%\s+tests passed,\s*(\d+)\s+tests failed out of\s*(\d+)/i);
    if (!m) return null;
    const failed = Number(m[2]);
    const total = Number(m[3]);
    return { failed, total, skipped: 0, passed: Math.max(0, total - failed) };
  },
  (output) => {
    const m = output.match(/test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored/i);
    if (!m) return null;
    const passed = Number(m[1]); const failed = Number(m[2]); const skipped = Number(m[3]);
    return { passed, failed, skipped, total: passed + failed + skipped };
  },
  (output) => {
    const m = output.match(/Executed\s+(\d+)\s+tests?,\s+with\s+(\d+)\s+failures?/i);
    if (!m) return null;
    const total = Number(m[1]); const failed = Number(m[2]);
    return { total, failed, skipped: 0, passed: Math.max(0, total - failed) };
  },
];
