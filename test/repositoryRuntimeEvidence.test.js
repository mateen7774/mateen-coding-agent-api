import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import {
  getRepositoryRuntimeEvidence,
  parseRuntimeEvidenceText,
  selectRuntimeEvidenceForFile,
} from "../src/services/repositoryRuntimeEvidenceService.js";
import { buildGeminiDetailedEngineeringPrompt } from "../src/prompts/geminiDetailedEngineeringPrompt.js";
import { buildGeminiRepairPrompt } from "../src/prompts/geminiRepairPrompt.js";

function metadataFixture() {
  return {
    scan: {
      projectRoot: "repo",
      analysisFiles: [
        { path: "src/orders/orderService.js", category: "source", language: "javascript", sizeBytes: 100 },
        { path: "inventory.py", category: "source", language: "python", sizeBytes: 100 },
        { path: "src/main/java/OrderService.java", category: "source", language: "java", sizeBytes: 100 },
        { path: "src/app.ts", category: "source", language: "typescript", sizeBytes: 100 },
        { path: "runtime.log", category: "runtime-log", language: null, sizeBytes: 100 },
      ],
      statistics: { analysisFileCount: 5, categoryCounts: { source: 4, test: 0, configuration: 0, documentation: 0, "runtime-log": 1 }, languageCounts: { javascript: 1, python: 1, java: 1, typescript: 1 } },
    },
    projectDetection: {
      primaryProjectType: "nodejs",
      detectedProjectTypes: ["nodejs", "python", "java"],
      detectedLanguages: ["javascript", "python", "java", "typescript"],
    },
  };
}

test("maps Node, Python and Java diagnostics to repository files", () => {
  const metadata = metadataFixture();
  const node = parseRuntimeEvidenceText({
    metadata,
    source: "test-runner",
    stage: "baseline",
    text: "TypeError: Cannot read properties of undefined\n    at calculate (C:\\work\\repo\\src\\orders\\orderService.js:42:7)",
  });
  assert.ok(node.some((item) => item.filePath === "src/orders/orderService.js" && item.line === 42 && item.errorType === "TypeError"));

  const python = parseRuntimeEvidenceText({
    metadata,
    source: "repository-log",
    stage: "uploaded",
    text: 'Traceback (most recent call last):\n  File "inventory.py", line 27, in get_item\n    return data[key]\nKeyError: \'quantity\'',
  });
  assert.ok(python.some((item) => item.filePath === "inventory.py" && item.line === 27 && item.errorType === "KeyError"));

  const java = parseRuntimeEvidenceText({
    metadata,
    source: "test-runner",
    stage: "baseline",
    text: "java.lang.NullPointerException: order is null\n    at com.example.OrderService.total(OrderService.java:63)",
  });
  assert.ok(java.some((item) => item.filePath === "src/main/java/OrderService.java" && item.line === 63 && item.errorType === "NullPointerException"));

  const typescript = parseRuntimeEvidenceText({
    metadata,
    source: "test-runner",
    stage: "baseline",
    text: "src/app.ts:14:9 - error TS2322: Type 'string' is not assignable to type 'number'.",
  });
  assert.ok(typescript.some((item) => item.filePath === "src/app.ts" && item.line === 14 && item.errorType === "TS2322"));

  const nativeTsc = parseRuntimeEvidenceText({
    metadata,
    source: "static-validation",
    stage: "baseline",
    ecosystem: "typescript",
    text: "src/app.ts(14,9): error TS2322: Type 'string' is not assignable to type 'number'.",
  });
  assert.ok(nativeTsc.some((item) => item.filePath === "src/app.ts" && item.line === 14 && item.column === 9 && item.errorType === "TS2322"));
});

test("captures uploaded runtime logs and test snapshots then selects file-specific context", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const metadata = metadataFixture();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  const verificationRoot = path.resolve(process.cwd(), "storage", "analysis", "test-verification", repositoryId);

  try {
    await mkdir(path.join(root, "src", "orders"), { recursive: true });
    await writeFile(path.join(root, "src", "orders", "orderService.js"), "export function x() {}\n", "utf8");
    await writeFile(path.join(root, "src", "app.ts"), "const value: number = 1;\n", "utf8");
    await writeFile(path.join(root, "inventory.py"), "def x(): pass\n", "utf8");
    await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
    await writeFile(path.join(root, "src", "main", "java", "OrderService.java"), "class OrderService {}\n", "utf8");
    await writeFile(path.join(root, "runtime.log"), "TypeError: broken order\n    at run (src/orders/orderService.js:12:3)\n", "utf8");
    await saveRepositoryMetadata({ repositoryId, ...metadata });

    await mkdir(verificationRoot, { recursive: true });
    await writeFile(
      path.join(verificationRoot, `${analysisId}.json`),
      JSON.stringify({
        schemaVersion: "1.2",
        repositoryId,
        analysisId,
        baseline: {
          summary: { failedTests: 1 },
          tasks: [{
            id: "python:.", ecosystem: "python", label: "Pytest",
            stdout: 'Traceback (most recent call last):\n  File "inventory.py", line 27, in get_item\nKeyError: \'quantity\'', stderr: "",
          }],
        },
        postRepair: null,
      }),
      "utf8",
    );

    const evidence = await getRepositoryRuntimeEvidence({ repositoryId, analysisId });
    assert.ok(evidence.summary.evidenceCount >= 2);
    assert.ok(evidence.items.some((item) => item.source === "repository-log" && item.filePath === "src/orders/orderService.js"));
    assert.ok(evidence.items.some((item) => item.source === "test-runner" && item.filePath === "inventory.py"));

    const selected = selectRuntimeEvidenceForFile(evidence, "inventory.py");
    assert.ok(selected.some((item) => item.filePath === "inventory.py" && item.line === 27));
  } finally {
    await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
    await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
    await rm(verificationRoot, { recursive: true, force: true });
  }
});

test("engineering and repair prompts include diagnostic evidence as read-only context", () => {
  const evidence = [{
    source: "test-runner",
    sourceLabel: "Jest",
    stage: "baseline",
    errorType: "TypeError",
    filePath: "src/orders/orderService.js",
    line: 42,
    column: 7,
    message: "Cannot read properties of undefined",
    excerpt: "TypeError: Cannot read properties of undefined",
  }];

  const engineering = buildGeminiDetailedEngineeringPrompt({
    project: { primaryProjectType: "nodejs", detectedProjectTypes: ["nodejs"], detectedLanguages: ["javascript"] },
    targetFile: { filePath: "src/orders/orderService.js", category: "source", language: "javascript", sizeBytes: 100, chunkCount: 1 },
    chunk: { chunkNumber: 1, startLine: 1, endLine: 60, content: "42 | return order.total;" },
    relatedFiles: [],
    runtimeEvidence: evidence,
  });
  assert.match(engineering, /COMPILER \/ RUNTIME \/ TEST EVIDENCE/);
  assert.match(engineering, /Cannot read properties of undefined/);

  const repair = buildGeminiRepairPrompt({
    project: { primaryProjectType: "nodejs", detectedProjectTypes: ["nodejs"], detectedLanguages: ["javascript"] },
    filePath: "src/orders/orderService.js",
    language: "javascript",
    currentCode: "return order.total;",
    issues: [{ issueId: "x", filePath: "src/orders/orderService.js", lineStart: 1, lineEnd: 1, title: "x" }],
    relatedFiles: [],
    runtimeEvidence: evidence,
    repairScope: "file",
  });
  assert.match(repair, /COMPILER \/ RUNTIME \/ TEST EVIDENCE/);
  assert.match(repair, /Cannot read properties of undefined/);
});

test("uses generic AI execution mappings for runner output that has no hard-coded parser", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const metadata = metadataFixture();
  metadata.scan.analysisFiles.push({ path: "tests/test_pricing.py", category: "test", language: "python", sizeBytes: 100 });
  const verificationRoot = path.resolve(process.cwd(), "storage", "analysis", "test-verification", repositoryId);

  try {
    await saveRepositoryMetadata({ repositoryId, ...metadata });
    await mkdir(verificationRoot, { recursive: true });
    await writeFile(
      path.join(verificationRoot, `${analysisId}.json`),
      JSON.stringify({
        schemaVersion: "1.3",
        repositoryId,
        analysisId,
        baseline: {
          summary: { failedTests: 1 },
          tasks: [{
            id: "custom:.",
            ecosystem: "future-runner",
            label: "Custom runner",
            stdout: "CUSTOM-RESULT assertion mismatch in pricing scenario",
            stderr: "",
            executionInterpretation: {
              attempted: true,
              available: true,
              verdict: "tests-failing",
              testsExecuted: true,
              environmentFailure: false,
              countsKnown: true,
              counts: { total: 2, passed: 1, failed: 1, skipped: 0 },
              confidence: "high",
              failureCategory: "assertion-failure",
              reason: "A repository test failed.",
              evidenceMappings: [{
                filePath: "tests/test_pricing.py",
                line: 7,
                role: "test",
                message: "Pricing assertion failed",
                confidence: "high",
              }],
            },
          }],
        },
        postRepair: null,
      }),
      "utf8",
    );

    const evidence = await getRepositoryRuntimeEvidence({ repositoryId, analysisId, metadata });
    const mapped = evidence.items.find((item) => item.filePath === "tests/test_pricing.py" && item.mappingMethod === "gemini-execution-interpreter");
    assert.ok(mapped);
    assert.equal(mapped.line, 7);
    assert.equal(mapped.matchedRepositoryFile, true);
  } finally {
    await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
    await rm(verificationRoot, { recursive: true, force: true });
  }
});

test("dynamic passing interpretation never turns zero failed text into TestFailure evidence", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const metadata = metadataFixture();
  metadata.scan.analysisFiles.push({ path: "src/lib.rs", category: "source", language: "rust", sizeBytes: 100 });
  const verificationRoot = path.resolve(process.cwd(), "storage", "analysis", "test-verification", repositoryId);

  try {
    await saveRepositoryMetadata({ repositoryId, ...metadata });
    await mkdir(verificationRoot, { recursive: true });
    await writeFile(
      path.join(verificationRoot, `${analysisId}.json`),
      JSON.stringify({
        schemaVersion: "1.3",
        repositoryId,
        analysisId,
        baseline: null,
        postRepair: {
          summary: { failedTests: 0, passedTests: 4, totalTests: 4, allTestsPassed: true },
          tasks: [{
            id: "adaptive:.",
            ecosystem: "unseen-ecosystem",
            label: "AI-adaptive verification (.)",
            stdout: "test result: ok. 4 passed; 0 failed; 0 ignored; finished in 0.00s",
            stderr: "",
            executionInterpretation: {
              attempted: true,
              available: true,
              verdict: "tests-passed",
              testsExecuted: true,
              environmentFailure: false,
              countsKnown: true,
              counts: { total: 4, passed: 4, failed: 0, skipped: 0 },
              confidence: "high",
              failureCategory: "none",
              reason: "All 4 tests passed.",
              evidenceMappings: [{
                filePath: "src/lib.rs",
                line: 1,
                role: "source",
                message: "All 4 tests passed.",
                confidence: "high"
              }]
            }
          }]
        }
      }),
      "utf8",
    );

    const evidence = await getRepositoryRuntimeEvidence({ repositoryId, analysisId, metadata });
    const postRepairItems = evidence.items.filter((item) => item.stage === "post-repair");
    assert.ok(postRepairItems.some((item) => item.errorType === "TestSuccess"));
    assert.equal(postRepairItems.some((item) => item.errorType === "TestFailure"), false);
  } finally {
    await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
    await rm(verificationRoot, { recursive: true, force: true });
  }
});
