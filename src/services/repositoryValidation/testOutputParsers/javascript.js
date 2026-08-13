export const javascriptParsers = [
  (output) => {
    const m = output.match(/Tests:\s*(?:(\d+)\s+failed,?\s*)?(?:(\d+)\s+skipped,?\s*)?(?:(\d+)\s+passed,?\s*)?(\d+)\s+total/i);
    if (!m) return null;
    return { failed: Number(m[1] ?? 0), skipped: Number(m[2] ?? 0), passed: Number(m[3] ?? 0), total: Number(m[4]) };
  },
  (output) => {
    const m = output.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(?:(\d+)\s+skipped\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/i);
    if (!m) return null;
    return { failed: Number(m[1] ?? 0), skipped: Number(m[2] ?? 0), passed: Number(m[3] ?? 0), total: Number(m[4]) };
  },
  (output) => {
    const total = output.match(/(?:^|\n)\s*(?:#|ℹ)?\s*tests?\s+(\d+)\s*$/im);
    const passed = output.match(/(?:^|\n)\s*(?:#|ℹ)?\s*pass(?:ed)?\s+(\d+)\s*$/im);
    const failed = output.match(/(?:^|\n)\s*(?:#|ℹ)?\s*fail(?:ed)?\s+(\d+)\s*$/im);
    const skipped = output.match(/(?:^|\n)\s*(?:#|ℹ)?\s*skipped?\s+(\d+)\s*$/im);
    if (!total || (!passed && !failed)) return null;
    return { total: Number(total[1]), passed: Number(passed?.[1] ?? 0), failed: Number(failed?.[1] ?? 0), skipped: Number(skipped?.[1] ?? 0) };
  },
];
