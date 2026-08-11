import test from "node:test";
import assert from "node:assert/strict";

import {
  compareRepairAccuracy,
} from "../src/services/repositoryRepairAccuracyComparisonService.js";

function issue({
  issueId,
  filePath,
  title,
  category = "bug",
  severity = "high",
  lineStart,
  lineEnd = lineStart,
  description = "",
}) {
  return {
    issueId,
    filePath,
    title,
    primaryCategory: category,
    categories: [category],
    severity,
    lineStart,
    lineEnd,
    description,
  };
}

test("repair accuracy compares requested repairs against fresh post-repair findings", () => {
  const beforeResult = {
    overall: { totalIssues: 3 },
    files: [
      {
        filePath: "src/auth.js",
        language: "javascript",
        score: { overallScore: 50 },
        issues: [
          issue({
            issueId: "issue-1",
            filePath: "src/auth.js",
            title: "Missing authorization check",
            category: "authorization",
            lineStart: 20,
            description: "The route performs a privileged action without checking the user's role.",
          }),
          issue({
            issueId: "issue-2",
            filePath: "src/auth.js",
            title: "Unsafe user input handling",
            category: "input-validation",
            severity: "medium",
            lineStart: 45,
            description: "User supplied input is trusted without validation.",
          }),
        ],
      },
      {
        filePath: "src/math.js",
        language: "javascript",
        score: { overallScore: 70 },
        issues: [
          issue({
            issueId: "issue-3",
            filePath: "src/math.js",
            title: "Repeated array traversal",
            category: "performance",
            severity: "low",
            lineStart: 8,
            description: "The array is traversed repeatedly for the same calculation.",
          }),
        ],
      },
    ],
  };

  const afterResult = {
    overall: { totalIssues: 3 },
    files: [
      {
        filePath: "src/auth.js",
        language: "javascript",
        score: { overallScore: 78 },
        issues: [
          issue({
            issueId: "after-2",
            filePath: "src/auth.js",
            title: "Unsafe handling of user input",
            category: "input-validation",
            severity: "medium",
            lineStart: 49,
            description: "User supplied input remains trusted without sufficient validation.",
          }),
          issue({
            issueId: "new-1",
            filePath: "src/auth.js",
            title: "Sensitive token written to logs",
            category: "logging-security",
            severity: "high",
            lineStart: 65,
            description: "A sensitive authentication token is logged.",
          }),
        ],
      },
      {
        filePath: "src/math.js",
        language: "javascript",
        score: { overallScore: 70 },
        issues: [
          issue({
            issueId: "after-3",
            filePath: "src/math.js",
            title: "Repeated array traversal",
            category: "performance",
            severity: "low",
            lineStart: 8,
            description: "The array is traversed repeatedly for the same calculation.",
          }),
        ],
      },
    ],
  };

  const report = compareRepairAccuracy({
    beforeResult,
    afterResult,
    repairRecords: [
      {
        status: "applied",
        changed: true,
        filePath: "src/auth.js",
        requestedIssueIds: ["issue-1", "issue-2"],
        addressedIssueIds: ["issue-1", "issue-2"],
        unresolvedIssueIds: [],
      },
    ],
  });

  assert.equal(report.summary.issuesBefore, 3);
  assert.equal(report.summary.issuesAfter, 3);
  assert.equal(report.summary.repairTargetsRequested, 2);
  assert.equal(report.summary.repairTargetsResolved, 1);
  assert.equal(report.summary.repairTargetsStillDetected, 1);
  assert.equal(report.summary.repairAccuracyPercent, 50);
  assert.equal(report.summary.newIssuesIntroduced, 1);
  assert.equal(report.summary.changedFileCount, 1);
  assert.equal(report.summary.addressedClaimValidationPercent, 50);
  assert.deepEqual(report.repairTargets.resolvedIssueIds, ["issue-1"]);
  assert.deepEqual(report.repairTargets.stillDetectedIssueIds, ["issue-2"]);
  assert.equal(report.summary.beforeAverageFileScore, 60);
  assert.equal(report.summary.afterAverageFileScore, 74);

  assert.equal(report.summary.resolvedOriginalIssues, 1);
  assert.equal(report.summary.persistentOriginalIssues, 2);
  assert.equal(report.summary.newlyDetectedAfterReanalysis, 1);
  assert.equal(report.summary.consistency.beforeIssueAccounting.matches, true);
  assert.equal(report.summary.consistency.afterIssueAccounting.matches, true);
  assert.equal(report.summary.consistency.repairTargetAccounting.matches, true);
  assert.equal(report.summary.consistency.allConsistent, true);
  assert.equal(
    report.summary.issuesBefore,
    report.summary.resolvedOriginalIssues + report.summary.persistentOriginalIssues,
  );
  assert.equal(
    report.summary.issuesAfter,
    report.summary.persistentOriginalIssues + report.summary.newlyDetectedAfterReanalysis,
  );
  assert.equal(
    report.summary.repairTargetsRequested,
    report.summary.repairTargetsResolved + report.summary.repairTargetsStillDetected,
  );
});

test("repair accuracy is null when there are no requested repair targets", () => {
  const report = compareRepairAccuracy({
    beforeResult: { files: [] },
    afterResult: { files: [] },
    repairRecords: [],
  });

  assert.equal(report.summary.repairTargetsRequested, 0);
  assert.equal(report.summary.repairAccuracyPercent, null);
  assert.equal(report.summary.newIssuesIntroduced, 0);
});

test("screenshot-style counts reconcile exactly even when target success is 100 percent", () => {
  const beforeIssues = Array.from({ length: 26 }, (_, index) =>
    issue({
      issueId: `before-${index + 1}`,
      filePath: `src/file-${index + 1}.js`,
      title: `Original defect ${index + 1}`,
      category: `original-category-${index + 1}`,
      lineStart: 10 + index,
      description: `Original deterministic defect number ${index + 1}.`,
    }),
  );

  const persistent = beforeIssues.slice(0, 3).map((item, index) =>
    issue({
      issueId: `after-persistent-${index + 1}`,
      filePath: item.filePath,
      title: item.title,
      category: item.primaryCategory,
      lineStart: item.lineStart,
      description: item.description,
    }),
  );

  const newlyDetected = Array.from({ length: 23 }, (_, index) =>
    issue({
      issueId: `after-new-${index + 1}`,
      filePath: `src/new-file-${index + 1}.js`,
      title: `Fresh post repair observation ${index + 1}`,
      category: `fresh-category-${index + 1}`,
      lineStart: 100 + index,
      description: `Fresh unmatched post repair observation ${index + 1}.`,
    }),
  );

  const requestedIssueIds = beforeIssues
    .slice(3, 22)
    .map((item) => item.issueId);

  const report = compareRepairAccuracy({
    beforeResult: {
      files: beforeIssues.map((item) => ({
        filePath: item.filePath,
        score: { overallScore: 96 },
        issues: [item],
      })),
    },
    afterResult: {
      files: [...persistent, ...newlyDetected].map((item) => ({
        filePath: item.filePath,
        score: { overallScore: 97 },
        issues: [item],
      })),
    },
    repairRecords: [
      {
        status: "applied",
        changed: true,
        filePath: "src/file-4.js",
        requestedIssueIds,
        addressedIssueIds: requestedIssueIds,
        unresolvedIssueIds: [],
      },
    ],
  });

  assert.equal(report.summary.issuesBefore, 26);
  assert.equal(report.summary.issuesAfter, 26);
  assert.equal(report.summary.resolvedOriginalIssues, 23);
  assert.equal(report.summary.persistentOriginalIssues, 3);
  assert.equal(report.summary.newlyDetectedAfterReanalysis, 23);
  assert.equal(report.summary.repairTargetsRequested, 19);
  assert.equal(report.summary.repairTargetsResolved, 19);
  assert.equal(report.summary.repairTargetsStillDetected, 0);
  assert.equal(report.summary.repairAccuracyPercent, 100);
  assert.equal(report.summary.consistency.allConsistent, true);
  assert.equal(26, 23 + 3);
  assert.equal(26, 3 + 23);
  assert.equal(19, 19 + 0);
});

test("deterministic matcher keeps the same issue when LLM wording changes but code evidence is stable", () => {
  const before = issue({
    issueId: "before-auth",
    filePath: "src/auth.js",
    title: "Authorization check can be bypassed",
    category: "authorization",
    lineStart: 40,
    description: "A privileged route trusts the caller without validating the required role.",
  });
  before.evidence = "if (user) { return deleteAccount(user.id); }";
  before.analysisTypes = ["security"];
  before.cwe = "CWE-862";

  const after = issue({
    issueId: "after-auth",
    filePath: "src/auth.js",
    title: "Missing role enforcement on privileged endpoint",
    category: "authorization",
    lineStart: 45,
    description: "The endpoint still permits an authenticated user to perform an administrator action.",
  });
  after.evidence = "if (user) { return deleteAccount(user.id); }";
  after.analysisTypes = ["security"];
  after.cwe = "CWE-862";

  const report = compareRepairAccuracy({
    beforeResult: { files: [{ filePath: "src/auth.js", score: { overallScore: 70 }, issues: [before] }] },
    afterResult: { files: [{ filePath: "src/auth.js", score: { overallScore: 70 }, issues: [after] }] },
    repairRecords: [],
  });

  assert.equal(report.summary.persistentOriginalIssues, 1);
  assert.equal(report.summary.newlyDetectedAfterReanalysis, 0);
  assert.equal(report.matching.matchedPairs, 1);
  assert.ok(["exact-evidence", "security-identity"].includes(report.matching.pairs[0].matchMode));
});

test("deterministic matcher does not collapse unrelated nearby findings from the same category", () => {
  const beforeA = issue({
    issueId: "before-a",
    filePath: "src/service.js",
    title: "Repeated database query in loop",
    category: "performance",
    lineStart: 20,
    description: "Each loop iteration queries the database again.",
  });
  beforeA.evidence = "for (const id of ids) await db.findById(id);";

  const beforeB = issue({
    issueId: "before-b",
    filePath: "src/service.js",
    title: "Unbounded result collection",
    category: "performance",
    lineStart: 28,
    description: "The query loads every matching row without a limit.",
  });
  beforeB.evidence = "const rows = await db.find({ active: true });";

  const afterA = issue({
    issueId: "after-a",
    filePath: "src/service.js",
    title: "Database lookup repeated for every identifier",
    category: "performance",
    lineStart: 22,
    description: "The loop still performs one lookup per identifier.",
  });
  afterA.evidence = "for (const id of ids) await db.findById(id);";

  const afterB = issue({
    issueId: "after-b",
    filePath: "src/service.js",
    title: "Query can return an unlimited number of rows",
    category: "performance",
    lineStart: 30,
    description: "The active rows query still has no explicit limit.",
  });
  afterB.evidence = "const rows = await db.find({ active: true });";

  const report = compareRepairAccuracy({
    beforeResult: { files: [{ filePath: "src/service.js", score: { overallScore: 65 }, issues: [beforeA, beforeB] }] },
    afterResult: { files: [{ filePath: "src/service.js", score: { overallScore: 65 }, issues: [afterB, afterA] }] },
    repairRecords: [],
  });

  assert.equal(report.summary.persistentOriginalIssues, 2);
  assert.equal(report.summary.newlyDetectedAfterReanalysis, 0);
  assert.equal(report.matching.matchedPairs, 2);
  const pairsByBefore = new Map(report.matching.pairs.map((pair) => [pair.beforeIssueId, pair.afterIssueId]));
  assert.equal(pairsByBefore.get("before-a"), "after-a");
  assert.equal(pairsByBefore.get("before-b"), "after-b");
});

test("deterministic matcher leaves a genuinely different nearby issue unmatched", () => {
  const before = issue({
    issueId: "before-one",
    filePath: "src/service.js",
    title: "Repeated database query in loop",
    category: "performance",
    lineStart: 20,
    description: "Each loop iteration queries the database again.",
  });
  before.evidence = "for (const id of ids) await db.findById(id);";

  const after = issue({
    issueId: "after-different",
    filePath: "src/service.js",
    title: "Large response object is serialized repeatedly",
    category: "performance",
    lineStart: 21,
    description: "A large response payload is converted to JSON multiple times.",
  });
  after.evidence = "const body = JSON.stringify(largeResponse);";

  const report = compareRepairAccuracy({
    beforeResult: { files: [{ filePath: "src/service.js", score: { overallScore: 70 }, issues: [before] }] },
    afterResult: { files: [{ filePath: "src/service.js", score: { overallScore: 70 }, issues: [after] }] },
    repairRecords: [],
  });

  assert.equal(report.summary.persistentOriginalIssues, 0);
  assert.equal(report.summary.resolvedOriginalIssues, 1);
  assert.equal(report.summary.newlyDetectedAfterReanalysis, 1);
  assert.equal(report.matching.matchedPairs, 0);
});

test("deterministic matcher returns identical matching diagnostics for identical inputs", () => {
  const before = [
    issue({ issueId: "b1", filePath: "src/a.js", title: "Unsafe input", category: "input-validation", lineStart: 10, description: "Input is trusted." }),
    issue({ issueId: "b2", filePath: "src/a.js", title: "Missing authorization", category: "authorization", lineStart: 20, description: "Role is not checked." }),
  ];
  before[0].evidence = "const name = req.body.name;";
  before[1].evidence = "if (user) deleteUser(id);";

  const after = [
    { ...before[0], issueId: "a1", title: "Unvalidated request input" },
    { ...before[1], issueId: "a2", title: "Privileged action lacks authorization" },
  ];

  const args = {
    beforeResult: { files: [{ filePath: "src/a.js", score: { overallScore: 80 }, issues: before }] },
    afterResult: { files: [{ filePath: "src/a.js", score: { overallScore: 80 }, issues: after }] },
    repairRecords: [],
  };

  const first = compareRepairAccuracy(args);
  const second = compareRepairAccuracy(args);
  assert.deepEqual(first.matching, second.matching);
});


test("deterministic matcher does not keep a repaired Java security finding persistent only because CWE/category/line remain the same", () => {
  const before = issue({
    issueId: "before-java-reference-equality-cwe",
    filePath: "Login.java",
    title: "Use of reference equality for sensitive string comparison",
    category: "authentication",
    lineStart: 1,
    description: "The login method uses the == operator to compare stored and supplied strings instead of their contents.",
  });
  before.evidence = "return stored==supplied;";
  before.analysisTypes = ["security"];
  before.cwe = "CWE-697";

  const after = issue({
    issueId: "after-java-encoding-cwe",
    filePath: "Login.java",
    title: "Sensitive string comparison uses platform default encoding",
    category: "authentication",
    lineStart: 1,
    description: "The comparison now uses MessageDigest.isEqual, but getBytes still relies on the platform default charset.",
  });
  after.evidence = "return MessageDigest.isEqual(stored.getBytes(), supplied.getBytes());";
  after.analysisTypes = ["security"];
  after.cwe = "CWE-697";

  const report = compareRepairAccuracy({
    beforeResult: { files: [{ filePath: "Login.java", score: { overallScore: 89 }, issues: [before] }] },
    afterResult: { files: [{ filePath: "Login.java", score: { overallScore: 93 }, issues: [after] }] },
    repairRecords: [],
  });

  assert.equal(report.summary.persistentOriginalIssues, 0);
  assert.equal(report.summary.resolvedOriginalIssues, 1);
  assert.equal(report.summary.newlyDetectedAfterReanalysis, 1);
  assert.equal(report.matching.matchedPairs, 0);
});

test("deterministic matcher does not keep a repaired Java equality defect persistent only because file/category/line remain similar", () => {
  const before = issue({
    issueId: "before-java-reference-equality",
    filePath: "Login.java",
    title: "Use of reference equality for sensitive string comparison",
    category: "authentication",
    lineStart: 1,
    description: "The login method uses the == operator to compare stored and supplied strings instead of their contents.",
  });
  before.evidence = "return stored==supplied;";

  const after = issue({
    issueId: "after-java-encoding-concern",
    filePath: "Login.java",
    title: "Sensitive string comparison may use platform default encoding",
    category: "authentication",
    lineStart: 1,
    description: "The login method now uses a constant-time comparison, but getBytes uses the platform default encoding.",
  });
  after.evidence = "return MessageDigest.isEqual(stored.getBytes(), supplied.getBytes());";

  const report = compareRepairAccuracy({
    beforeResult: {
      files: [{ filePath: "Login.java", score: { overallScore: 89 }, issues: [before] }],
    },
    afterResult: {
      files: [{ filePath: "Login.java", score: { overallScore: 93 }, issues: [after] }],
    },
    repairRecords: [],
  });

  assert.equal(report.summary.persistentOriginalIssues, 0);
  assert.equal(report.summary.resolvedOriginalIssues, 1);
  assert.equal(report.summary.newlyDetectedAfterReanalysis, 1);
  assert.equal(report.matching.matchedPairs, 0);
});
