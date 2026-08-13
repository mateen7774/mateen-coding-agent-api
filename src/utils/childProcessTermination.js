import { spawn } from "node:child_process";

function numericPid(child) {
  const pid = Number(child?.pid ?? 0);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Kill the complete process tree created for repository execution.
 *
 * Windows command shims (cmd -> gradle/java/npm/etc.) commonly survive a
 * direct child.kill(), while POSIX tools may fork their own workers.  AUTO
 * Validation must stop the whole tree when its wall-clock budget expires.
 */
export function terminateChildProcessTree(child, { force = true } = {}) {
  const pid = numericPid(child);
  if (!pid) return false;

  if (process.platform === "win32") {
    try {
      const killer = spawn(
        "taskkill",
        ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])],
        { windowsHide: true, stdio: "ignore", shell: false },
      );
      killer.unref?.();
    } catch {
      // Fall through to the direct child kill below.
    }
    try {
      child.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      // Process may already have exited.
    }
    return true;
  }

  // Repository processes are spawned detached on POSIX so -pid targets the
  // complete process group, including Gradle/Java/npm compiler workers.
  try {
    process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
    return true;
  } catch {
    try {
      child.kill(force ? "SIGKILL" : "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }
}

export function repositoryProcessSpawnOptions(extra = {}) {
  return {
    ...extra,
    // A separate POSIX process group lets timeout cancellation kill descendants
    // without using shell=true. Windows uses taskkill /T instead.
    detached: process.platform !== "win32",
  };
}
