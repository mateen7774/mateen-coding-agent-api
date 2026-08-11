import test from "node:test";
import assert from "node:assert/strict";

import { buildGeminiRepairPrompt } from "../src/prompts/geminiRepairPrompt.js";

test("repair prompt carries trusted previous validator feedback into retry/correction generation", () => {
  const prompt = buildGeminiRepairPrompt({
    project: {
      primaryProjectType: "java",
      detectedProjectTypes: ["java"],
      detectedLanguages: ["java"],
    },
    filePath: "src/App.java",
    language: "java",
    currentCode: "public class App {\n}\n",
    issues: [
      {
        issueId: "issue-1",
        filePath: "src/App.java",
        lineStart: 1,
        lineEnd: 2,
        categories: ["reliability"],
        severity: "medium",
        title: "Example",
        description: "Example issue",
        evidence: "example",
        suggestedFix: "fix it",
      },
    ],
    relatedFiles: [],
    runtimeEvidence: [],
    repairScope: "file",
    repairMode: "validation-correction",
    repairFeedback: {
      code: "GEMINI_REPAIR_STRUCTURE_INVALID",
      message: "Unexpected closing brace",
      details: { line: 479, column: 9 },
    },
  });

  assert.match(prompt, /validator-correction pass/i);
  assert.match(prompt, /GEMINI_REPAIR_STRUCTURE_INVALID/);
  assert.match(prompt, /479/);
  assert.match(prompt, /Unexpected closing brace/);
});
