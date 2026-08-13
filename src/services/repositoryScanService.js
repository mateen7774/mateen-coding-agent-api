import path from "node:path";
import {
  open,
  readdir,
  stat,
} from "node:fs/promises";

import { storagePaths } from "../config/storagePaths.js";
import { AppError } from "../utils/AppError.js";
import {
  detectProgrammingLanguage,
} from "./programmingLanguageRegistryService.js";

const MAX_SCANNED_FILES = 20_000;

/*
 * 1 MB se bari individual text file ko filhaal
 * AI context mein include nahi karenge.
 */
const MAX_ANALYSIS_FILE_BYTES = 1 * 1024 * 1024;

const BINARY_SAMPLE_SIZE = 8 * 1024;

const IGNORED_DIRECTORY_NAMES = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",

  "dist",
  "build",
  "coverage",
  ".coverage",
  "target",
  "out",
  "bin",
  "obj",

  "vendor",
  "venv",
  ".venv",
  ".ai-agent-venv",
  ".ai-agent-test-build",
  ".ai-agent-bundle",
  "env",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",

  ".gradle",
  ".idea",
  ".vscode",
  ".next",
  ".nuxt",
  ".cache",

  // Local/private project settings
  "private",
  ".private",

  "__macosx",
]);
const PACKAGING_JUNK_FILES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
]);

/*
 * Evaluation metadata must remain available to the benchmark evaluator,
 * but it must never be exposed to Gemini/Claude analysis context.
 * Otherwise the model could read the ground-truth answers and contaminate
 * precision/recall measurements.
 */
const ANALYSIS_EXCLUDED_METADATA_FILES = new Set([
  ".ai-agent-benchmark.json",
]);

const CONFIGURATION_EXTENSIONS = new Set([
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".properties",
  ".ini",
  ".conf",
  ".config",
  ".gradle",
  ".lock",
  ".sh",
  ".bat",
  ".cmd",
  ".ps1",
  ".cmake",
  ".mk",
  ".mak",
  ".csproj",
  ".fsproj",
  ".vbproj",
  ".vcxproj",
  ".sln",
  ".gemspec",
  ".podspec",
  ".cabal",
  ".nimble",
  ".rockspec",
  ".tf",
  ".tfvars",
]);

const CONFIGURATION_FILE_NAMES = new Set([
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "jsconfig.json",
  "vite.config.js",
  "vite.config.ts",
  "webpack.config.js",
  "eslint.config.js",
  "eslint.config.mjs",
  ".eslintrc",
  ".eslintrc.json",
  ".prettierrc",
  ".prettierrc.json",
  "requirements.txt",
  "requirements-dev.txt",
  "pyproject.toml",
  "pipfile",
  "pipfile.lock",
  "poetry.lock",
  "setup.py",
  "setup.cfg",
  "tox.ini",
  "pytest.ini",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "gradle.properties",
  "dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "makefile",
  "cmakelists.txt",
  "cargo.toml",
  "cargo.lock",
  "go.mod",
  "go.sum",
  "composer.json",
  "composer.lock",
  "gemfile",
  "gemfile.lock",
  "mix.exs",
  "mix.lock",
  "rebar.config",
  "rebar.lock",
  "pubspec.yaml",
  "pubspec.lock",
  "package.swift",
  "package.resolved",
  "build.zig",
  "build.zig.zon",
  "dub.json",
  "dub.sdl",
  "stack.yaml",
  "cabal.project",
  "project.clj",
  "deps.edn",
  "build.sbt",
  "deno.json",
  "deno.jsonc",
  "bun.lock",
  "bun.lockb",
]);


const GENERIC_CONFIGURATION_NAME_RE = /(?:^|[._-])(?:build|buildspec|project|workspace|manifest|module|modules|deps|dependencies|requirements|lock|toolchain|task|tasks|config|settings|environment|container|devcontainer|docker|compose|ci|pipeline|workflow|meson|bazel|buck|ninja|flake|shell)(?:$|[._-])|^(?:justfile|taskfile(?:\.ya?ml)?|makefile|dockerfile(?:\..+)?|workspace|build(?:\..+)?)$/i;

function isLikelyGenericConfigurationFile(fileName, sampleText = "") {
  const lowerName = String(fileName ?? "").toLowerCase();
  if (!lowerName || !GENERIC_CONFIGURATION_NAME_RE.test(lowerName)) return false;
  const text = String(sampleText ?? "");
  // Empty configuration files are still valid evidence. Otherwise reject
  // content with control bytes so an unknown binary format is not promoted
  // into AI context merely because its filename looks like a build file.
  return !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text);
}

const SENSITIVE_FILE_NAMES = new Set([
  ".env",
  "id_rsa",
  "id_dsa",
  "id_ed25519",
  "credentials.json",
  "service-account.json",
  "serviceaccount.json",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".keystore",
  ".jks",
]);

function toPortablePath(filePath) {
  return filePath.split(path.sep).join("/");
}

function isIgnoredDirectory(directoryName) {
  return IGNORED_DIRECTORY_NAMES.has(
    directoryName.toLowerCase(),
  );
}

function isPackagingJunkFile(fileName) {
  return PACKAGING_JUNK_FILES.has(
    fileName.toLowerCase(),
  );
}

function isAnalysisExcludedMetadataFile(fileName) {
  return ANALYSIS_EXCLUDED_METADATA_FILES.has(
    fileName.toLowerCase(),
  );
}

function isSensitiveFile(fileName) {
  const lowerName = fileName.toLowerCase();
  const extension = path.extname(lowerName);

  if (SENSITIVE_FILE_NAMES.has(lowerName)) {
    return true;
  }

  if (
    lowerName.startsWith(".env.") &&
    lowerName !== ".env.example" &&
    lowerName !== ".env.sample" &&
    lowerName !== ".env.template"
  ) {
    return true;
  }

  return SENSITIVE_EXTENSIONS.has(extension);
}

function isTestFile(relativePath, fileName) {
  const portablePath = toPortablePath(
    relativePath,
  ).toLowerCase();

  const lowerName = fileName.toLowerCase();

  const pathSegments = portablePath.split("/");

  const testDirectoryNames = new Set([
    "test",
    "tests",
    "__tests__",
    "spec",
    "specs",
  ]);

  if (
    pathSegments.some((segment) =>
      testDirectoryNames.has(segment),
    )
  ) {
    return true;
  }

  return (
    lowerName.startsWith("test_") ||
    lowerName.endsWith("_test.py") ||
    lowerName.includes(".test.") ||
    lowerName.includes(".spec.") ||
    portablePath.includes("/src/test/")
  );
}

function isDocumentationFile(fileName) {
  const lowerName = fileName.toLowerCase();
  const extension = path.extname(lowerName);

  return (
    lowerName.startsWith("readme") ||
    lowerName.startsWith("license") ||
    lowerName.startsWith("changelog") ||
    lowerName.startsWith("contributing") ||
    extension === ".md" ||
    extension === ".mdx" ||
    extension === ".rst"
  );
}

function isRuntimeLogFile(fileName) {
  const lowerName = fileName.toLowerCase();
  const extension = path.extname(lowerName);

  return (
    extension === ".log" ||
    lowerName === "stderr.txt" ||
    lowerName === "stdout.txt" ||
    lowerName.includes("error.log") ||
    lowerName.includes("test-output")
  );
}

function classifyFile(
  relativePath,
  fileName,
  sampleText = "",
) {
  const lowerName = fileName.toLowerCase();
  const extension = path.extname(lowerName);
  const language = detectProgrammingLanguage({
    filePath: relativePath,
    sampleText,
  });

  /*
   * Programming source detection comes first so languages such as
   * C/C++, Rust, Go, C#, Swift, Dart, shell, etc. are not mistaken
   * for unsupported/config-only files.
   */
  if (
    language &&
    isTestFile(relativePath, fileName)
  ) {
    return {
      category: "test",
      language,
    };
  }

  if (language) {
    return {
      category: "source",
      language,
    };
  }

  if (isRuntimeLogFile(fileName)) {
    return {
      category: "runtime-log",
      language: null,
    };
  }

  if (isDocumentationFile(fileName)) {
    return {
      category: "documentation",
      language: null,
    };
  }

  if (
    CONFIGURATION_FILE_NAMES.has(lowerName) ||
    CONFIGURATION_EXTENSIONS.has(extension) ||
    isLikelyGenericConfigurationFile(fileName, sampleText)
  ) {
    return {
      category: "configuration",
      language: null,
    };
  }

  return null;
}

async function isProbablyBinary(filePath) {
  const fileHandle = await open(filePath, "r");

  try {
    const sample = Buffer.alloc(
      BINARY_SAMPLE_SIZE,
    );

    const { bytesRead } = await fileHandle.read(
      sample,
      0,
      sample.length,
      0,
    );

    if (bytesRead === 0) {
      return false;
    }

    const inspectedSample = sample.subarray(
      0,
      bytesRead,
    );

    /*
     * Null byte aam tor par binary content indicate karta hai.
     */
    return inspectedSample.includes(0);
  } finally {
    await fileHandle.close();
  }
}

async function readTextSample(
  filePath,
  maxBytes = 64 * 1024,
) {
  const fileHandle = await open(filePath, "r");

  try {
    const sample = Buffer.alloc(maxBytes);

    const { bytesRead } = await fileHandle.read(
      sample,
      0,
      sample.length,
      0,
    );

    return sample
      .subarray(0, bytesRead)
      .toString("utf8");
  } finally {
    await fileHandle.close();
  }
}

/*
 * ZIP kabhi is tarah hoti hai:
 *
 * project.zip
 * └── project/
 *     ├── src/
 *     └── package.json
 *
 * Ye function unnecessary outer wrapper folder ko detect karega.
 */
async function findRepositoryRoot(workspacePath) {
  let currentPath = workspacePath;
  let wrapperDepth = 0;

  while (wrapperDepth < 5) {
    const entries = await readdir(currentPath, {
      withFileTypes: true,
    });

    const relevantEntries = entries.filter(
      (entry) =>
        !isPackagingJunkFile(entry.name) &&
        !isAnalysisExcludedMetadataFile(entry.name) &&
        entry.name.toLowerCase() !== "__macosx",
    );

    const directories = relevantEntries.filter(
      (entry) => entry.isDirectory(),
    );

    const files = relevantEntries.filter(
      (entry) => entry.isFile(),
    );

    if (
      directories.length !== 1 ||
      files.length !== 0
    ) {
      break;
    }

    const onlyDirectory = directories[0];

    if (
      isIgnoredDirectory(onlyDirectory.name)
    ) {
      break;
    }

    currentPath = path.join(
      currentPath,
      onlyDirectory.name,
    );

    wrapperDepth += 1;
  }

  return currentPath;
}

function detectProjectTypes({
  markerFiles,
  languageCounts,
}) {
  const projectTypes = [];

  if (markerFiles.has("package.json")) {
    projectTypes.push("nodejs");
  }

  if (
    markerFiles.has("tsconfig.json") ||
    markerFiles.has("jsconfig.json") ||
    (languageCounts.typescript ?? 0) > 0 ||
    (languageCounts["typescript-react"] ?? 0) > 0
  ) {
    projectTypes.push("typescript");
  }

  if (
    markerFiles.has("requirements.txt") ||
    markerFiles.has("pyproject.toml") ||
    markerFiles.has("pipfile") ||
    markerFiles.has("setup.py") ||
    (languageCounts.python ?? 0) > 0
  ) {
    projectTypes.push("python");
  }

  if (markerFiles.has("pom.xml")) {
    projectTypes.push("java-maven");
  }

  if (
    markerFiles.has("build.gradle") ||
    markerFiles.has("build.gradle.kts")
  ) {
    projectTypes.push("java-gradle");
  }

  if (
    !projectTypes.some((type) =>
      type.startsWith("java"),
    ) &&
    (languageCounts.java ?? 0) > 0
  ) {
    projectTypes.push("java");
  }

  if (
    !projectTypes.includes("nodejs") &&
    (
      (languageCounts.javascript ?? 0) > 0 ||
      (languageCounts["javascript-react"] ?? 0) >
        0
    )
  ) {
    projectTypes.push("javascript");
  }

  return [...new Set(projectTypes)];
}

function determinePrimaryProjectType(projectTypes) {
  const priority = [
    "nodejs",
    "typescript",
    "python",
    "java-maven",
    "java-gradle",
    "java",
    "javascript",
  ];

  return (
    priority.find((type) =>
      projectTypes.includes(type),
    ) ?? "unknown"
  );
}

export async function scanRepository({
  repositoryId,
}) {
  const workspacePath = path.join(
    storagePaths.workspaces,
    repositoryId,
  );

  const repositoryRootPath =
    await findRepositoryRoot(workspacePath);

  const analysisFiles = [];
  const ignoredDirectories = [];
  const unsupportedFiles = [];
  const binaryFiles = [];
  const oversizedFiles = [];
  const sensitiveFiles = [];

  const categoryCounts = {
    source: 0,
    test: 0,
    configuration: 0,
    documentation: 0,
    "runtime-log": 0,
  };

  const languageCounts = {};
  const markerFiles = new Set();

  let totalFilesFound = 0;
  let totalDirectoriesVisited = 0;
  let totalCandidateBytes = 0;

  const directoriesToVisit = [
    repositoryRootPath,
  ];

  while (directoriesToVisit.length > 0) {
    const currentDirectory =
      directoriesToVisit.pop();

    totalDirectoriesVisited += 1;

    const entries = await readdir(
      currentDirectory,
      {
        withFileTypes: true,
      },
    );

    for (const entry of entries) {
      const absoluteEntryPath = path.join(
        currentDirectory,
        entry.name,
      );

      const relativeEntryPath = toPortablePath(
        path.relative(
          repositoryRootPath,
          absoluteEntryPath,
        ),
      );

      if (entry.isSymbolicLink()) {
        unsupportedFiles.push({
          path: relativeEntryPath,
          reason: "symbolic-link",
        });

        continue;
      }

      if (entry.isDirectory()) {
        if (isIgnoredDirectory(entry.name)) {
          ignoredDirectories.push(
            relativeEntryPath,
          );

          continue;
        }

        directoriesToVisit.push(
          absoluteEntryPath,
        );

        continue;
      }

      if (!entry.isFile()) {
        unsupportedFiles.push({
          path: relativeEntryPath,
          reason: "unsupported-entry-type",
        });

        continue;
      }

      if (
        isPackagingJunkFile(entry.name) ||
        isAnalysisExcludedMetadataFile(entry.name)
      ) {
        continue;
      }

      totalFilesFound += 1;

      if (totalFilesFound > MAX_SCANNED_FILES) {
        throw new AppError(
          `Repository contains more than ${MAX_SCANNED_FILES} files.`,
          413,
          "TOO_MANY_REPOSITORY_FILES",
        );
      }

      if (isSensitiveFile(entry.name)) {
        sensitiveFiles.push(
          relativeEntryPath,
        );

        continue;
      }

      const fileStats = await stat(
        absoluteEntryPath,
      );

      if (
        fileStats.size >
        MAX_ANALYSIS_FILE_BYTES
      ) {
        oversizedFiles.push({
          path: relativeEntryPath,
          sizeBytes: fileStats.size,
        });

        continue;
      }

      const binary = await isProbablyBinary(
        absoluteEntryPath,
      );

      if (binary) {
        binaryFiles.push(relativeEntryPath);
        continue;
      }

      /*
       * Read a bounded text sample only after size/binary safety checks.
       * Unknown programming extensions can now still be detected from
       * shebangs or conservative source-code structure.
       */
      const sampleText = await readTextSample(
        absoluteEntryPath,
      );

      const classification = classifyFile(
        relativeEntryPath,
        entry.name,
        sampleText,
      );

      if (!classification) {
        unsupportedFiles.push({
          path: relativeEntryPath,
          reason: "not-programming-or-supported-text",
        });

        continue;
      }

      const lowerFileName =
        entry.name.toLowerCase();

      if (
        CONFIGURATION_FILE_NAMES.has(
          lowerFileName,
        )
      ) {
        markerFiles.add(lowerFileName);
      }

      categoryCounts[
        classification.category
      ] += 1;

      if (classification.language) {
        languageCounts[
          classification.language
        ] =
          (
            languageCounts[
              classification.language
            ] ?? 0
          ) + 1;
      }

      totalCandidateBytes += fileStats.size;

      analysisFiles.push({
        path: relativeEntryPath,
        category: classification.category,
        language: classification.language,
        sizeBytes: fileStats.size,
      });
    }
  }

  const projectTypes = detectProjectTypes({
    markerFiles,
    languageCounts,
  });

  const projectRootRelative = toPortablePath(
    path.relative(
      workspacePath,
      repositoryRootPath,
    ),
  );

  return {
    repositoryId,
    status: "SCANNED",
    projectRoot:
      projectRootRelative || ".",
    primaryProjectType:
      determinePrimaryProjectType(projectTypes),
    detectedProjectTypes: projectTypes,
    statistics: {
      totalFilesFound,
      totalDirectoriesVisited,
      analysisFileCount:
        analysisFiles.length,
      totalCandidateBytes,
      categoryCounts,
      languageCounts,
      ignoredDirectoryCount:
        ignoredDirectories.length,
      unsupportedFileCount:
        unsupportedFiles.length,
      binaryFileCount: binaryFiles.length,
      oversizedFileCount:
        oversizedFiles.length,
      sensitiveFileCount:
        sensitiveFiles.length,
    },
    analysisFiles,
    ignoredDirectories,
    sensitiveFiles,
    binaryFiles,
    oversizedFiles,
    unsupportedFiles,
  };
}