import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * How the builder's shell commands (and the setup, lint and test commands Keel runs in the worktree)
 * are contained.
 *
 * Keel's command check in shell.ts is a fast first line that explains itself to the agent, but no
 * string check can fully understand a shell. So commands also run:
 *   1. with a scrubbed environment: API keys, tokens and credentials never reach them, and git has
 *      no credential helper, SSH identity or prompt to fall back on;
 *   2. inside an OS sandbox when one works here (sandbox-exec on macOS, bubblewrap on Linux), where
 *      the filesystem is read-only except the worktree, temp folders and package caches, and the
 *      usual credential files can't even be read.
 */
export type SandboxMode = "auto" | "required" | "off";

export interface ShellPolicy {
  /** "auto" (default): sandbox when the OS has one, warn otherwise. "required": refuse to run without. */
  sandbox: SandboxMode;
  /** Let commands use the network (package installs usually need it). */
  network: boolean;
  /** Environment variables to pass through even though they look like secrets. */
  passEnv: string[];
  /** Credential files or sockets commands may use after all, e.g. "~/.npmrc" or "/var/run/docker.sock". */
  passFiles: string[];
  /** More files to hide, on top of the usual credential files (Keel adds the repo's own .env files). */
  hide?: string[];
}

export const DEFAULT_POLICY: ShellPolicy = { sandbox: "auto", network: true, passEnv: [], passFiles: [] };

// ─── Environment ─────────────────────────────────────────────────────────────

/** Names that carry credentials: provider keys, tokens, cloud and registry auth, agent sockets. */
const SECRET_NAME =
  /(_KEY|_APIKEY|_TOKEN|_SECRET|_PAT|_JWT|_DSN|PASSWORD|PASSWD|_CREDENTIALS?|_AUTH)$|^(ANTHROPIC|OPENAI|GOOGLE|GEMINI|GH|GITHUB|AWS|AZURE|GCP|GCLOUD|CLOUDSDK|NPM_CONFIG__?AUTH|NODE_AUTH|VERCEL|NETLIFY|HF|HUGGING_FACE)_|^(SSH_AUTH_SOCK|GPG_AGENT_INFO|TOKEN|SECRET)$/i;
/** A URL with a password in it, e.g. DATABASE_URL=postgres://user:pw@host/db. Proxies are left alone: without them there's no network. */
const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i;
const SECRET_GIT_CONFIG = /credential|extraheader|cookie|sshcommand|askpass/i;

/** The environment a builder command gets: everything except credentials, and no way to ask for any. */
export function scrubbedEnv(env: NodeJS.ProcessEnv, passEnv: string[] = []): NodeJS.ProcessEnv {
  const keep = new Set(passEnv);
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith("GIT_CONFIG_")) continue;
    const secret = SECRET_NAME.test(name) || (URL_WITH_PASSWORD.test(value) && !/_PROXY$/i.test(name));
    if (secret && !keep.has(name)) continue;
    out[name] = value;
  }

  // git config can arrive through the environment too (CI does this), sometimes with an auth header in it.
  const gitConfig: Array<[string, string]> = [];
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT ?? 0); i++) {
    const [key, value] = [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]];
    if (key && value !== undefined && !SECRET_GIT_CONFIG.test(key) && !URL_WITH_PASSWORD.test(`${value} ${key.replace(/^url\./, "")}`)) gitConfig.push([key, value]);
  }
  // An empty helper clears the ones from the user's own config (osxkeychain, `gh auth git-credential`…).
  gitConfig.push(["credential.helper", ""], ["credential.interactive", "false"]);
  gitConfig.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = key;
    out[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(gitConfig.length);

  out.GIT_TERMINAL_PROMPT = "0";
  out.GIT_ASKPASS = "true";
  out.SSH_ASKPASS = "true";
  out.GIT_SSH_COMMAND = "ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityFile=/dev/null";
  out.GCM_INTERACTIVE = "never";
  out.GH_PROMPT_DISABLED = "1";
  // Test runners that would otherwise sit in watch mode run once.
  out.CI ??= "1";
  return out;
}

// ─── Filesystem ──────────────────────────────────────────────────────────────

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

/** Package caches, relative to home. Only the cache itself, never a folder that also holds programs or startup scripts. */
const CACHES = [
  ".npm", ".cache", ".pnpm-store", ".local/share/pnpm", ".yarn/berry", ".bun/install/cache", ".cargo/registry", ".cargo/git",
  ".gradle/caches", ".gradle/wrapper", ".gradle/daemon", ".m2/repository", "go/pkg", "Library/Caches", "Library/pnpm/store",
];

/** Folders a build may write to besides its worktree: temp folders and the usual package caches. */
function writablePaths(cwd: string): string[] {
  // npm fails outright when it can't create its cache folder, so make sure there is one to allow.
  try {
    mkdirSync(join(homedir(), ".npm"), { recursive: true });
  } catch {
    /* read-only home: npm will say so itself */
  }
  const candidates = [cwd, tmpdir(), "/tmp", "/private/tmp", "/private/var/folders", ...CACHES.map((c) => join(homedir(), c))];
  return [...new Set(candidates.filter((p) => existsSync(p)).map(real))];
}

/** Where credentials usually live. Unreadable inside the sandbox unless build.passFiles says otherwise. */
const CREDENTIAL_FILES = [
  "~/.ssh", "~/.aws", "~/.azure", "~/.gnupg", "~/.kube", "~/.config/gcloud", "~/.config/gh", "~/.config/hub", "~/.config/git/credentials",
  "~/.docker/config.json", "~/.netrc", "~/.git-credentials", "~/.npmrc", "~/.pypirc", "~/.cargo/credentials", "~/.cargo/credentials.toml",
  "~/.gem/credentials", "~/.m2/settings.xml", "~/.gradle/gradle.properties", "~/.terraform.d", "~/.vault-token",
  "~/.claude", "~/.claude.json", "~/.codex", "~/.gemini",
  "/var/run/docker.sock", "~/.docker/run/docker.sock", // whoever can talk to Docker can mount and change any file on the machine
];

function hiddenPaths(policy: ShellPolicy): string[] {
  const pass = new Set(policy.passFiles.map((p) => real(expand(p))));
  const all = [...CREDENTIAL_FILES, ...(policy.hide ?? [])].map((p) => real(expand(p)));
  return [...new Set(all)].filter((p) => existsSync(p) && !pass.has(p));
}

// ─── Launching ───────────────────────────────────────────────────────────────

export type SandboxKind = "sandbox-exec" | "bubblewrap";

export interface Launch {
  file: string;
  args: string[];
  /** Which sandbox wraps the command, or null when it runs unwrapped. */
  sandbox: SandboxKind | null;
}

const onPath = (bin: string) => (process.env.PATH ?? "").split(":").some((d) => d && existsSync(join(d, bin)));

/** The macOS Seatbelt profile: everything allowed except writes outside the allowed folders and reads of credentials. */
export function seatbeltProfile(writable: string[], network: boolean, hidden: string[] = [], readOnly: string[] = []): string {
  const quote = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const paths = (list: string[]) => list.map((p) => `(subpath ${quote(p)})`).join(" ");
  // Later rules win.
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${paths(writable)} (subpath "/dev"))`,
    ...(readOnly.length ? [`(deny file-write* ${paths(readOnly)})`] : []),
    // Without the network, this machine still talks to itself: tests start local servers and use Unix sockets.
    ...(network
      ? []
      : [
          "(deny network*)",
          '(allow network* (subpath "/"))',
          '(allow network-bind (local ip "localhost:*"))',
          '(allow network-inbound (local ip "localhost:*"))',
          '(allow network-outbound (remote ip "localhost:*"))',
        ]),
    ...(hidden.length ? [`(deny file-read* ${paths(hidden)})`, `(deny network-outbound ${paths(hidden)})`] : []),
  ].join("\n");
}

function sandboxed(cwd: string, command: string, policy: ShellPolicy, platform: NodeJS.Platform): Launch | null {
  const writable = writablePaths(cwd);
  const hidden = hiddenPaths(policy);
  // The worktree's .git file says where its repository is. Whoever can change it can point Keel's own git at another config.
  const readOnly = [join(real(cwd), ".git")].filter((p) => existsSync(p));

  if (platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = seatbeltProfile(writable, policy.network, hidden, readOnly);
    return { file: "/usr/bin/sandbox-exec", args: ["-p", profile, "bash", "-c", command], sandbox: "sandbox-exec" };
  }
  if (platform === "linux" && onPath("bwrap")) {
    return {
      file: "bwrap",
      args: [
        "--ro-bind", "/", "/",
        "--dev", "/dev",
        ...writable.flatMap((p) => ["--bind", p, p]),
        ...readOnly.flatMap((p) => ["--ro-bind", p, p]),
        ...hidden.flatMap((p) => (statSync(p).isDirectory() ? ["--tmpfs", p] : ["--ro-bind", "/dev/null", p])),
        // Its own process list, so nothing a command starts in the background outlives it.
        "--unshare-pid", "--proc", "/proc",
        ...(policy.network ? [] : ["--unshare-net"]),
        "--die-with-parent",
        "--chdir", real(cwd),
        "bash", "-c", command,
      ],
      sandbox: "bubblewrap",
    };
  }
  return null;
}

/** Why a sandbox that's installed doesn't work here, or null if it does. Tried once per kind of launch. */
const tried = new Map<string, string | null>();
function problemWith(launch: Launch): string | null {
  const key = [launch.file, ...launch.args].join("\0");
  if (!tried.has(key)) {
    const res = spawnSync(launch.file, launch.args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "ignore", "pipe"] });
    tried.set(key, res.status === 0 ? null : (res.stderr?.trim().split("\n")[0] || res.error?.message || `exit code ${res.status}`));
  }
  return tried.get(key) ?? null;
}

export interface SandboxStatus {
  sandbox: SandboxKind | null;
  /** Why there is none, in a sentence that says what to do about it. */
  reason?: string;
}

/** Whether builds in `cwd` can be sandboxed on this machine. Having bubblewrap installed isn't enough: some systems don't let it run. */
export function sandboxStatus(cwd: string, policy: ShellPolicy = DEFAULT_POLICY, platform: NodeJS.Platform = process.platform): SandboxStatus {
  if (policy.sandbox === "off") return { sandbox: null, reason: "build.sandbox is off" };
  const launch = sandboxed(cwd, "true", policy, platform);
  if (!launch) {
    return { sandbox: null, reason: platform === "linux" ? "bubblewrap (bwrap) isn't installed. Install it, e.g. `sudo apt install bubblewrap`" : `Keel has no sandbox for ${platform}` };
  }
  const problem = problemWith(launch);
  if (!problem) return { sandbox: launch.sandbox };
  const hint = launch.sandbox === "bubblewrap" && /uid map|namespace|permission/i.test(problem) ? ". This system doesn't allow unprivileged user namespaces; see Security model in the README" : "";
  return { sandbox: null, reason: `${launch.sandbox} is installed but doesn't work here (${problem})${hint}` };
}

/** How to launch `command` in `cwd` under the policy: through a sandbox when there is one that works. */
export function launchFor(cwd: string, command: string, policy: ShellPolicy, platform: NodeJS.Platform = process.platform): Launch {
  const plain: Launch = { file: "bash", args: ["-c", command], sandbox: null };
  if (policy.sandbox === "off") return plain;
  const status = sandboxStatus(cwd, policy, platform);
  if (status.sandbox) return sandboxed(cwd, command, policy, platform) ?? plain;
  if (policy.sandbox === "required") throw new Error(`build.sandbox is "required", but ${status.reason}.`);
  return plain;
}
