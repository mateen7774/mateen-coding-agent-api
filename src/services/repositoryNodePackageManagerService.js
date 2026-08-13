function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

const KNOWN_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);

function declaredManager(packageData) {
  const raw = String(packageData?.packageManager ?? "").trim().toLowerCase();
  if (!raw) return null;
  const name = raw.split("@")[0].trim();
  return KNOWN_MANAGERS.has(name) ? name : null;
}

function pathsSet(filePaths = []) {
  return new Set((filePaths ?? []).map((item) => portable(item?.path ?? item).toLowerCase()).filter(Boolean));
}

export function resolveNodePackageManager({ packageData = null, projectPath = ".", filePaths = [], preferred = null } = {}) {
  const declared = declaredManager(packageData);
  if (declared) return declared;

  const preferredManager = String(preferred ?? "").trim().toLowerCase();
  if (KNOWN_MANAGERS.has(preferredManager)) return preferredManager;

  const prefix = projectPath === "." ? "" : `${portable(projectPath)}/`;
  const paths = pathsSet(filePaths);
  const candidates = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["package-lock.json", "npm"],
    ["npm-shrinkwrap.json", "npm"],
  ];
  for (const [fileName, manager] of candidates) {
    if (paths.has(`${prefix}${fileName}`.toLowerCase())) return manager;
  }

  // package.json without a packageManager field or lockfile is still an npm
  // project by portable Node convention. Returning npm prevents framework
  // projects such as React/Vue/Angular/Express/TypeScript from being routed to
  // corepack merely because they have not committed a lockfile yet.
  return "npm";
}

export function nodeDockerScriptInvocation(manager, scriptName) {
  const safeManager = KNOWN_MANAGERS.has(String(manager ?? "").toLowerCase())
    ? String(manager).toLowerCase()
    : "npm";
  const safeScript = String(scriptName ?? "").trim();
  if (!safeScript) return null;
  const scriptArgs = safeScript === "test" ? ["test"] : ["run", safeScript];
  return safeManager === "npm"
    ? { command: "npm", args: scriptArgs }
    : { command: "corepack", args: [safeManager, ...scriptArgs] };
}

export function knownNodePackageManager(value) {
  return KNOWN_MANAGERS.has(String(value ?? "").trim().toLowerCase());
}
