import { lstat, mkdir, open, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { processCapability, ProcessSupervisionUnavailableError, requireDescendantStop, readStopReceipt, spawnSupervised } from "@chrona/process";
import { digestOf } from "../shell/operations";
import { operationId, sha256 } from "./remote-protocol";

export async function localContext(workspace: string, key: string) {
  const cwd = join(workspace, "contexts", sha256.parse(key));
  const sessionDir = join(cwd, "sessions");
  await mkdir(cwd, { mode: 0o700, recursive: true });
  if (await realpath(cwd) !== cwd) throw new Error("Remote context directory must be canonical");
  const legacy = join(cwd, ".chrona-sessions");
  if (await realpath(legacy).catch(() => null) === legacy) {
    await rename(legacy, sessionDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
    });
  }
  await mkdir(sessionDir, { mode: 0o700, recursive: true });
  if (await realpath(sessionDir) !== sessionDir) throw new Error("Remote context directory must be canonical");
  return { cwd, sessionDir };
}

export function localProcessLauncher(receipts: string, operation: string) {
  const generation = digestOf(operationId.parse(operation));
  const stopReceipt = { generation, path: join(receipts, `${generation}.json`) };
  return {
    launch(file: string, args: string[], options: Parameters<typeof spawnSupervised>[2]) {
      const capability = processCapability({ helperPath: options?.helperPath });
      if (!capability.available) throw new ProcessSupervisionUnavailableError(capability.reason ?? "Native process guardian unavailable");
      const task = spawnSupervised(file, args, { ...options, ...(process.platform === "linux" ? { stopReceipt } : {}) });
      const checkExit = capability.scope === "descendants"
        ? requireDescendantStop
        : (exit: Awaited<typeof task.exited>) => {
            if (exit.stop.state !== "stopped") throw new Error(`Process group stop unknown: ${exit.stop.reason}`);
            return exit;
          };
      return { stdin: task.process.stdin, stdout: task.process.stdout, stderr: task.process.stderr,
        closed: task.exited.then(checkExit).then(({ code, signal }) => ({ code, signal })),
        kill: () => task.stop() };
    },
    async reconcile() {
      if (process.platform !== "linux") return null;
      // The guardian exclusively creates this path before spawning Pi. A directory
      // at the same path prevents a delayed guardian from ever launching it.
      try { await mkdir(stopReceipt.path, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stat = await lstat(stopReceipt.path);
      if (stat.isDirectory()) {
        const parent = await open(receipts, "r");
        try { await parent.sync(); } finally { await parent.close(); }
        return "never_started" as const;
      }
      if (stat.isFile() && stat.size === 0) return null;
      await readStopReceipt(stopReceipt);
      return "stopped" as const;
    },
  };
}
