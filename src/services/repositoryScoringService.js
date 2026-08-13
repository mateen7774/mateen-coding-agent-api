/*
 * =========================================================
 * REPOSITORY SCORING SERVICE
 * =========================================================
 *
 * Deterministic scoring.
 *
 * No Gemini/API call.
 * No token cost.
 *
 * Scores:
 *
 * - Overall
 * - Code Quality
 * - Security
 * - Performance
 * - Reliability
 * - Maintainability
 *
 * Scale:
 *
 * 0   = very poor
 * 100 = excellent
 *
 * Scoring is calculated file-by-file first,
 * then repository score is the average.
 *
 * This avoids unfairly penalising larger repositories
 * simply because they contain more files.
 */


/*
 * =========================================================
 * DIMENSIONS
 * =========================================================
 */

export const SCORE_DIMENSION =
  Object.freeze({
    QUALITY:
      "quality",

    SECURITY:
      "security",

    PERFORMANCE:
      "performance",

    RELIABILITY:
      "reliability",

    MAINTAINABILITY:
      "maintainability",
  });


/*
 * =========================================================
 * OVERALL SCORE WEIGHTS
 * =========================================================
 *
 * Total = 100%
 */

const DIMENSION_WEIGHTS =
  Object.freeze({
    quality:
      0.20,

    security:
      0.25,

    performance:
      0.15,

    reliability:
      0.20,

    maintainability:
      0.20,
  });


/*
 * =========================================================
 * SEVERITY PENALTIES
 * =========================================================
 *
 * Har issue apni severity ke mutabiq
 * relevant score ko reduce karega.
 */

const SEVERITY_PENALTY =
  Object.freeze({
    critical:
      25,

    high:
      15,

    medium:
      8,

    low:
      3,

    info:
      1,
  });


/*
 * =========================================================
 * SECURITY CATEGORY KEYWORDS
 * =========================================================
 */

const SECURITY_KEYWORDS = [
  "security",
  "injection",
  "xss",
  "csrf",
  "ssrf",

  "authentication",
  "authorization",
  "auth",

  "access-control",
  "permission",

  "secret",
  "credential",

  "token",
  "session",

  "crypto",
  "encryption",

  "file-security",
  "path-traversal",

  "sql-injection",
  "command-injection",

  "deserialization",

  "validation-security",

  "dependency-security",
];


/*
 * =========================================================
 * PERFORMANCE CATEGORY KEYWORDS
 * =========================================================
 */

const PERFORMANCE_KEYWORDS = [
  "performance",
  "speed",
  "efficiency",

  "latency",

  "memory",

  "cpu",

  "scalability",

  "resource-usage",

  "slow-query",

  "n-plus-one",

  "performance-bottleneck",
];


/*
 * =========================================================
 * RELIABILITY CATEGORY KEYWORDS
 * =========================================================
 */

const RELIABILITY_KEYWORDS = [
  "bug",
  "reliability",

  "correctness",

  "error-handling",

  "exception",

  "runtime",

  "race-condition",

  "data-integrity",

  "resource-leak",

  "failure-handling",
];


/*
 * =========================================================
 * QUALITY CATEGORY KEYWORDS
 * =========================================================
 */

const QUALITY_KEYWORDS = [
  "code-quality",

  "quality",

  "readability",

  "complexity",

  "testability",

  "testing",

  "style",

  "dead-code",

  "duplication",

  "consistency",
];


/*
 * =========================================================
 * MAINTAINABILITY CATEGORY KEYWORDS
 * =========================================================
 */

const MAINTAINABILITY_KEYWORDS = [
  "maintainability",

  "architecture",

  "modularity",

  "duplication",

  "complexity",

  "naming",

  "documentation",

  "dead-code",

  "design",

  "coupling",
];


/*
 * =========================================================
 * HELPERS
 * =========================================================
 */

function clampScore(
  value,
) {
  return Math.max(
    0,
    Math.min(
      100,
      Math.round(
        value,
      ),
    ),
  );
}


function normaliseString(
  value,
) {
  return typeof value ===
    "string"
    ? value
        .trim()
        .toLowerCase()
    : "";
}


function createEmptySeverityCounts() {
  return {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
}


function matchesKeyword(
  value,
  keywords,
) {
  const normalised =
    normaliseString(
      value,
    );

  return keywords.some(
    (keyword) =>
      normalised.includes(
        keyword,
      ),
  );
}


/*
 * =========================================================
 * SCORE BAND
 * =========================================================
 */

export function getScoreBand(
  score,
) {
  if (
    score === null ||
    score === undefined
  ) {
    return "not-scored";
  }

  if (score >= 90) {
    return "excellent";
  }

  if (score >= 80) {
    return "good";
  }

  if (score >= 70) {
    return "fair";
  }

  if (score >= 50) {
    return "needs-improvement";
  }

  return "poor";
}


/*
 * =========================================================
 * GET ISSUE CATEGORIES
 * =========================================================
 */

function getIssueCategories(
  issue,
) {
  const categories =
    Array.isArray(
      issue?.categories,
    )
      ? issue.categories
      : [];

  if (
    categories.length >
    0
  ) {
    return categories
      .filter(
        (category) =>
          typeof category ===
          "string",
      )
      .map(
        normaliseString,
      );
  }

  const primary =
    normaliseString(
      issue?.primaryCategory,
    );

  return primary
    ? [primary]
    : [];
}


/*
 * =========================================================
 * DETERMINE WHICH SCORE DIMENSIONS
 * AN ISSUE AFFECTS
 * =========================================================
 */

function getIssueDimensions(
  issue,
) {
  const dimensions =
    new Set();

  const categories =
    getIssueCategories(
      issue,
    );


  /*
   * =======================================================
   * SECURITY
   * =======================================================
   */

  const securityByCategory =
    categories.some(
      (category) =>
        matchesKeyword(
          category,
          SECURITY_KEYWORDS,
        ),
    );

  const securityByMetadata =
    Boolean(
      issue?.securityDetails ||
      issue?.cwe ||
      issue?.owaspCategory,
    );

  const securityByAnalysis =
    Array.isArray(
      issue?.analysisTypes,
    ) &&
    issue.analysisTypes.includes(
      "security",
    );

  if (
    securityByCategory ||
    securityByMetadata ||
    securityByAnalysis
  ) {
    dimensions.add(
      SCORE_DIMENSION.SECURITY,
    );
  }


  /*
   * =======================================================
   * PERFORMANCE
   * =======================================================
   */

  if (
    categories.some(
      (category) =>
        matchesKeyword(
          category,
          PERFORMANCE_KEYWORDS,
        ),
    )
  ) {
    dimensions.add(
      SCORE_DIMENSION.PERFORMANCE,
    );
  }


  /*
   * =======================================================
   * RELIABILITY
   * =======================================================
   */

  if (
    categories.some(
      (category) =>
        matchesKeyword(
          category,
          RELIABILITY_KEYWORDS,
        ),
    )
  ) {
    dimensions.add(
      SCORE_DIMENSION.RELIABILITY,
    );
  }


  /*
   * =======================================================
   * QUALITY
   * =======================================================
   */

  if (
    categories.some(
      (category) =>
        matchesKeyword(
          category,
          QUALITY_KEYWORDS,
        ),
    )
  ) {
    dimensions.add(
      SCORE_DIMENSION.QUALITY,
    );
  }


  /*
   * =======================================================
   * MAINTAINABILITY
   * =======================================================
   */

  if (
    categories.some(
      (category) =>
        matchesKeyword(
          category,
          MAINTAINABILITY_KEYWORDS,
        ),
    )
  ) {
    dimensions.add(
      SCORE_DIMENSION.MAINTAINABILITY,
    );
  }


  /*
   * =======================================================
   * FALLBACK
   * =======================================================
   *
   * Agar Engineering finding kisi known
   * category mein map nahi hui,
   * Code Quality score mein count hogi.
   */

  if (
    dimensions.size ===
    0
  ) {
    dimensions.add(
      SCORE_DIMENSION.QUALITY,
    );
  }


  return [
    ...dimensions,
  ];
}


/*
 * =========================================================
 * ISSUE PENALTY
 * =========================================================
 */

function getIssuePenalty(
  issue,
) {
  const severity =
    normaliseString(
      issue?.severity,
    );

  return (
    SEVERITY_PENALTY[
      severity
    ] ??
    SEVERITY_PENALTY.low
  );
}


/*
 * =========================================================
 * DIMENSION SCORE FOR ONE FILE
 * =========================================================
 */

function calculateFileDimensionScore({
  issues,
  dimension,
}) {
  let totalPenalty =
    0;

  let issueCount =
    0;

  const severityCounts =
    createEmptySeverityCounts();


  for (
    const issue
    of issues
  ) {
    const dimensions =
      getIssueDimensions(
        issue,
      );

    if (
      !dimensions.includes(
        dimension,
      )
    ) {
      continue;
    }


    issueCount +=
      1;


    const severity =
      normaliseString(
        issue?.severity,
      );


    if (
      Object.hasOwn(
        severityCounts,
        severity,
      )
    ) {
      severityCounts[
        severity
      ] +=
        1;
    }


    totalPenalty +=
      getIssuePenalty(
        issue,
      );
  }


  const score =
    clampScore(
      100 -
      totalPenalty,
    );


  return {
    score,

    band:
      getScoreBand(
        score,
      ),

    issueCount,

    penalty:
      totalPenalty,

    severityCounts,
  };
}


/*
 * =========================================================
 * OVERALL SCORE
 * =========================================================
 */

function calculateWeightedOverallScore(
  dimensions,
) {
  let total =
    0;


  for (
    const [
      dimension,
      weight,
    ]
    of Object.entries(
      DIMENSION_WEIGHTS,
    )
  ) {
    total +=
      dimensions[
        dimension
      ].score *
      weight;
  }


  return clampScore(
    total,
  );
}


/*
 * =========================================================
 * SCORE ONE FILE
 * =========================================================
 */

function calculateSingleFileScores(
  fileResult,
) {
  const issues =
    Array.isArray(
      fileResult?.findings,
    )
      ? fileResult.findings
      : Array.isArray(
          fileResult?.issues,
        )
        ? fileResult.issues
        : [];


  const dimensions = {
    quality:
      calculateFileDimensionScore({
        issues,

        dimension:
          SCORE_DIMENSION.QUALITY,
      }),

    security:
      calculateFileDimensionScore({
        issues,

        dimension:
          SCORE_DIMENSION.SECURITY,
      }),

    performance:
      calculateFileDimensionScore({
        issues,

        dimension:
          SCORE_DIMENSION.PERFORMANCE,
      }),

    reliability:
      calculateFileDimensionScore({
        issues,

        dimension:
          SCORE_DIMENSION.RELIABILITY,
      }),

    maintainability:
      calculateFileDimensionScore({
        issues,

        dimension:
          SCORE_DIMENSION.MAINTAINABILITY,
      }),
  };


  const overallScore =
    calculateWeightedOverallScore(
      dimensions,
    );


  return {
    filePath:
      fileResult.filePath,

    overallScore,

    overallBand:
      getScoreBand(
        overallScore,
      ),

    dimensions,
  };
}


/*
 * =========================================================
 * AVERAGE DIMENSION
 * =========================================================
 */

function averageDimension(
  fileScores,
  dimension,
) {
  if (
    fileScores.length ===
    0
  ) {
    return {
      score:
        null,

      band:
        "not-scored",

      issueCount:
        0,

      severityCounts:
        createEmptySeverityCounts(),
    };
  }


  let totalScore =
    0;

  let issueCount =
    0;

  const severityCounts =
    createEmptySeverityCounts();


  for (
    const file
    of fileScores
  ) {
    const dimensionResult =
      file.dimensions[
        dimension
      ];


    totalScore +=
      dimensionResult.score;


    issueCount +=
      dimensionResult.issueCount;


    for (
      const severity
      of Object.keys(
        severityCounts,
      )
    ) {
      severityCounts[
        severity
      ] +=
        dimensionResult
          .severityCounts[
            severity
          ] ??
        0;
    }
  }


  const score =
    clampScore(
      totalScore /
      fileScores.length,
    );


  return {
    score,

    band:
      getScoreBand(
        score,
      ),

    issueCount,

    severityCounts,
  };
}


/*
 * =========================================================
 * MAIN REPOSITORY SCORE
 * =========================================================
 */

export function calculateRepositoryScores({
  fileResults,
}) {
  const files =
    Array.isArray(
      fileResults,
    )
      ? fileResults
      : [];


  /*
   * No successful file analysis.
   */
  if (
    files.length ===
    0
  ) {
    return {
      scoringVersion:
        "1.0",

      overallScore:
        null,

      overallBand:
        "not-scored",

      filesScored:
        0,

      dimensions: {
        quality: {
          score: null,
          band: "not-scored",
        },

        security: {
          score: null,
          band: "not-scored",
        },

        performance: {
          score: null,
          band: "not-scored",
        },

        reliability: {
          score: null,
          band: "not-scored",
        },

        maintainability: {
          score: null,
          band: "not-scored",
        },
      },

      files:
        [],
    };
  }


  /*
   * First calculate every file.
   */
  const fileScores =
    files.map(
      calculateSingleFileScores,
    );


  /*
   * Repository dimensions =
   * average of file scores.
   */
  const dimensions = {
    quality:
      averageDimension(
        fileScores,
        SCORE_DIMENSION.QUALITY,
      ),

    security:
      averageDimension(
        fileScores,
        SCORE_DIMENSION.SECURITY,
      ),

    performance:
      averageDimension(
        fileScores,
        SCORE_DIMENSION.PERFORMANCE,
      ),

    reliability:
      averageDimension(
        fileScores,
        SCORE_DIMENSION.RELIABILITY,
      ),

    maintainability:
      averageDimension(
        fileScores,
        SCORE_DIMENSION.MAINTAINABILITY,
      ),
  };


  const overallScore =
    calculateWeightedOverallScore(
      dimensions,
    );


  return {
    /*
     * Dissertation/report reproducibility.
     */
    scoringVersion:
      "1.0",

    scale: {
      minimum:
        0,

      maximum:
        100,
    },

    weights: {
      ...DIMENSION_WEIGHTS,
    },

    severityPenalty: {
      ...SEVERITY_PENALTY,
    },


    /*
     * Main dashboard score.
     */
    overallScore,

    overallBand:
      getScoreBand(
        overallScore,
      ),

    filesScored:
      fileScores.length,


    /*
     * Dashboard category cards.
     */
    dimensions,


    /*
     * Per-file score.
     */
    files:
      fileScores,
  };
}