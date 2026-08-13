import path from "node:path";
import { readFile } from "node:fs/promises";
import { resolveNodePackageManager } from "./repositoryNodePackageManagerService.js";

function toAbsolutePath(repositoryRootPath, relativePath) {
  return path.join(
    repositoryRootPath,
    ...relativePath.split("/"),
  );
}

function combineDependencies(packageData) {
  return {
    ...(packageData.dependencies ?? {}),
    ...(packageData.devDependencies ?? {}),
    ...(packageData.peerDependencies ?? {}),
    ...(packageData.optionalDependencies ?? {}),
  };
}

function hasDependency(dependencies, packageName) {
  return Object.prototype.hasOwnProperty.call(
    dependencies,
    packageName,
  );
}

function detectPackageManager({ packageDirectory, allFilePaths, packageData = null }) {
  return resolveNodePackageManager({
    packageData,
    projectPath: packageDirectory,
    filePaths: [...allFilePaths],
  });
}

function determinePrimaryProjectType(
  detectedProjectTypes,
) {
  const priority = [
    "angular",
    "nextjs",
    "nuxt",
    "react",
    "vue",
    "svelte",
    "express",
    "nodejs",
    "typescript",
    "python",
    "java-maven",
    "java-gradle",
    "java",
    "kotlin",
    "cpp-cmake",
    "cpp",
    "c",
    "dotnet",
    "csharp",
    "go",
    "rust",
    "php",
    "ruby",
    "swift",
    "dart",
    "scala",
    "groovy",
    "elixir",
    "erlang",
    "haskell",
    "fsharp",
    "visual-basic",
    "r",
    "julia",
    "lua",
    "perl",
    "shell",
    "powershell",
    "solidity",
    "fortran",
    "cobol",
    "pascal",
    "assembly",
    "javascript",
    "generic",
  ];

  return (
    priority.find((type) =>
      detectedProjectTypes.includes(type),
    ) ?? "generic"
  );
}

export async function detectRepositoryProjects({
  repositoryRootPath,
  analysisFiles,
}) {
  const detectedTypes = new Set();
  const detectedLanguages = new Set();
  const packageProjects = [];
  const warnings = [];

  const allFilePaths = new Set(
    analysisFiles.map((file) =>
      file.path.toLowerCase(),
    ),
  );

  /*
   * Programming languages ko file extensions aur scanner
   * ke language result se detect karta hai.
   */
  for (const file of analysisFiles) {
    if (file.language) {
      detectedLanguages.add(file.language);
    }

    const languageToProjectType = {
      python: "python",
      java: "java",
      kotlin: "kotlin",
      typescript: "typescript",
      "typescript-react": "typescript",
      javascript: "javascript",
      "javascript-react": "javascript",
      vue: "vue",
      svelte: "svelte",
      c: "c",
      "c-header": "c",
      cpp: "cpp",
      "cpp-header": "cpp",
      "objective-c": "cpp",
      "objective-cpp": "cpp",
      csharp: "csharp",
      fsharp: "fsharp",
      "visual-basic": "visual-basic",
      go: "go",
      rust: "rust",
      php: "php",
      ruby: "ruby",
      swift: "swift",
      dart: "dart",
      scala: "scala",
      groovy: "groovy",
      elixir: "elixir",
      erlang: "erlang",
      haskell: "haskell",
      r: "r",
      julia: "julia",
      lua: "lua",
      perl: "perl",
      shell: "shell",
      bash: "shell",
      zsh: "shell",
      fish: "shell",
      powershell: "powershell",
      solidity: "solidity",
      fortran: "fortran",
      cobol: "cobol",
      pascal: "pascal",
      assembly: "assembly",
    };

    const projectType =
      languageToProjectType[file.language];

    if (projectType) {
      detectedTypes.add(projectType);
    }
  }

  /*
   * Important project marker files detect karta hai.
   */
  for (const file of analysisFiles) {
    const lowerFileName = path.posix
      .basename(file.path)
      .toLowerCase();

    if (lowerFileName === "angular.json") {
      detectedTypes.add("angular");
      detectedTypes.add("nodejs");
      detectedTypes.add("typescript");
    }

    if (
      lowerFileName === "vue.config.js" ||
      lowerFileName === "vue.config.cjs"
    ) {
      detectedTypes.add("vue");
      detectedTypes.add("nodejs");
    }

    if (
      lowerFileName === "next.config.js" ||
      lowerFileName === "next.config.mjs" ||
      lowerFileName === "next.config.ts"
    ) {
      detectedTypes.add("nextjs");
      detectedTypes.add("react");
      detectedTypes.add("nodejs");
    }

    if (
      lowerFileName === "nuxt.config.js" ||
      lowerFileName === "nuxt.config.ts"
    ) {
      detectedTypes.add("nuxt");
      detectedTypes.add("vue");
      detectedTypes.add("nodejs");
    }

    if (
      lowerFileName === "tsconfig.json" ||
      lowerFileName === "tsconfig.app.json" ||
      lowerFileName === "tsconfig.spec.json"
    ) {
      detectedTypes.add("typescript");
    }

    if (
      lowerFileName === "requirements.txt" ||
      lowerFileName === "requirements-dev.txt" ||
      lowerFileName === "pyproject.toml" ||
      lowerFileName === "pipfile" ||
      lowerFileName === "setup.py"
    ) {
      detectedTypes.add("python");
    }

    if (lowerFileName === "pom.xml") {
      detectedTypes.add("java");
      detectedTypes.add("java-maven");
    }

    if (
      lowerFileName === "build.gradle" ||
      lowerFileName === "build.gradle.kts"
    ) {
      detectedTypes.add("java");
      detectedTypes.add("java-gradle");
    }
  }

  /*
   * Cross-language build/project markers.
   */
  for (const file of analysisFiles) {
    const lowerFileName = path.posix
      .basename(file.path)
      .toLowerCase();

    if (lowerFileName === "cmakelists.txt") {
      detectedTypes.add("cpp");
      detectedTypes.add("cpp-cmake");
    }

    if (
      lowerFileName === "makefile" ||
      lowerFileName.endsWith(".mk")
    ) {
      if (detectedLanguages.has("cpp") || detectedLanguages.has("cpp-header")) {
        detectedTypes.add("cpp");
      }
      if (detectedLanguages.has("c") || detectedLanguages.has("c-header")) {
        detectedTypes.add("c");
      }
    }

    if (lowerFileName === "cargo.toml") {
      detectedTypes.add("rust");
    }

    if (lowerFileName === "go.mod") {
      detectedTypes.add("go");
    }

    if (lowerFileName === "composer.json") {
      detectedTypes.add("php");
    }

    if (lowerFileName === "gemfile") {
      detectedTypes.add("ruby");
    }

    if (lowerFileName === "package.swift") {
      detectedTypes.add("swift");
    }

    if (lowerFileName === "pubspec.yaml") {
      detectedTypes.add("dart");
    }

    if (
      lowerFileName.endsWith(".csproj") ||
      lowerFileName.endsWith(".fsproj") ||
      lowerFileName.endsWith(".vbproj") ||
      lowerFileName.endsWith(".sln")
    ) {
      detectedTypes.add("dotnet");
    }
  }

  /*
   * Har package.json read karta hai.
   * Monorepo mein multiple package.json bhi handle hongi.
   */
  const packageFiles = analysisFiles.filter(
    (file) =>
      path.posix
        .basename(file.path)
        .toLowerCase() === "package.json",
  );

  for (const packageFile of packageFiles) {
    const absolutePackagePath =
      toAbsolutePath(
        repositoryRootPath,
        packageFile.path,
      );

    const packageDirectory =
      path.posix.dirname(packageFile.path);

    try {
      const rawPackageJson = await readFile(
        absolutePackagePath,
        "utf8",
      );

      const packageData = JSON.parse(
        rawPackageJson.replace(/^\uFEFF/, ""),
      );

      const dependencies =
        combineDependencies(packageData);

      const packageTypes = new Set([
        "nodejs",
      ]);

      detectedTypes.add("nodejs");

      if (
        hasDependency(dependencies, "react") ||
        hasDependency(
          dependencies,
          "react-dom",
        )
      ) {
        packageTypes.add("react");
        detectedTypes.add("react");
      }

      if (
        hasDependency(
          dependencies,
          "@angular/core",
        )
      ) {
        packageTypes.add("angular");
        packageTypes.add("typescript");

        detectedTypes.add("angular");
        detectedTypes.add("typescript");
      }

      if (
        hasDependency(dependencies, "vue") ||
        hasDependency(
          dependencies,
          "@vue/runtime-core",
        )
      ) {
        packageTypes.add("vue");
        detectedTypes.add("vue");
      }

      if (
        hasDependency(dependencies, "next")
      ) {
        packageTypes.add("nextjs");
        packageTypes.add("react");

        detectedTypes.add("nextjs");
        detectedTypes.add("react");
      }

      if (
        hasDependency(dependencies, "nuxt")
      ) {
        packageTypes.add("nuxt");
        packageTypes.add("vue");

        detectedTypes.add("nuxt");
        detectedTypes.add("vue");
      }

      if (
        hasDependency(
          dependencies,
          "express",
        )
      ) {
        packageTypes.add("express");
        detectedTypes.add("express");
      }

      if (
        hasDependency(
          dependencies,
          "typescript",
        )
      ) {
        packageTypes.add("typescript");
        detectedTypes.add("typescript");
      }

      packageProjects.push({
        path: packageDirectory,

        packageName:
          packageData.name ?? null,

        packageVersion:
          packageData.version ?? null,

        private:
          packageData.private ?? false,

        packageManager:
          detectPackageManager({
            packageDirectory,
            allFilePaths,
            packageData,
          }),

        projectTypes: [
          ...packageTypes,
        ],

        availableScripts:
          packageData.scripts &&
          typeof packageData.scripts ===
            "object"
            ? Object.keys(
                packageData.scripts,
              )
            : [],
      });
    } catch (error) {
      warnings.push({
        file: packageFile.path,
        code: "INVALID_PACKAGE_JSON",
        message: error.message,
      });
    }
  }

  if (detectedTypes.size === 0) {
    detectedTypes.add("generic");
  }

  const detectedProjectTypes = [
    ...detectedTypes,
  ];

  return {
    primaryProjectType:
      determinePrimaryProjectType(
        detectedProjectTypes,
      ),

    detectedProjectTypes,

    detectedLanguages: [
      ...detectedLanguages,
    ],

    packageProjectCount:
      packageProjects.length,

    packageProjects,

    analysisMode:
      detectedProjectTypes.includes(
        "generic",
      )
        ? "generic"
        : "specialised",

    warnings,
  };
}