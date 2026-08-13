// src/utils/repositoryRepairFilePolicy.js
//
// Final-experiment safety rule:
// test/evaluation files remain available to analysis as read-only evidence,
// but no repair path may modify them.

const normalisePath = (value = "") =>
  String(value)
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/{2,}/g, "/")
    .toLowerCase();

const TEST_DIRECTORY_NAMES = new Set([
  "test",
  "tests",
  "__tests__",
  "spec",
  "specs",
]);

function pathSegments(filePath = "") {
  return normalisePath(filePath).split("/").filter(Boolean);
}

export function isEvaluationTestFile(
  filePath,
  {
    category = null,
  } = {},
) {
  const normalisedCategory = String(category ?? "").trim().toLowerCase();

  if (normalisedCategory === "test") {
    return true;
  }

  const normalised = normalisePath(filePath);
  const segments = pathSegments(filePath);
  const fileName = segments.at(-1) ?? "";

  if (!normalised) {
    return false;
  }

  if (
    segments.some(
      (segment) =>
        TEST_DIRECTORY_NAMES.has(segment) ||
        segment.endsWith(".tests") ||
        segment.endsWith(".test"),
    )
  ) {
    return true;
  }

  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(fileName)) return true;
  if (/^test_.*\.py$/.test(fileName)) return true;
  if (/.*_test\.py$/.test(fileName)) return true;
  if (/.*(test|tests|it)\.(java|kt|kts)$/.test(fileName)) return true;
  if (/.*(test|tests)\.cs$/.test(fileName)) return true;
  if (/^test_.*\.(c|cc|cpp|cxx)$/.test(fileName)) return true;
  if (/.*_(test|tests)\.(c|cc|cpp|cxx)$/.test(fileName)) return true;
  if (/.*_spec\.rb$/.test(fileName)) return true;
  if (/.*test.*\.php$/.test(fileName)) return true;
  if (/.*_test\.dart$/.test(fileName)) return true;
  if (/.*_test\.go$/.test(fileName)) return true;

  return false;
}
