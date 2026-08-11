import test from "node:test";
import assert from "node:assert/strict";

import {
  detectProgrammingLanguage,
  detectProgrammingLanguageFromPath,
  isProgrammingSourceFile,
} from "../src/services/programmingLanguageRegistryService.js";

test("recognises common and cross-platform programming languages", () => {
  const cases = [
    ["src/main.cpp", "cpp"],
    ["src/main.c", "c"],
    ["src/App.cs", "csharp"],
    ["src/main.rs", "rust"],
    ["src/main.go", "go"],
    ["src/main.swift", "swift"],
    ["src/main.dart", "dart"],
    ["src/Main.kt", "kotlin"],
    ["src/Main.scala", "scala"],
    ["src/app.ex", "elixir"],
    ["src/app.erl", "erlang"],
    ["src/Main.hs", "haskell"],
    ["src/main.f90", "fortran"],
    ["src/main.cob", "cobol"],
    ["src/main.sol", "solidity"],
    ["scripts/deploy.ps1", "powershell"],
    ["scripts/install.sh", "shell"],
  ];

  for (const [filePath, language] of cases) {
    assert.equal(detectProgrammingLanguageFromPath(filePath), language, filePath);
    assert.equal(isProgrammingSourceFile(filePath), true, filePath);
  }
});

test("detects extensionless source from shebang", () => {
  assert.equal(
    detectProgrammingLanguage({
      filePath: "tools/release",
      sampleText: "#!/usr/bin/env python3\nprint('release')\n",
    }),
    "python",
  );
});

test("detects unusual extension using conservative code structure", () => {
  const language = detectProgrammingLanguage({
    filePath: "src/program.qsrc",
    sampleText: [
      "fn main() {",
      "  let value = 1;",
      "  if value > 0 {",
      "    return;",
      "  }",
      "}",
    ].join("\n"),
  });

  assert.equal(language, "unknown-programming");
  assert.equal(
    isProgrammingSourceFile("src/program.qsrc", {
      category: "source",
      language,
    }),
    true,
  );
});
