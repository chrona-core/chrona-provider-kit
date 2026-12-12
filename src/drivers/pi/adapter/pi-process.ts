import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { requireSupervisedStop, spawnSupervised } from "../../../../internal/process/packages/process/src/index";

/** Trusted local composition only; never populated from a run request. */
export type PiProcessInput = { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number; helperPath?: string };
export type PiProcess = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr"> & {
  /** Resolves after the native guardian confirms stop within its platform scope. */
  closed: Promise<{ code: number | null; signal: string | null }>;
  /** Requests cleanup through the guardian's control channel. */
  kill(signal: NodeJS.Signals): void;
};

export function launchPiProcess(input: PiProcessInput): PiProcess {
  const task = spawnSupervised(input.file, input.args, { cwd: input.cwd, env: input.env, timeoutMs: input.timeoutMs, helperPath: input.helperPath });
  return {
    stdin: task.process.stdin, stdout: task.process.stdout, stderr: task.process.stderr,
    closed: task.exited.then(exit => requireSupervisedStop(exit)).then(({ code, signal }) => ({ code, signal })),
    kill: (_signal: NodeJS.Signals) => task.stop(),
  };
}
