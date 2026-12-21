import { spawn } from "node:child_process";
import { DEFAULT_POLICY, launchFor, scrubbedEnv, type ShellPolicy } from "./sandbox.js";

/** Running shell commands in a build: the builder's own, and the setup, lint and test commands after them. */

/** The most command output an agent is shown. */
export const MAX_OUTPUT = 30_000;

export interface CommandResult {
  /** Null when it was killed or never started. */
  code: number | null;
  timedOut: boolean;
  output: string;
}

/** Run one shell command in `cwd`: scrubbed environment, sandbox if there is one, no stdin, its whole process group killed on timeout. */
export function execute(cwd: string, command: string, timeoutMs: number, policy: ShellPolicy = DEFAULT_POLICY): Promise<CommandResult> {
  return new Promise((done) => {
    const failed = (e: unknown) => done({ code: null, timedOut: false, output: `Could not run the command: ${e instanceof Error ? e.message : String(e)}` });
    let launch: ReturnType<typeof launchFor>;
    try {
      launch = launchFor(cwd, command, policy);
    } catch (e) {
      return failed(e);
    }
    const child = spawn(launch.file, launch.args, {
      cwd,
      env: scrubbedEnv(process.env, policy.passEnv),
      stdio: ["ignore", "pipe", "pipe"], // nobody is there to answer a prompt
      detached: process.platform !== "win32",
    });
    let output = "";
    const take = (d: string) => {
      output += d;
      if (output.length > MAX_OUTPUT * 4) output = output.slice(-MAX_OUTPUT * 2);
    };
    child.stdout.setEncoding("utf8").on("data", take);
    child.stderr.setEncoding("utf8").on("data", take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      failed(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: timedOut ? null : code, timedOut, output });
    });
  });
}

/** Keep the end of long output: that's where test failures and errors are. */
export function tailOf(text: string, max: number) {
  return text.length > max ? `…(${text.length - max} earlier characters cut)\n${text.slice(-max)}` : text;
}

export async function runCommand(cwd: string, command: string, timeoutMs: number, policy: ShellPolicy = DEFAULT_POLICY): Promise<string> {
  const { code, timedOut, output } = await execute(cwd, command, timeoutMs, policy);
  const head = timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s.` : code === null ? "" : `Exit code ${code}.\n`;
  return `${head}${timedOut ? "\n" : ""}${tailOf(output, MAX_OUTPUT).trim() || "(no output)"}`;
}
