export const pythonRubyPhpParsers = [
  (output) => {
    const m = output.match(/(?:^|\n)=+\s*([^\n]+?)\s+in\s+[\d.]+s\s*=+/i);
    if (!m) return null;
    const passed = Number(m[1].match(/(\d+)\s+passed/i)?.[1] ?? 0);
    const failed = Number(m[1].match(/(\d+)\s+failed/i)?.[1] ?? 0);
    const skipped = Number(m[1].match(/(\d+)\s+skipped/i)?.[1] ?? 0);
    const total = passed + failed + skipped;
    return total > 0 ? { passed, failed, skipped, total } : null;
  },
  (output) => {
    const m = output.match(/(?:^|\n)\s*Tests:\s*(\d+)(?:[^\n]*?Failures:\s*(\d+))?(?:[^\n]*?Errors:\s*(\d+))?(?:[^\n]*?Skipped:\s*(\d+))?/i);
    if (!m) return null;
    const total = Number(m[1] ?? 0);
    const failed = Number(m[2] ?? 0) + Number(m[3] ?? 0);
    const skipped = Number(m[4] ?? 0);
    return { total, failed, skipped, passed: Math.max(0, total - failed - skipped) };
  },
  (output) => {
    const m = output.match(/(\d+)\s+runs?,\s*(\d+)\s+assertions?,\s*(\d+)\s+failures?,\s*(\d+)\s+errors?(?:,\s*(\d+)\s+skips?)?/i);
    if (!m) return null;
    const total = Number(m[1] ?? 0);
    const failed = Number(m[3] ?? 0) + Number(m[4] ?? 0);
    const skipped = Number(m[5] ?? 0);
    return { total, failed, skipped, passed: Math.max(0, total - failed - skipped) };
  },
  (output) => {
    const m = output.match(/(\d+)\s+examples?,\s*(\d+)\s+failures?(?:,\s*(\d+)\s+pending)?/i);
    if (!m) return null;
    const total = Number(m[1] ?? 0);
    const failed = Number(m[2] ?? 0);
    const skipped = Number(m[3] ?? 0);
    return { total, failed, skipped, passed: Math.max(0, total - failed - skipped) };
  },
];
