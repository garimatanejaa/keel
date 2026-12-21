import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { c, log } from "./log.js";
import { DEFAULT_POLICY, launchFor, scrubbedEnv, type ShellPolicy } from "./sandbox.js";

/**
 * Keel's own tools. Every stage gets Read, Grep and Glob; the builder also gets Edit, Write and Bash.
 * Every call goes through checkToolUse first, inside the tool itself, so no model and no provider
 * can get around it: edits and reads stay in the stage's folder, the PRD is never edited, and the
 * git and GitHub work stays with Keel.
 */
export type Access = "read" | "build";

export const READ_TOOLS = ["Read", "Grep", "Glob"] as const;
export const BUILD_TOOLS = [...READ_TOOLS, "Edit", "Write", "Bash"] as const;

/**
 * The builder's shell commands are checked here first. This is a guardrail that explains itself to the
 * agent, not the security boundary: a shell can always say the same thing another way. The boundary
 * is in sandbox.ts (no credentials in the environment, and an OS sandbox where there is one).
 */
const GIT_BLOCKED: Record<string, string> = {
  push: "Agents never push. Keel pushes the branch when you run `keel pr`.",
  commit: "Keel commits once the reviewer passes. Leave changes uncommitted.",
  merge: "Agents don't rewrite or merge history.",
  rebase: "Agents don't rewrite or merge history.",
  "cherry-pick": "Agents don't rewrite or merge history.",
  am: "Agents don't rewrite or merge history.",
  "filter-branch": "Agents don't rewrite or merge history.",
  "filter-repo": "Agents don't rewrite or merge history.",
  "update-ref": "Agents don't rewrite or merge history.",
  tag: "Keel handles tags and releases.",
  remote: "Destructive or remote git commands are blocked.",
  worktree: "Destructive or remote git commands are blocked.",
  "send-email": "Destructive or remote git commands are blocked.",
};
/** git options that take their value as the next word. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
/** Programs that run the rest of the line as another command. */
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "nice", "xargs", "builtin", "stdbuf", "timeout", "caffeinate"]);
const NEVER = new Set(["sudo", "su", "doas", "ssh", "scp", "sftp", "rsync", "eval", "source", "."]);
const GITHUB_CLIS = new Set(["gh", "hub", "glab"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

/** The command with quotes and escapes removed, so `gi""t push` and `g\it push` read as `git push`. */
const normalise = (cmd: string) => cmd.replace(/\\\n/g, " ").replace(/['"\\]/g, "");

/** Simple commands: split on ; & | && || newlines, ( ), $( and backticks, so nested commands are checked too. */
function simpleCommands(norm: string): string[][] {
  return norm
    .split(/&&|\|\||\$\(|[;&|\n()`{}]/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean))
    .filter((w) => w.length > 0);
}

/** Drop leading VAR=value words and wrappers like `env`, `timeout 60` or `nohup`, leaving the real program. */
function program(words: string[]): string[] {
  let i = 0;
  let afterWrapper = false;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w)) {
      afterWrapper = afterWrapper || WRAPPERS.has(w);
      i++;
    } else if (afterWrapper && (w.startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(w))) i++;
    else break;
  }
  return words.slice(i);
}

/** Why a shell command is blocked in a build, or null. `cwd` is the worktree. */
export function checkCommand(cwd: string, command: string, depth = 0): string | null {
  if (depth > 4) return "That command nests too deeply for Keel to check. Run it more directly.";
  let norm = normalise(command);
  // Command substitutions: check what's inside on its own, and leave a $SUB placeholder where it was,
  // so `$(which git) push` reads as a program Keel can't name.
  const inner: string[] = [];
  for (let prev = ""; prev !== norm; ) {
    prev = norm;
    norm = norm.replace(/\$\(([^()]*)\)|`([^`]*)`/g, (_m, a: string | undefined, b: string | undefined) => {
      inner.push(a ?? b ?? "");
      return "$SUB";
    });
  }
  for (const sub of inner) {
    const reason = checkCommand(cwd, sub, depth + 1);
    if (reason) return reason;
  }
  const outside = (p: string) => {
    const expanded = p.replace(/^~(?=\/|$)/, homedir()).replace(/^\$\{?HOME\}?(?=\/|$)/, homedir());
    if (/^\$/.test(expanded)) return true; // a path that only a variable knows: assume the worst
    return !inside(cwd, resolve(cwd, expanded));
  };

  // Redirections that write outside the worktree.
  for (const m of norm.matchAll(/(?:^|[^<0-9&])\d?>>?\|?\s*([^\s;&|()<>]+)/g)) {
    const target = m[1];
    if (/^&?\d*-?$/.test(target) || /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(target)) continue;
    if (outside(target)) return `Writes must stay inside the worktree (${cwd}).`;
  }

  for (const words of simpleCommands(norm)) {
    const [prog, ...args] = program(words);
    if (!prog) continue;
    const name = basename(prog);
    if (prog.startsWith("$")) return "Call programs by name, not through a variable or a command substitution.";
    if (NEVER.has(name)) return `\`${name}\` isn't allowed inside a Keel build.`;
    if (GITHUB_CLIS.has(name)) return "Only Keel talks to GitHub.";
    if (SHELLS.has(name)) {
      const c = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
      if (c >= 0) {
        const reason = checkCommand(cwd, args.slice(c + 1).join(" "), depth + 1);
        if (reason) return reason;
      }
    }
    if (name === "git") {
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) {
        const opt = args[i].split("=")[0];
        if (opt === "-C" && args[i + 1] && outside(args[i + 1])) return `Stay inside the worktree (${cwd}).`;
        if ((opt === "--git-dir" || opt === "--work-tree") && (args[i].includes("=") ? outside(args[i].split("=")[1]) : args[i + 1] && outside(args[i + 1]))) {
          return `Stay inside the worktree (${cwd}).`;
        }
        i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      if (sub && GIT_BLOCKED[sub]) return GIT_BLOCKED[sub];
      if (sub === "reset" && rest.includes("--hard")) return "Destructive git commands are blocked.";
      if (sub === "clean" && rest.some((a) => /^-[a-z]*f/.test(a) || a === "--force")) return "Destructive git commands are blocked.";
      if (sub === "branch" && rest.some((a) => /^-[a-zA-Z]*[dDmM]/.test(a) || a === "--delete" || a === "--move")) return "Destructive git commands are blocked.";
      if ((sub === "checkout" || sub === "restore") && rest.some((a) => a === "--" || a === "." || a === "-f" || a === "--force")) {
        return "Destructive git commands are blocked.";
      }
      if (sub === "config" && rest.some((a) => /credential|url\..*insteadof|core\.(hookspath|sshcommand)/i.test(a))) return "Git config for credentials, remotes and hooks is blocked.";
      continue;
    }
    if (name === "cd" || name === "pushd") {
      const target = args.find((a) => !a.startsWith("-"));
      if (target === undefined) return `Stay inside the worktree (${cwd}).`;
      if (outside(target)) return `Stay inside the worktree (${cwd}).`;
      continue;
    }
    if (["rm", "rmdir", "mv", "cp", "ln", "chmod", "chown", "truncate", "shred", "dd", "tee", "touch", "mkdir"].includes(name)) {
      for (const a of args) {
        if (a.startsWith("-")) continue;
        const path = name === "dd" ? (a.startsWith("of=") ? a.slice(3) : null) : a;
        if (path && outside(path)) return `Changes must stay inside the worktree (${cwd}).`;
      }
    }
  }
  return null;
}
const EDITING = ["Edit", "Write"];
const PATH_TOOLS = ["Read", "Grep", "Glob", "Edit", "Write"];

/** The real path of `target`, or of its nearest existing parent plus the rest, so symlinks can't lead out. */
function realish(target: string): string {
  let dir = target;
  const rest: string[] = [];
  while (!existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) break;
    rest.unshift(dir.slice(up.length).replace(/^[\\/]/, ""));
    dir = up;
  }
  try {
    return join(realpathSync(dir), ...rest);
  } catch {
    return target;
  }
}

/** True when `target` (absolute) is `root` or inside it, after following symlinks. */
export function inside(root: string, target: string): boolean {
  const lexical = relative(root, target);
  if (lexical.startsWith("..") || isAbsolute(lexical)) return false;
  const real = relative(realish(root), realish(target));
  return !(real.startsWith("..") || isAbsolute(real));
}

/**
 * Keel's rules for one stage: returns why a tool call is blocked, or null to let it run.
 * Pure apart from following symlinks, so the rules can be tested without a model.
 */
export function checkToolUse(cwd: string, access: Access, protectedPaths: string[] = []) {
  const locked = new Set(protectedPaths.map((p) => resolve(p)));
  return (toolName: string, input: Record<string, unknown>): string | null => {
    if (access === "read" && [...EDITING, "Bash"].includes(toolName)) return "This stage is read-only.";
    if (toolName === "Bash") {
      const reason = checkCommand(cwd, String(input.command ?? ""));
      if (reason) return reason;
    }
    if (PATH_TOOLS.includes(toolName)) {
      const target = String(input.file_path ?? input.path ?? ".");
      const abs = resolve(cwd, target);
      if (!inside(cwd, abs)) {
        return EDITING.includes(toolName) ? `Edits must stay inside the worktree (${cwd}).` : `Stay inside the checkout (${cwd}).`;
      }
      if (EDITING.includes(toolName) && locked.has(abs)) return "The PRD is input to Keel, never something to change.";
    }
    return null;
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const MAX_OUTPUT = 30_000;
const clip = (s: string, max = MAX_OUTPUT) => (s.length > max ? `${s.slice(0, max)}\n…(${s.length - max} more characters cut)` : s);
const IGNORED_DIRS = new Set([".git", "node_modules", ".keel"]);

/** Files under `dir`, relative to `cwd`: what git knows about (tracked + untracked, minus ignored), else a plain walk. */
function listFiles(cwd: string, dir: string): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", relative(cwd, dir) || "."], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 256 * 1024 * 1024,
    });
    return [...new Set(out.split("\0").filter(Boolean))].filter((f) => existsSync(join(cwd, f)));
  } catch {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) files.push(relative(cwd, full));
      }
    };
    walk(dir);
    return files;
  }
}

/** Glob → RegExp. Supports **, *, ?, {a,b} and [..]. A pattern without a slash matches file names anywhere. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (ch === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) re += "\\{";
      else {
        re += `(?:${glob.slice(i + 1, end).split(",").map((p) => globToRegExp(p).source.slice(1, -1)).join("|")})`;
        i = end;
      }
    } else if (ch === "[") {
      const end = glob.indexOf("]", i);
      if (end < 0) re += "\\[";
      else {
        re += `[${glob.slice(i + 1, end).replace(/^!/, "^")}]`;
        i = end;
      }
    } else re += ch.replace(/[.+^$()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function globMatcher(glob: string) {
  const g = glob.replace(/^\.\//, "");
  const re = globToRegExp(g);
  return g.includes("/") ? (f: string) => re.test(f) : (f: string) => re.test(f.split("/").pop() ?? f);
}

function isText(buf: Buffer) {
  return !buf.subarray(0, 8000).includes(0);
}

export function runCommand(cwd: string, command: string, timeoutMs: number, policy: ShellPolicy = DEFAULT_POLICY): Promise<string> {
  return new Promise((done) => {
    let launch;
    try {
      launch = launchFor(cwd, command, policy);
    } catch (e) {
      return done(`Could not run the command: ${e instanceof Error ? e.message : String(e)}`);
    }
    const child = spawn(launch.file, launch.args, { cwd, env: scrubbedEnv(process.env, policy.passEnv), detached: process.platform !== "win32" });
    let out = "";
    const take = (d: Buffer) => {
      out += d.toString();
      if (out.length > MAX_OUTPUT * 4) out = out.slice(-MAX_OUTPUT * 2);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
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
      done(`Could not run the command: ${e.message}`);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const head = timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s.` : `Exit code ${code}.`;
      // Keep the end of long output: that's where test failures and errors are.
      const body = out.length > MAX_OUTPUT ? `…(${out.length - MAX_OUTPUT} earlier characters cut)\n${out.slice(-MAX_OUTPUT)}` : out;
      done(`${head}\n${body.trim() || "(no output)"}`);
    });
  });
}

// ─── The tools ───────────────────────────────────────────────────────────────

/** The tools a stage gets. Each one checks Keel's rules before it does anything. */
export function localTools(cwd: string, access: Access, protectedPaths: string[] = [], policy: ShellPolicy = DEFAULT_POLICY): ToolSet {
  const check = checkToolUse(cwd, access, protectedPaths);
  const guarded = <I extends Record<string, unknown>>(name: string, run: (input: I) => string | Promise<string>) => async (input: I) => {
    const reason = check(name, input);
    if (reason) {
      log.tool(c.amber(`blocked: ${reason}`));
      return `Blocked by Keel: ${reason}`;
    }
    try {
      return await run(input);
    } catch (e) {
      return `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
  };
  const abs = (p: string | undefined) => resolve(cwd, p ?? ".");

  const tools: ToolSet = {
    Read: tool({
      description:
        "Read a text file in the checkout. Paths may be absolute or relative to the checkout. Returns numbered lines. " +
        "Use offset and limit for long files. Reading a folder lists what's in it.",
      inputSchema: z.object({
        file_path: z.string().describe("The file to read"),
        offset: z.number().int().min(1).optional().describe("First line to read (1-based)"),
        limit: z.number().int().min(1).optional().describe("How many lines to read (default 2000)"),
      }),
      execute: guarded("Read", ({ file_path, offset, limit }: { file_path: string; offset?: number; limit?: number }) => {
        const p = abs(file_path);
        if (!existsSync(p)) return `No such file: ${file_path}`;
        if (statSync(p).isDirectory()) {
          return readdirSync(p, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().join("\n") || "(empty folder)";
        }
        const buf = readFileSync(p);
        if (!isText(buf)) return `${file_path} is a binary file (${buf.length} bytes).`;
        const lines = buf.toString("utf8").split("\n");
        const start = (offset ?? 1) - 1;
        const end = Math.min(lines.length, start + (limit ?? 2000));
        const shown = lines.slice(start, end).map((l, i) => `${String(start + i + 1).padStart(6)}\t${l.length > 2000 ? `${l.slice(0, 2000)}…` : l}`);
        const more = end < lines.length ? `\n…(${lines.length - end} more lines: read on with offset ${end + 1})` : "";
        return clip(shown.join("\n") + more);
      }),
    }),
    Grep: tool({
      description:
        "Search file contents in the checkout with a regular expression (JavaScript syntax). Skips git-ignored files. " +
        "output_mode: files_with_matches (default), content (matching lines with line numbers) or count.",
      inputSchema: z.object({
        pattern: z.string(),
        path: z.string().optional().describe("Folder or file to search (default: the whole checkout)"),
        glob: z.string().optional().describe('Only files matching this glob, e.g. "*.ts" or "src/**/*.tsx"'),
        case_insensitive: z.boolean().optional(),
        output_mode: z.enum(["files_with_matches", "content", "count"]).optional(),
        context: z.number().int().min(0).max(10).optional().describe("Lines of context around each match (content mode)"),
        head_limit: z.number().int().min(1).optional().describe("Stop after this many results (default 200)"),
      }),
      execute: guarded("Grep", (input: {
        pattern: string;
        path?: string;
        glob?: string;
        case_insensitive?: boolean;
        output_mode?: "files_with_matches" | "content" | "count";
        context?: number;
        head_limit?: number;
      }) => {
        let re: RegExp;
        try {
          re = new RegExp(input.pattern, input.case_insensitive ? "i" : "");
        } catch (e) {
          return `Invalid regular expression: ${e instanceof Error ? e.message : String(e)}`;
        }
        const base = abs(input.path);
        if (!existsSync(base)) return `No such path: ${input.path}`;
        const files = statSync(base).isFile() ? [relative(cwd, base)] : listFiles(cwd, base);
        const match = input.glob ? globMatcher(input.glob) : () => true;
        const mode = input.output_mode ?? "files_with_matches";
        const limit = input.head_limit ?? 200;
        const out: string[] = [];
        for (const f of files.sort()) {
          if (out.length >= limit) break;
          if (!match(f)) continue;
          const full = join(cwd, f);
          let buf: Buffer;
          try {
            if (statSync(full).size > 2_000_000) continue;
            buf = readFileSync(full);
          } catch {
            continue;
          }
          if (!isText(buf)) continue;
          const lines = buf.toString("utf8").split("\n");
          const hits = lines.flatMap((l, i) => (re.test(l) ? [i] : []));
          if (!hits.length) continue;
          if (mode === "files_with_matches") out.push(f);
          else if (mode === "count") out.push(`${f}:${hits.length}`);
          else {
            const ctx = input.context ?? 0;
            const shown = new Set<number>();
            for (const h of hits) for (let i = Math.max(0, h - ctx); i <= Math.min(lines.length - 1, h + ctx); i++) shown.add(i);
            for (const i of [...shown].sort((a, b) => a - b)) {
              if (out.length >= limit) break;
              out.push(`${f}:${i + 1}${hits.includes(i) ? ":" : "-"}${lines[i].slice(0, 500)}`);
            }
          }
        }
        if (!out.length) return "No matches.";
        return clip(out.join("\n") + (out.length >= limit ? `\n…(stopped at ${limit} results)` : ""));
      }),
    }),
    Glob: tool({
      description: 'Find files in the checkout by glob, e.g. "**/*.ts" or "src/**/routes*.js". A pattern without a slash matches file names anywhere. Newest first.',
      inputSchema: z.object({
        pattern: z.string(),
        path: z.string().optional().describe("Folder to search in (default: the whole checkout)"),
      }),
      execute: guarded("Glob", ({ pattern, path }: { pattern: string; path?: string }) => {
        const base = abs(path);
        if (!existsSync(base)) return `No such path: ${path}`;
        const match = globMatcher(pattern);
        const files = listFiles(cwd, base)
          .filter((f) => match(relative(relative(cwd, base) || ".", f).split(sep).join("/")))
          .map((f) => ({ f, t: statSync(join(cwd, f)).mtimeMs }))
          .sort((a, b) => b.t - a.t)
          .map((x) => x.f);
        if (!files.length) return "No files found.";
        return files.slice(0, 500).join("\n") + (files.length > 500 ? `\n…(${files.length - 500} more)` : "");
      }),
    }),
  };

  if (access !== "build") return tools;

  return {
    ...tools,
    Edit: tool({
      description:
        "Replace exact text in a file. old_string must appear exactly once unless replace_all is true. " +
        "Include enough surrounding lines to make it unique, with the file's exact indentation.",
      inputSchema: z.object({
        file_path: z.string(),
        old_string: z.string(),
        new_string: z.string(),
        replace_all: z.boolean().optional(),
      }),
      execute: guarded("Edit", ({ file_path, old_string, new_string, replace_all }: { file_path: string; old_string: string; new_string: string; replace_all?: boolean }) => {
        const p = abs(file_path);
        if (!existsSync(p)) return `No such file: ${file_path}. Use Write to create it.`;
        if (old_string === new_string) return "old_string and new_string are the same: nothing to change.";
        const text = readFileSync(p, "utf8");
        if (old_string === "") return "old_string is empty. Use Write to create or replace a whole file.";
        const count = text.split(old_string).length - 1;
        if (count === 0) return `old_string was not found in ${file_path}. Read the file and copy the text exactly.`;
        if (count > 1 && !replace_all) return `old_string appears ${count} times in ${file_path}. Add surrounding lines to make it unique, or set replace_all.`;
        writeFileSync(p, replace_all ? text.split(old_string).join(new_string) : text.replace(old_string, () => new_string));
        return `Edited ${file_path}${count > 1 ? ` (${count} replacements)` : ""}.`;
      }),
    }),
    Write: tool({
      description: "Create a file, or replace one completely, with the given content. Parent folders are created.",
      inputSchema: z.object({ file_path: z.string(), content: z.string() }),
      execute: guarded("Write", ({ file_path, content }: { file_path: string; content: string }) => {
        const p = abs(file_path);
        mkdirSync(dirname(p), { recursive: true });
        const existed = existsSync(p);
        writeFileSync(p, content);
        return `${existed ? "Replaced" : "Created"} ${file_path} (${content.split("\n").length} lines).`;
      }),
    }),
    Bash: tool({
      description:
        "Run a shell command in the worktree, e.g. the tests or a linter. Returns the exit code and output. " +
        "Don't commit, push, merge or call gh: Keel does that.",
      inputSchema: z.object({
        command: z.string(),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe("Default 120000 (2 minutes)"),
      }),
      execute: guarded("Bash", ({ command, timeout_ms }: { command: string; timeout_ms?: number }) => runCommand(cwd, command, timeout_ms ?? 120_000, policy)),
    }),
  };
}
