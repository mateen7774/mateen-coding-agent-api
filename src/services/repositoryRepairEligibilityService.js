import {
  PROGRAMMING_EXTENSIONS,
  isProgrammingSourceFile,
} from "./programmingLanguageRegistryService.js";

export {
  PROGRAMMING_EXTENSIONS,
  isProgrammingSourceFile,
};

/*
 * =========================================================
 * CENTRAL AUTOMATIC-REPAIR ELIGIBILITY
 * =========================================================
 *
 * Analysis, acceptance and repair use the same language registry.
 * Fresh Gemini repair is broader than deterministic anchor repair,
 * but this legacy eligibility helper remains strict about exact anchors.
 */

export function getRepairOriginalCode(issue) {
  if (
    typeof issue?.repairOriginalCode === "string" &&
    issue.repairOriginalCode.trim().length > 0
  ) {
    return issue.repairOriginalCode;
  }

  if (
    typeof issue?.engineeringDetails?.repairOriginalCode === "string" &&
    issue.engineeringDetails.repairOriginalCode.trim().length > 0
  ) {
    return issue.engineeringDetails.repairOriginalCode;
  }

  if (
    typeof issue?.securityDetails?.repairOriginalCode === "string" &&
    issue.securityDetails.repairOriginalCode.trim().length > 0
  ) {
    return issue.securityDetails.repairOriginalCode;
  }

  return "";
}

export function getAutomaticRepairEligibility(issue) {
  if (!issue) {
    return {
      safe: false,
      reason: "issue-missing",
    };
  }

  if (!isProgrammingSourceFile(issue.filePath)) {
    return {
      safe: false,
      reason: "not-programming-source-file",
    };
  }

  if (issue.repairConflict === true) {
    return {
      safe: false,
      reason: "repair-conflict",
    };
  }

  const replacementCode =
    typeof issue.replacementCode === "string"
      ? issue.replacementCode.trim()
      : "";

  if (!replacementCode) {
    return {
      safe: false,
      reason: "replacement-code-missing",
    };
  }

  const repairOriginalCode =
    getRepairOriginalCode(issue).trim();

  if (!repairOriginalCode) {
    return {
      safe: false,
      reason: "repair-original-code-missing",
    };
  }

  if (repairOriginalCode.includes("[REDACTED")) {
    return {
      safe: false,
      reason: "repair-source-redacted",
    };
  }

  if (repairOriginalCode === replacementCode) {
    return {
      safe: false,
      reason: "replacement-identical-to-original",
    };
  }

  return {
    safe: true,
    reason: null,
  };
}

export function isIssueSafeForAutomaticRepair(issue) {
  return getAutomaticRepairEligibility(issue).safe;
}
