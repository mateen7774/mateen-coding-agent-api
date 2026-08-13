import { genericParsers } from "./generic.js";
import { javascriptParsers } from "./javascript.js";
import { pythonRubyPhpParsers } from "./pythonRubyPhp.js";
import { compiledParsers } from "./compiled.js";
import { otherParsers } from "./other.js";

const PARSERS = [...genericParsers, ...javascriptParsers, ...pythonRubyPhpParsers, ...compiledParsers, ...otherParsers];

export function parseTestOutput(text, exitCode = null) {
  const output = String(text ?? "").replace(/\x1B\[[0-?]*[ -\/]*[@-~]/g, "");
  for (const parser of PARSERS) {
    const counts = parser(output);
    if (counts) return { total: null, passed: null, failed: null, skipped: null, ...counts };
  }
  return { total: null, passed: null, failed: exitCode === 0 ? 0 : null, skipped: null };
}
