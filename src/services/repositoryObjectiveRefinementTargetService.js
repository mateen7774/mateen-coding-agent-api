import { aiConfig } from "../config/aiConfig.js";
import { buildGeminiObjectiveRefinementTargetPrompt } from "../prompts/geminiObjectiveRefinementTargetPrompt.js";
import { withTimeout } from "../utils/withTimeout.js";
import { scheduleGeminiRequest } from "./geminiRequestScheduler.js";
import { getRepositoryMetadata } from "./repositoryMetadataService.js";
import { getRepositoryRuntimeEvidence } from "./repositoryRuntimeEvidenceService.js";
import { buildSingleFileContext } from "./repositoryFileContextService.js";
import { isProgrammingSourceFile } from "./repositoryRepairEligibilityService.js";
import { isEvaluationTestFile } from "../utils/repositoryRepairFilePolicy.js";

const MAX_FAILURES = 8;
const MAX_OBSERVED_CONTEXTS = 3;
const MAX_CANDIDATES = 8;
const MAX_CONTEXT_CHARS = 8_000;

function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

function sourceCandidates(metadata) {
  return (metadata?.scan?.analysisFiles ?? []).filter((file) => {
    const filePath = portable(file?.path);
    return filePath &&
      !isEvaluationTestFile(filePath, { category: file?.category ?? null }) &&
      isProgrammingSourceFile(filePath, { language: file?.language, category: file?.category });
  });
}

function isEnvironmentOnlyEvidence(item = {}) {
  const canonical = String(item?.canonicalFailureKind ?? "").toUpperCase();
  return item?.mappingRole === "environment" ||
    ["EnvironmentError", "ToolchainVersionMismatch", "ToolchainError", "DependencySetupError", "ValidationTimeout", "ExecutionPermissionError"].includes(String(item?.errorType ?? "")) ||
    ["TOOLCHAIN_VERSION_MISMATCH", "TOOLCHAIN_ERROR", "DEPENDENCY_SETUP_ERROR", "VALIDATION_TIMEOUT", "WRAPPER_PERMISSION_ERROR", "EXECUTION_PERMISSION_ERROR", "ENVIRONMENT_ERROR"].includes(canonical);
}

function compactEvidence(items) {
  return (items ?? [])
    .filter((item) =>
      item?.stage === "post-repair" &&
      item?.errorType &&
      !isEnvironmentOnlyEvidence(item)
    )
    .slice(0, MAX_FAILURES)
    .map((item) => ({
      id: item?.id ?? null,
      eventId: item?.eventId ?? null,
      message: item?.message ?? null,
      outcomeSummary: item?.outcomeSummary ?? null,
      filePath: item?.filePath ?? null,
      line: item?.line ?? null,
      mappingRole: item?.mappingRole ?? null,
      mappingConfidence: item?.mappingConfidence ?? null,
      sourceLabel: item?.sourceLabel ?? null,
    }));
}

function repositorySummary(metadata, candidates) {
  return {
    primaryProjectType: metadata?.projectDetection?.primaryProjectType ?? "unknown",
    detectedProjectTypes: metadata?.projectDetection?.detectedProjectTypes ?? [],
    detectedLanguages: metadata?.projectDetection?.detectedLanguages ?? [],
    productionSourceFiles: candidates.map((file) => ({
      path: portable(file.path),
      category: file.category ?? null,
      language: file.language ?? null,
    })),
  };
}

function directSourceMapping(failures, candidates) {
  const candidateMap = new Map(candidates.map((file) => [portable(file.path).toLowerCase(), portable(file.path)]));
  const direct = failures.find((item) =>
    item.mappingRole === "source" &&
    ["high", "medium"].includes(String(item.mappingConfidence ?? "").toLowerCase()) &&
    candidateMap.has(portable(item.filePath).toLowerCase())
  );
  if (!direct) return null;
  return {
    outcome: "refine",
    filePath: candidateMap.get(portable(direct.filePath).toLowerCase()),
    reason: "The dynamic execution interpreter directly correlated the failing post-repair execution with this production source file.",
    confidence: direct.mappingConfidence ?? "medium",
    evidencePaths: [portable(direct.filePath)],
    selectionMethod: "direct-source-mapping",
    metrics: null,
  };
}

function uniqueByPath(values) {
  const seen = new Set();
  const result = [];
  for (const value of values ?? []) {
    const key = portable(value?.filePath).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

export async function selectObjectiveRefinementTarget({
  repositoryId,
  analysisId,
  metadata = null,
  runtimeEvidence = null,
}) {
  const resolvedMetadata = metadata ?? await getRepositoryMetadata(repositoryId);
  const evidenceRecord = runtimeEvidence ?? await getRepositoryRuntimeEvidence({ repositoryId, analysisId, metadata: resolvedMetadata });
  const failures = compactEvidence(evidenceRecord?.items ?? []);
  const candidates = sourceCandidates(resolvedMetadata);

  if (failures.length === 0 || candidates.length === 0) {
    return { outcome: "unresolved", filePath: "", reason: "No source-relevant post-repair objective failure evidence or production source candidates are available.", confidence: "high", evidencePaths: [], selectionMethod: "no-candidate", metrics: null };
  }

  const direct = directSourceMapping(failures, candidates);
  if (direct) return direct;

  const mappedFailureSites = failures
    .filter((item) => item.filePath && ["test", "config", "unknown"].includes(item.mappingRole ?? "unknown"))
    .slice(0, MAX_OBSERVED_CONTEXTS);

  const observed = [];
  const relatedSources = [];
  for (const failure of mappedFailureSites) {
    try {
      const context = await buildSingleFileContext({
        repositoryId,
        metadata: resolvedMetadata,
        filePath: failure.filePath,
        analysisId,
        diagnosticAnalysisId: analysisId,
        repositoryRuntimeEvidence: evidenceRecord,
      });
      observed.push({
        filePath: failure.filePath,
        failure: failure.message,
        source: String(context?.targetFile?.content ?? "").slice(0, MAX_CONTEXT_CHARS),
      });
      for (const related of context?.relatedFiles ?? []) {
        const candidate = candidates.find((file) => portable(file.path).toLowerCase() === portable(related.filePath).toLowerCase());
        if (!candidate) continue;
        relatedSources.push({
          filePath: portable(related.filePath),
          language: related.language ?? candidate.language ?? null,
          category: related.category ?? candidate.category ?? null,
          content: String(related.content ?? "").slice(0, MAX_CONTEXT_CHARS),
        });
      }
    } catch {
      // A single unreadable mapped file must not turn an objective source
      // selection into a backend crash. We can still return unresolved.
    }
  }

  const candidateContexts = uniqueByPath(relatedSources).slice(0, MAX_CANDIDATES);
  if (candidateContexts.length === 0 || !String(aiConfig.gemini.apiKey ?? "").trim()) {
    return { outcome: "unresolved", filePath: "", reason: "The failure is mapped to an observed test/config location, but no strongly related production-source context is available for safe automatic refinement.", confidence: "medium", evidencePaths: mappedFailureSites.map((item) => item.filePath).filter(Boolean), selectionMethod: "insufficient-source-context", metrics: null };
  }

  const prompt = buildGeminiObjectiveRefinementTargetPrompt({
    repositorySummary: repositorySummary(resolvedMetadata, candidates),
    failures,
    observedContexts: observed.map((item) => `FILE: ${item.filePath}\nFAILURE: ${item.failure}\n${item.source}`).join("\n\n"),
    candidateSources: candidateContexts.map((item) => `FILE: ${item.filePath}\nLANGUAGE: ${item.language ?? "unknown"}\n${item.content}`).join("\n\n"),
  });

  const startedAt = Date.now();
  try {
    const [clientModule, schemaModule] = await Promise.all([
      import("../clients/geminiClient.js"),
      import("../schemas/geminiObjectiveRefinementTargetSchema.js"),
    ]);
    const interaction = await scheduleGeminiRequest({
      operation: `objective-refinement-target:${analysisId}`,
      request: () => withTimeout({
        provider: "gemini",
        timeoutMs: aiConfig.providerTimeoutMs,
        promise: clientModule.geminiClient.interactions.create({
          model: aiConfig.gemini.model,
          input: prompt,
          store: false,
          generation_config: {
            max_output_tokens: Number(process.env.GEMINI_OBJECTIVE_REFINEMENT_TARGET_MAX_OUTPUT_TOKENS ?? 1600),
            thinking_level: "minimal",
          },
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema: schemaModule.geminiObjectiveRefinementTargetJsonSchema,
          },
        }),
      }),
    });
    const text = String(interaction?.output_text ?? "").trim();
    if (!text) throw new Error("Gemini objective refinement target selector returned no output.");
    const parsed = JSON.parse(text);
    const validated = schemaModule.geminiObjectiveRefinementTargetResultSchema.safeParse(parsed);
    if (!validated.success) throw new Error("Gemini objective refinement target selector failed schema validation.");
    const value = validated.data;
    const candidateMap = new Map(candidateContexts.map((item) => [portable(item.filePath).toLowerCase(), portable(item.filePath)]));
    const selected = candidateMap.get(portable(value.filePath).toLowerCase()) ?? null;
    if (value.outcome !== "refine" || !selected) {
      return {
        outcome: "unresolved",
        filePath: "",
        reason: String(value.reason || "No safe production source target could be established.").slice(0, 1000),
        confidence: value.confidence,
        evidencePaths: value.evidencePaths.map(portable).filter(Boolean).slice(0, 12),
        selectionMethod: "gemini-context-correlation",
        metrics: { executionTimeMs: Date.now() - startedAt, usage: interaction?.usage ?? null },
      };
    }
    return {
      outcome: "refine",
      filePath: selected,
      reason: String(value.reason || "Selected from repository source relationships and current objective failure evidence.").slice(0, 1000),
      confidence: value.confidence,
      evidencePaths: value.evidencePaths.map(portable).filter(Boolean).slice(0, 12),
      selectionMethod: "gemini-context-correlation",
      metrics: { executionTimeMs: Date.now() - startedAt, usage: interaction?.usage ?? null },
    };
  } catch (error) {
    return {
      outcome: "unresolved",
      filePath: "",
      reason: error?.message ?? "Objective refinement target selection failed.",
      confidence: "low",
      evidencePaths: mappedFailureSites.map((item) => item.filePath).filter(Boolean),
      selectionMethod: "selector-error",
      metrics: { executionTimeMs: Date.now() - startedAt, error: { code: error?.code ?? "OBJECTIVE_REFINEMENT_SELECTOR_FAILED", message: error?.message ?? "Selector failed." } },
    };
  }
}
