import path from "node:path";

/*
 * =========================================================
 * UNIVERSAL PROGRAMMING-LANGUAGE REGISTRY
 * =========================================================
 *
 * Goal:
 * A repository must not be rejected just because its source language
 * was not in a tiny hard-coded whitelist.
 *
 * Detection order:
 * 1. Known source filename (Jenkinsfile, Vagrantfile, ...)
 * 2. Known programming extension
 * 3. Shebang (#!/usr/bin/env python, bash, node, ...)
 * 4. Conservative source-code heuristic for unusual/unknown extensions
 *
 * Binary/private/generated-file safety stays outside this service.
 */

export const PROGRAMMING_EXTENSION_TO_LANGUAGE = new Map([
  // JavaScript / TypeScript ecosystem
  [".js", "javascript"],
  [".jsx", "javascript-react"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".ts", "typescript"],
  [".tsx", "typescript-react"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".vue", "vue"],
  [".svelte", "svelte"],
  [".astro", "astro"],
  [".html", "html"],
  [".htm", "html"],
  [".css", "css"],
  [".scss", "scss"],
  [".sass", "sass"],
  [".less", "less"],

  // Python and Python-family
  [".py", "python"],
  [".pyw", "python"],
  [".pyi", "python"],
  [".pyx", "cython"],
  [".pxd", "cython"],
  [".pxi", "cython"],

  // JVM
  [".java", "java"],
  [".kt", "kotlin"],
  [".kts", "kotlin"],
  [".scala", "scala"],
  [".sc", "scala"],
  [".groovy", "groovy"],
  [".gvy", "groovy"],
  [".gy", "groovy"],
  [".gsh", "groovy"],
  [".clj", "clojure"],
  [".cljs", "clojurescript"],
  [".cljc", "clojure"],
  [".edn", "clojure-edn"],

  // C / C++ / Objective-C
  [".c", "c"],
  [".h", "c-header"],
  [".i", "c-preprocessed"],
  [".cc", "cpp"],
  [".cp", "cpp"],
  [".cpp", "cpp"],
  [".cxx", "cpp"],
  [".c++", "cpp"],
  [".hh", "cpp-header"],
  [".hpp", "cpp-header"],
  [".hxx", "cpp-header"],
  [".h++", "cpp-header"],
  [".ipp", "cpp"],
  [".inl", "cpp"],
  [".tpp", "cpp"],
  [".m", "objective-c"],
  [".mm", "objective-cpp"],

  // .NET
  [".cs", "csharp"],
  [".csx", "csharp"],
  [".fs", "fsharp"],
  [".fsx", "fsharp"],
  [".fsi", "fsharp"],
  [".vb", "visual-basic"],
  [".vbs", "visual-basic-script"],

  // Go / Rust / Zig / Nim / Crystal
  [".go", "go"],
  [".rs", "rust"],
  [".zig", "zig"],
  [".nim", "nim"],
  [".nims", "nim"],
  [".cr", "crystal"],

  // Apple / mobile
  [".swift", "swift"],
  [".dart", "dart"],

  // Web/server scripting
  [".php", "php"],
  [".php3", "php"],
  [".php4", "php"],
  [".php5", "php"],
  [".phtml", "php"],
  [".rb", "ruby"],
  [".rake", "ruby"],
  [".erb", "ruby-erb"],
  [".pl", "perl"],
  [".pm", "perl"],
  [".t", "perl"],
  [".lua", "lua"],
  [".tcl", "tcl"],
  [".r", "r"],
  [".R", "r"],
  [".jl", "julia"],

  // Shells / command languages
  [".sh", "shell"],
  [".bash", "bash"],
  [".zsh", "zsh"],
  [".fish", "fish"],
  [".ksh", "ksh"],
  [".csh", "csh"],
  [".tcsh", "tcsh"],
  [".ps1", "powershell"],
  [".psm1", "powershell"],
  [".psd1", "powershell"],
  [".bat", "batch"],
  [".cmd", "batch"],
  [".nu", "nushell"],
  [".awk", "awk"],
  [".sed", "sed"],

  // Functional / BEAM
  [".ex", "elixir"],
  [".exs", "elixir"],
  [".erl", "erlang"],
  [".hrl", "erlang-header"],
  [".hs", "haskell"],
  [".lhs", "haskell"],
  [".ml", "ocaml"],
  [".mli", "ocaml"],
  [".re", "reason"],
  [".rei", "reason"],
  [".elm", "elm"],
  [".purs", "purescript"],
  [".gleam", "gleam"],

  // Lisp family
  [".lisp", "common-lisp"],
  [".lsp", "lisp"],
  [".cl", "common-lisp"],
  [".el", "emacs-lisp"],
  [".scm", "scheme"],
  [".ss", "scheme"],
  [".rkt", "racket"],

  // Systems / scientific / legacy
  [".f", "fortran"],
  [".for", "fortran"],
  [".f77", "fortran"],
  [".f90", "fortran"],
  [".f95", "fortran"],
  [".f03", "fortran"],
  [".f08", "fortran"],
  [".cob", "cobol"],
  [".cbl", "cobol"],
  [".cpy", "cobol-copybook"],
  [".pas", "pascal"],
  [".pp", "pascal"],
  [".dpr", "delphi"],
  [".asm", "assembly"],
  [".s", "assembly"],
  [".inc", "assembly-include"],
  [".v", "verilog"],
  [".vh", "verilog"],
  [".sv", "systemverilog"],
  [".svh", "systemverilog"],
  [".vhd", "vhdl"],
  [".vhdl", "vhdl"],
  [".adb", "ada"],
  [".ads", "ada"],
  [".d", "d"],

  // Data / query / smart-contract / infra languages
  [".sql", "sql"],
  [".sol", "solidity"],
  [".vy", "vyper"],
  [".move", "move"],
  [".clar", "clarity"],
  [".graphql", "graphql"],
  [".gql", "graphql"],
  [".proto", "protobuf"],
  [".thrift", "thrift"],
  [".wat", "webassembly-text"],
  [".wast", "webassembly-text"],

  // MATLAB / Mathematica / SAS / statistical
  [".matlab", "matlab"],
  [".mlx", "matlab-live"],
  [".wl", "wolfram-language"],
  [".wls", "wolfram-language"],
  [".sas", "sas"],
  [".do", "stata"],
  [".ado", "stata"],

  // Game / scripting / education
  [".gd", "gdscript"],
  [".gdshader", "godot-shader"],
  [".hx", "haxe"],
  [".coffee", "coffeescript"],
  [".litcoffee", "coffeescript"],
  [".io", "io"],
  [".factor", "factor"],
  [".forth", "forth"],
  [".4th", "forth"],
  [".logo", "logo"],
  [".pro", "prolog"],
  [".prolog", "prolog"],

  // Templates that can contain executable source logic
  [".ejs", "javascript-template"],
  [".hbs", "handlebars"],
  [".mustache", "mustache"],
  [".twig", "twig"],
  [".jinja", "jinja"],
  [".jinja2", "jinja"],

  // Starlark / Bazel
  [".bzl", "starlark"],
  [".star", "starlark"],
]);

export const PROGRAMMING_EXTENSIONS = new Set(
  [...PROGRAMMING_EXTENSION_TO_LANGUAGE.keys()].map((extension) =>
    extension.toLowerCase(),
  ),
);

const PROGRAMMING_SPECIAL_FILE_NAMES = new Map([
  ["jenkinsfile", "groovy"],
  ["vagrantfile", "ruby"],
  ["rakefile", "ruby"],
  ["guardfile", "ruby"],
  ["capfile", "ruby"],
  ["sconstruct", "python"],
  ["sconscript", "python"],
  ["snakefile", "python"],
  ["wscript", "python"],
  ["build", "starlark"],
  ["workspace", "starlark"],
  ["buck", "starlark"],
]);

const NON_PROGRAMMING_TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".rst",
  ".adoc",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".ini",
  ".conf",
  ".config",
  ".properties",
  ".lock",
  ".log",
  ".env",
]);

function normaliseExtension(filePath) {
  return path.extname(String(filePath ?? "")).toLowerCase();
}

export function detectProgrammingLanguageFromPath(filePath) {
  const fileName = path.basename(String(filePath ?? "")).toLowerCase();

  const special = PROGRAMMING_SPECIAL_FILE_NAMES.get(fileName);
  if (special) {
    return special;
  }

  return PROGRAMMING_EXTENSION_TO_LANGUAGE.get(
    normaliseExtension(filePath),
  ) ?? null;
}

export function detectProgrammingLanguageFromShebang(sampleText) {
  if (typeof sampleText !== "string" || !sampleText.startsWith("#!")) {
    return null;
  }

  const firstLine = sampleText.split(/\r?\n/, 1)[0].toLowerCase();

  const matchers = [
    [/\bpython(?:2|3)?\b/, "python"],
    [/\bnode\b|\bdeno\b|\bbun\b/, "javascript"],
    [/\bruby\b/, "ruby"],
    [/\bperl\b/, "perl"],
    [/\bphp\b/, "php"],
    [/\bbash\b/, "bash"],
    [/\bzsh\b/, "zsh"],
    [/\bfish\b/, "fish"],
    [/\bksh\b/, "ksh"],
    [/\bpwsh\b|\bpowershell\b/, "powershell"],
    [/\blua\b/, "lua"],
    [/\brscript\b/, "r"],
    [/\bjulia\b/, "julia"],
    [/\bgroovy\b/, "groovy"],
    [/\bscala\b/, "scala"],
    [/\bkotlin\b/, "kotlin"],
    [/\bswift\b/, "swift"],
    [/\bdart\b/, "dart"],
    [/\belixir\b/, "elixir"],
    [/\bescript\b/, "erlang"],
    [/\bawk\b/, "awk"],
    [/\b(?:sh|dash)\b/, "shell"],
  ];

  for (const [pattern, language] of matchers) {
    if (pattern.test(firstLine)) {
      return language;
    }
  }

  return null;
}

function hasStrongLanguageSignature(text) {
  const signatures = [
    /\bIDENTIFICATION\s+DIVISION\b/i,
    /\bPROCEDURE\s+DIVISION\b/i,
    /\bimplicit\s+none\b/i,
    /\bsubroutine\s+[A-Za-z_]\w*/i,
    /\bend\s+program\b/i,
    /\bdefmodule\s+[A-Z]/,
    /-module\s*\(/,
    /\bmodule\s+[A-Z]\w*\s+where\b/,
    /\(def(?:un|n|ine|macro)\b/i,
    /\bnamespace\s+[A-Za-z_]\w*/,
    /#\s*include\s*[<"]/,
    /\busing\s+namespace\s+std\b/,
    /\bfn\s+main\s*\(/,
    /\bfunc\s+main\s*\(/,
    /\bpackage\s+main\b/,
    /\bpragma\s+solidity\b/,
    /\bcontract\s+[A-Za-z_]\w*/,
    /\bentity\s+[A-Za-z_]\w*\s+is\b/i,
    /\barchitecture\s+[A-Za-z_]\w*\s+of\b/i,
    /\bmodule\s+[A-Za-z_]\w*\s*\(/,
    /\bsection\s+\.text\b/i,
    /\bglobal\s+_?start\b/i,
    /\bdef\s+[A-Za-z_]\w*\s*\(/,
    /\bclass\s+[A-Za-z_]\w*(?:\s+extends\s+\w+)?\s*[{:]/,
    /\bfunction\s+[A-Za-z_$]\w*\s*\(/,
  ];

  return signatures.some((pattern) => pattern.test(text));
}

export function looksLikeProgrammingSource(sampleText, filePath = "") {
  if (typeof sampleText !== "string") {
    return false;
  }

  const text = sampleText.replace(/^\uFEFF/, "").slice(0, 64_000);
  const trimmed = text.trim();

  if (!trimmed) {
    return false;
  }

  if (detectProgrammingLanguageFromShebang(trimmed)) {
    return true;
  }

  const extension = normaliseExtension(filePath);
  if (NON_PROGRAMMING_TEXT_EXTENSIONS.has(extension)) {
    return false;
  }

  if (hasStrongLanguageSignature(trimmed)) {
    return true;
  }

  const lines = trimmed.split(/\r?\n/).slice(0, 400);

  let score = 0;

  const keywordPatterns = [
    /\b(import|export|include|require|package|namespace|module|use)\b/,
    /\b(class|interface|struct|enum|trait|record|object)\b/,
    /\b(function|def|fn|func|sub|procedure|method|lambda)\b/,
    /\b(if|else|elif|elseif|switch|case|match|when)\b/,
    /\b(for|foreach|while|loop|until)\b/,
    /\b(return|yield|await|async|throw|raise|try|catch|except)\b/,
    /\b(public|private|protected|static|const|let|var|mutable|final)\b/,
  ];

  for (const pattern of keywordPatterns) {
    if (pattern.test(trimmed)) {
      score += 1;
    }
  }

  const codePunctuationLines = lines.filter((line) =>
    /[{}();]|=>|->|:=|::|\$\w+|\b[A-Za-z_]\w*\s*=/.test(line),
  ).length;

  if (codePunctuationLines >= 2) score += 1;
  if (codePunctuationLines >= 6) score += 1;

  const commentLines = lines.filter((line) =>
    /^\s*(?:\/\/|#|\/\*|\*|--|;)/.test(line),
  ).length;

  if (commentLines >= 2 && codePunctuationLines >= 2) {
    score += 1;
  }

  const proseLikeLines = lines.filter((line) => {
    const value = line.trim();
    return (
      value.length > 60 &&
      /[.!?]$/.test(value) &&
      !/[{}();=<>]/.test(value)
    );
  }).length;

  if (proseLikeLines > Math.max(4, lines.length * 0.45)) {
    score -= 2;
  }

  return score >= 3;
}

function detectAmbiguousExtensionLanguage(filePath, sampleText) {
  const extension = normaliseExtension(filePath);
  const text = String(sampleText ?? "").slice(0, 64_000);

  if (extension === ".m") {
    if (/@(?:interface|implementation|protocol|property|end)\b|#\s*import\s*[<"]/m.test(text)) {
      return "objective-c";
    }

    if (/^\s*function\b/m.test(text) || /^\s*%/m.test(text) || /\bend\s*$/m.test(text)) {
      return "matlab";
    }
  }

  if (extension === ".pl") {
    if (/:-|\bconsult\s*\(|^[a-z][A-Za-z0-9_]*\s*\([^\n]*\)\s*\./m.test(text)) {
      return "prolog";
    }

    if (/[$@%][A-Za-z_]\w*|\buse\s+(?:strict|warnings)\b/.test(text)) {
      return "perl";
    }
  }

  return null;
}

export function detectProgrammingLanguage({
  filePath,
  sampleText = "",
}) {
  return (
    detectAmbiguousExtensionLanguage(filePath, sampleText) ??
    detectProgrammingLanguageFromShebang(sampleText) ??
    detectProgrammingLanguageFromPath(filePath) ??
    (looksLikeProgrammingSource(sampleText, filePath)
      ? "unknown-programming"
      : null)
  );
}

export function isProgrammingSourceFile(
  filePath,
  {
    language = null,
    category = null,
    sampleText = "",
  } = {},
) {
  const normalisedCategory = String(category ?? "").toLowerCase();

  if (
    (normalisedCategory === "source" || normalisedCategory === "test") &&
    typeof language === "string" &&
    language.trim()
  ) {
    return true;
  }

  if (detectProgrammingLanguageFromPath(filePath)) {
    return true;
  }

  if (typeof language === "string" && language.trim()) {
    return true;
  }

  return Boolean(
    sampleText && detectProgrammingLanguage({ filePath, sampleText }),
  );
}
