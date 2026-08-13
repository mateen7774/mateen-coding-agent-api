import path from "node:path";
import { accessSync } from "node:fs";
import { spawn } from "node:child_process";

import { repositoryProcessSpawnOptions, terminateChildProcessTree } from "../../utils/childProcessTermination.js";
import { validationAbortSignal } from "./validationExecutionContext.js";

import { maxOutputChars, testTimeoutMs } from "./validationPolicy.js";

function appendLimited(current, chunk, limit) {
  if (current.length >= limit) return current;
  return `${current}${String(chunk)}`.slice(0, limit);
}

function quoteWindowsArg(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:@\\=-]+$/.test(text)
    ? text
    : `"${text.replaceAll('"', '\\"')}"`;
}

function resolveWindowsExecutable(command) {
  if (process.platform !== "win32") return command;
  const raw = String(command ?? "").trim();
  if (!raw || path.isAbsolute(raw) || raw.includes("/") || raw.includes("\\")) return raw;

  const pathEntries = String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const extensions = path.extname(raw)
    ? [""]
    : String(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .filter(Boolean)
        .map((ext) => ext.toLowerCase());

  for (const directory of pathEntries) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${raw}${extension}`);
      try {
        accessSync(candidate);
        return candidate;
      } catch {
        // Keep looking. Repository execution should not depend on a CLI name allow-list.
      }
    }
  }
  return raw;
}

export function packageManagerStep(manager, args) {
  const safeManager = String(manager ?? "npm").trim() || "npm";
  if (process.platform !== "win32") return { command: safeManager, args };

  const resolved = resolveWindowsExecutable(safeManager);
  if (!/\.(?:cmd|bat)$/i.test(resolved)) return { command: resolved, args };

  const commandLine = [resolved, ...(args ?? [])].map(quoteWindowsArg).join(" ");
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", commandLine],
  };
}

export async function runProcess({ command, args, cwd, timeoutMs = testTimeoutMs() }) {
  const limit = maxOutputChars();
  const started = Date.now();

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError = null;
    let settled = false;

    let actualCommand = command;
    let actualArgs = Array.isArray(args) ? args : [];

    if (process.platform === "win32") {
      const resolved = resolveWindowsExecutable(command);
      if (/\.(?:cmd|bat)$/i.test(resolved)) {
        const commandLine = [resolved, ...actualArgs].map(quoteWindowsArg).join(" ");
        actualCommand = process.env.ComSpec || "cmd.exe";
        actualArgs = ["/d", "/s", "/c", commandLine];
      } else {
        actualCommand = resolved;
      }
    }

    let child;
    try {
      child = spawn(actualCommand, actualArgs, repositoryProcessSpawnOptions({
        cwd,
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          CI: "1",
          NODE_ENV: "test",
          PYTHONUNBUFFERED: "1",
        },
      }));
    } catch (error) {
      resolve({
        command, args, cwd, exitCode: null, signal: null, timedOut: false,
        durationMs: Date.now() - started, stdout: "", stderr: "",
        error: { code: error?.code ?? "SPAWN_FAILED", message: error?.message ?? "Failed to start test command." },
      });
      return;
    }

    const abortSignal = validationAbortSignal();
    let forceSettleTimer = null;
    let abortHandler = null;

    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      if (abortSignal && abortHandler) abortSignal.removeEventListener("abort", abortHandler);
      resolve({
        command,
        args,
        cwd,
        exitCode,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        stdout,
        stderr,
        error: spawnError
          ? { code: spawnError?.code ?? "SPAWN_FAILED", message: spawnError?.message ?? "Test command failed to start." }
          : null,
      });
    };

    const terminate = () => {
      if (settled) return;
      timedOut = true;
      terminateChildProcessTree(child, { force: true });
      // Never let a broken child close event keep AUTO Validation hanging.
      forceSettleTimer = setTimeout(() => finish(null, "SIGKILL"), 1_500);
    };

    const timer = setTimeout(terminate, timeoutMs);
    if (abortSignal) {
      abortHandler = terminate;
      if (abortSignal.aborted) terminate();
      else abortSignal.addEventListener("abort", abortHandler, { once: true });
    }

    child.stdout?.on("data", (chunk) => { stdout = appendLimited(stdout, chunk, limit); });
    child.stderr?.on("data", (chunk) => { stderr = appendLimited(stderr, chunk, limit); });
    child.on("error", (error) => { spawnError = error; });
    child.on("close", (exitCode, signal) => finish(exitCode, signal));
  });
}
