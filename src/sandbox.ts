import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * How the builder's shell commands (and the lint and test checks that run after it) are contained.
 *
 * Keel's command check in tools.ts is a fast first line that explains itself to the agent, but no
 * string check can fully understand a shell. So commands also run:
 *   1. with a scrubbed environment: API keys, tokens and credentials never reach them, and git and
 *      gh can't prompt for any;
 *   2. inside an OS sandbox when one is available (sandbox-exec on macOS, bubblewrap on Linux),
 *      where the filesystem is read-only except the worktree, temp folders and package caches.
 */
export type SandboxMode = "auto" | "required" | "off";

export interface ShellPolicy {
  /** "auto" (default): sandbox when the OS has one, warn otherwise. "required": refuse to run without. */
  sandbox: SandboxMode;
  /** Let commands use the network (package installs usually need it). */
  network: boolean;
  /** Environment variables to pass through even though they look like secrets. */
  passEnv: string[];
}

export const DEFAULT_POLICY: ShellPolicy = { sandbox: "auto", network: true, passEnv: [] };

/** Names that carry credentials: provider keys, tokens, cloud and registry auth, agent sockets. */
const SECRET_NAME =
  /(_API_KEY|_APIKEY|_TOKEN|_SECRET|_SECRET_KEY|PASSWORD|PASSWD|_CREDENTIALS?|_PRIVATE_KEY|_AUTH)$|^(ANTHROPIC|OPENAI|GOOGLE|GEMINI|GH|GITHUB|AWS|AZURE|GCP|GCLOUD|CLOUDSDK|NPM_CONFIG__?AUTH|NODE_AUTH|VERCEL|NETLIFY|HF|HUGGING_FACE)_|^(SSH_AUTH_SOCK|GPG_AGENT_INFO|KEEL_.*KEY)$/i;

/** The environment a builder command gets: everything except credentials, and no prompts for any. */
export function scrubbedEnv(env: NodeJS.ProcessEnv, passEnv: string[] = []): NodeJS.ProcessEnv {
  const keep = new Set(passEnv);
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SECRET_NAME.test(name) && !keep.has(name)) continue;
    out[name] = value;
  }
  // Fail fast instead of waiting for a password, and don't pick up a credential helper's answer.
  out.GIT_TERMINAL_PROMPT = "0";
  out.GIT_ASKPASS = "true";
  out.SSH_ASKPASS = "true";
  out.GCM_INTERACTIVE = "never";
  out.GH_PROMPT_DISABLED = "1";
  return out;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Folders a build may write to besides its worktree: temp folders and the usual package caches. */
function writablePaths(cwd: string): string[] {
  const home = homedir();
  const candidates = [
    cwd,
    tmpdir(),
    "/tmp",
    "/private/tmp",
    "/private/var/folders",
    join(home, ".npm"),
    join(home, ".cache"),
    join(home, ".pnpm-store"),
    join(home, ".yarn"),
    join(home, ".bun"),
    join(home, ".cargo", "registry"),
    join(home, ".gradle"),
    join(home, ".m2"),
    join(home, "go", "pkg"),
    join(home, "Library", "Caches"),
  ];
  return [...new Set(candidates.filter((p) => existsSync(p)).map(real))];
}

export interface Launch {
  file: string;
  args: string[];
  /** Which sandbox wraps the command, or null when it runs unwrapped. */
  sandbox: "sandbox-exec" | "bubblewrap" | null;
}

const onPath = (bin: string) => (process.env.PATH ?? "").split(":").some((d) => d && existsSync(join(d, bin)));

/** The macOS Seatbelt profile: everything allowed except writes outside the allowed folders. */
export function seatbeltProfile(writable: string[], network: boolean): string {
  const quote = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${writable.map((p) => `(subpath ${quote(p)})`).join(" ")} (subpath "/dev") (literal "/dev/null"))`,
    ...(network ? [] : ["(deny network*)", '(allow network* (local unix-socket))']),
  ].join("\n");
}

/** How to launch `command` in `cwd` under the policy: through a sandbox when there is one. */
export function launchFor(cwd: string, command: string, policy: ShellPolicy, platform = process.platform): Launch {
  const plain: Launch = { file: "bash", args: ["-c", command], sandbox: null };
  if (policy.sandbox === "off") return plain;
  const writable = writablePaths(cwd);

  if (platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    return { file: "/usr/bin/sandbox-exec", args: ["-p", seatbeltProfile(writable, policy.network), "bash", "-c", command], sandbox: "sandbox-exec" };
  }
  if (platform === "linux" && onPath("bwrap")) {
    const binds = writable.flatMap((p) => ["--bind", p, p]);
    return {
      file: "bwrap",
      args: [
        "--ro-bind", "/", "/",
        "--dev", "/dev",
        "--proc", "/proc",
        ...binds,
        ...(policy.network ? [] : ["--unshare-net"]),
        "--die-with-parent",
        "--chdir", real(cwd),
        "bash", "-c", command,
      ],
      sandbox: "bubblewrap",
    };
  }
  if (policy.sandbox === "required") {
    throw new Error(
      platform === "linux"
        ? "build.sandbox is \"required\" but bubblewrap (bwrap) isn't installed. Install it (e.g. `sudo apt install bubblewrap`) or set build.sandbox to \"auto\"."
        : `build.sandbox is "required" but Keel has no sandbox for ${platform}. Set build.sandbox to "auto".`,
    );
  }
  return plain;
}

/** Whether this machine can sandbox builds, for a one-line notice at the start of a build. */
export function sandboxAvailable(platform = process.platform): "sandbox-exec" | "bubblewrap" | null {
  if (platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) return "sandbox-exec";
  if (platform === "linux" && onPath("bwrap")) return "bubblewrap";
  return null;
}
