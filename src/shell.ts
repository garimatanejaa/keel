import { homedir, tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { inside } from "./paths.js";

/**
 * The builder's shell commands are read here before they run. This is a guardrail that explains
 * itself to the agent, not the security boundary: a shell can always say the same thing another way.
 * The boundary is in sandbox.ts (no credentials, and an OS sandbox where there is one).
 *
 * parseShell understands the parts of bash that decide *which programs run*: quotes, escapes,
 * substitutions, here-documents, redirections and operators. So `echo "a; git push"` is one harmless
 * command, and `if x; then git push; fi` is not.
 */
export interface SimpleCommand {
  /** The words after quotes and escapes are removed. An unquoted `$` stays a plain `$`. */
  words: string[];
  /** Files it writes to through a redirection. */
  writes: string[];
  /** Here-document or here-string text fed to it. */
  stdin?: string;
}

/** Stands for a `$` the shell takes literally (single-quoted or escaped), so it's never read as a variable. */
const LITERAL_DOLLAR = "\u0001";
/** Stands for the output of a command substitution: a value nobody can know before it runs. */
const SUBSTITUTED = "$SUB";

/** Every simple command in `src`, including those inside substitutions, in the order they appear. */
export function parseShell(src: string): SimpleCommand[] {
  const out: SimpleCommand[] = [];
  let cmd: SimpleCommand = { words: [], writes: [] };
  let word: string | null = null; // null: between words. "": an empty quoted word.
  let quoted = false;
  let next: "word" | "write" | "skip" | "heredoc" | "herestring" = "word";
  const heredocs: Array<{ end: string; expand: boolean; dash: boolean; cmd: SimpleCommand }> = [];
  let dash = false;
  let i = 0;

  const append = (s: string) => {
    word = (word ?? "") + s;
  };
  const endWord = () => {
    if (word === null) return;
    if (next === "word") cmd.words.push(word);
    else if (next === "write") cmd.writes.push(word);
    else if (next === "herestring") cmd.stdin = word;
    else if (next === "heredoc") heredocs.push({ end: word, expand: !quoted, dash, cmd });
    next = "word";
    word = null;
    quoted = false;
  };
  const endCommand = () => {
    endWord();
    next = "word";
    if (cmd.words.length || cmd.writes.length) out.push(cmd);
    cmd = { words: [], writes: [] };
  };
  /** From just after an opening `(`: the index of its matching `)`. */
  const closing = (from: number) => {
    let depth = 1;
    for (let j = from; j < src.length; j++) {
      const ch = src[j];
      if (ch === "\\") j++;
      else if (ch === "'") j = src.indexOf("'", j + 1) < 0 ? src.length : src.indexOf("'", j + 1);
      else if (ch === '"') {
        for (j++; j < src.length && src[j] !== '"'; j++) if (src[j] === "\\") j++;
      } else if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) return j;
    }
    return src.length;
  };
  const backtickEnd = (from: number) => {
    let j = from;
    while (j < src.length && src[j] !== "`") j += src[j] === "\\" ? 2 : 1;
    return j;
  };
  /** At a `$` or a backtick: consume the expansion, check what runs inside it, and return its text. */
  const expansion = (): string => {
    if (src[i] === "`") {
      const end = backtickEnd(i + 1);
      out.push(...parseShell(src.slice(i + 1, end).replace(/\\([`$\\])/g, "$1")));
      i = end + 1;
      return SUBSTITUTED;
    }
    if (src[i + 1] === "(") {
      const end = closing(i + 2);
      out.push(...parseShell(src.slice(i + 2, end)));
      i = end + 1;
      return SUBSTITUTED;
    }
    if (src[i + 1] === "{") {
      let depth = 0;
      let j = i + 1;
      for (; j < src.length; j++) {
        if (src[j] === "{") depth++;
        else if (src[j] === "}" && --depth === 0) break;
      }
      const inner = src.slice(i + 2, j);
      out.push(...substitutionsIn(inner));
      i = j + 1;
      return `\${${inner}}`;
    }
    i++;
    return "$";
  };

  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      if (src[i + 1] !== "\n") append(src[i + 1] === "$" ? LITERAL_DOLLAR : (src[i + 1] ?? ""));
      quoted = true;
      i += 2;
    } else if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      append(src.slice(i + 1, end < 0 ? src.length : end).replaceAll("$", LITERAL_DOLLAR));
      quoted = true;
      i = end < 0 ? src.length : end + 1;
    } else if (ch === '"') {
      append("");
      quoted = true;
      for (i++; i < src.length && src[i] !== '"'; ) {
        if (src[i] === "\\" && /[$`"\\\n]/.test(src[i + 1] ?? "")) {
          append(src[i + 1] === "$" ? LITERAL_DOLLAR : src[i + 1] === "\n" ? "" : src[i + 1]);
          i += 2;
        } else if (src[i] === "$" || src[i] === "`") append(expansion());
        else append(src[i++]);
      }
      i++;
    } else if (ch === "$" || ch === "`") {
      append(expansion());
    } else if (ch === "\n") {
      endCommand();
      i++;
      for (const doc of heredocs.splice(0)) {
        const body: string[] = [];
        while (i < src.length) {
          const eol = src.indexOf("\n", i) < 0 ? src.length : src.indexOf("\n", i);
          const line = src.slice(i, eol);
          i = eol + 1;
          if ((doc.dash ? line.replace(/^\t+/, "") : line) === doc.end) break;
          body.push(line);
        }
        doc.cmd.stdin = body.join("\n");
        if (doc.expand) out.push(...substitutionsIn(doc.cmd.stdin));
      }
    } else if (/[ \t\r]/.test(ch)) {
      endWord();
      i++;
    } else if (ch === "#" && word === null) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if ((ch === "<" || ch === ">") && src[i + 1] === "(") {
      const end = closing(i + 2);
      out.push(...parseShell(src.slice(i + 2, end)));
      append(SUBSTITUTED);
      i = end + 1;
    } else if (ch === ">" || (ch === "&" && src[i + 1] === ">")) {
      if (word !== null && !quoted && /^\d+$/.test(word)) word = null; // the file descriptor in `2>`
      endWord();
      i += ch === "&" ? 2 : 1;
      if (src[i] === ">" || src[i] === "|") i++;
      if (src[i] === "&") {
        i++;
        next = /[\d-]/.test(src[i] ?? "") ? "skip" : "write"; // `2>&1` copies a descriptor, `>&file` writes
      } else next = "write";
    } else if (ch === "<") {
      if (word !== null && !quoted && /^\d+$/.test(word)) word = null;
      endWord();
      if (src.startsWith("<<<", i)) {
        next = "herestring";
        i += 3;
      } else if (src.startsWith("<<", i)) {
        next = "heredoc";
        dash = src[i + 2] === "-";
        i += dash ? 3 : 2;
      } else {
        next = "skip";
        i += src[i + 1] === ">" || src[i + 1] === "&" ? 2 : 1;
      }
    } else if (/[;&|()]/.test(ch)) {
      endCommand();
      i++;
    } else {
      append(ch);
      i++;
    }
  }
  endCommand();
  return out;
}

/** Commands run by `$(…)` and backticks in text that is otherwise data (a here-document, `${x:-…}`). */
function substitutionsIn(text: string): SimpleCommand[] {
  // Inside double quotes only expansions are special, so quote the text and keep what they run.
  const parsed = parseShell(`"${text.replace(/"/g, '\\"')}"`);
  return parsed.slice(0, -1);
}

// ─── The rules ───────────────────────────────────────────────────────────────

const HISTORY = "Agents don't rewrite or merge history.";
const UNDO = "Keel owns the worktree's git state. To undo a file, run `git show HEAD:<path> > <path>`.";
const NO_STAGING = "You don't need git to stage, move or delete files: change them directly and Keel stages everything.";

/** Subcommands worth a specific answer. Anything else that isn't in GIT_READ gets a general one. */
const GIT_BLOCKED: Record<string, string> = {
  push: "Agents never push. Keel pushes the branch when you run `keel pr`.",
  commit: "Keel commits once the reviewer passes. Leave changes uncommitted.",
  merge: HISTORY,
  rebase: HISTORY,
  "cherry-pick": HISTORY,
  revert: HISTORY,
  am: HISTORY,
  pull: HISTORY,
  "update-ref": HISTORY,
  "filter-branch": HISTORY,
  "filter-repo": HISTORY,
  reset: UNDO,
  restore: UNDO,
  checkout: UNDO,
  switch: UNDO,
  stash: UNDO,
  clean: UNDO,
  add: NO_STAGING,
  rm: NO_STAGING,
  mv: NO_STAGING,
};

/** git subcommands that only look (plus `apply`, which only edits files in the worktree). */
const GIT_READ = new Set(
  (
    "status diff log show blame annotate grep ls-files ls-tree rev-parse rev-list describe cat-file shortlog merge-base name-rev " +
    "check-ignore check-attr for-each-ref show-ref diff-tree diff-index diff-files range-diff cherry whatchanged count-objects var version help apply"
  ).split(" "),
);
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
/** `git -c` can define an alias, a hook path or a program to run, so only harmless keys are allowed. */
const GIT_SAFE_CONFIG = /^(color\.|core\.quotepath|core\.pager=cat$|diff\.(noprefix|renames|context|algorithm|mnemonicprefix)|log\.|advice\.|user\.)/i;

/** Programs that run the rest of the line as another command, and their options that take a value. */
const WRAPPERS: Record<string, string[]> = {
  env: ["-u", "--unset", "-C", "--chdir"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  nice: ["-n", "--adjustment"],
  ionice: ["-c", "-n"],
  stdbuf: ["-i", "-o", "-e"],
  xargs: ["-I", "-i", "-n", "-P", "-L", "-d", "-s", "-a", "-E"],
  time: ["-f", "-o"],
  exec: ["-a"],
  caffeinate: ["-t", "-w"],
  command: [],
  builtin: [],
  nohup: [],
  setsid: [],
};
/** Words that come before a command without being one. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "}", "coproc"]);
const NEVER = new Set("sudo su doas ssh scp sftp rsync eval osascript security crontab launchctl systemctl".split(" "));
const GITHUB_CLIS = new Set(["gh", "hub", "glab"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const CHANGES_FILES = new Set("rm rmdir unlink mv cp ln install chmod chown truncate shred dd tee touch mkdir".split(" "));
const INTERPRETERS = /^(python[\d.]*|node|nodejs|deno|bun|perl|ruby|php)$/;
const INLINE_CODE = /^(-c|-e|-p|-pe|-r|--eval|--print|eval)$/;
/** git or gh called from inline code: `os.system('git push')`, `['git', 'push']`. */
const CODE_RUNS_GIT = new RegExp(`\\bgit\\b[\\s"',\\[\\]]+(${Object.keys(GIT_BLOCKED).join("|")})\\b`);
const CODE_RUNS_GH = /\bgh\b[\s"',[\]]+(pr|api|repo|release|auth|issue|workflow|run|secret)\b/;

/** Why a shell command is blocked in a build, or null. `cwd` is the worktree. */
export function checkCommand(cwd: string, command: string): string | null {
  return checkParsed(cwd, parseShell(command), 0);
}

function checkParsed(root: string, commands: SimpleCommand[], depth: number): string | null {
  if (depth > 4) return "That command nests too deeply for Keel to check. Run it more directly.";
  const stay = `Stay inside the worktree (${root}).`;
  let dir = root; // follows `cd`, so `cd src && rm ../x` is understood

  /** Fill in the two variables Keel can know. */
  const known = (p: string) => p.replace(/^\$(PWD\b|\{PWD\})/, () => dir).replace(/^(\$(HOME\b|\{HOME\})|~(?=\/|$))/, () => homedir());
  const absolute = (p: string) => resolve(dir, known(p).replaceAll(LITERAL_DOLLAR, "$"));
  /** True for a path outside the worktree, or one only a variable knows. */
  const outside = (p: string) => known(p).includes("$") || /^~[^/]/.test(p) || !inside(root, absolute(p));
  /** Like outside, but temp folders are fine to write to (unless the worktree itself lives in one). */
  const forbidden = (raw: string) => {
    if (!outside(raw)) return false;
    if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(raw)) return false;
    const temps = ["/tmp", tmpdir()];
    if (known(raw).includes("$") || temps.some((t) => inside(t, root))) return true;
    return !temps.some((t) => inside(t, absolute(raw)) && absolute(raw) !== resolve(t));
  };

  for (const cmd of commands) {
    if (cmd.writes.some(forbidden)) return `Writes must stay inside the worktree (${root}).`;
    const words = unwrap(cmd.words);
    if (typeof words === "string") return words;
    const [prog, ...args] = words;
    if (!prog) continue;
    if (/[$*?]|^\{.*,/.test(known(prog))) return "Call programs by name, not through a variable, a pattern or a command substitution.";
    const name = basename(prog);
    if (NEVER.has(name)) return `\`${name}\` isn't allowed inside a Keel build.`;
    if (GITHUB_CLIS.has(name)) return "Only Keel talks to GitHub.";

    if (name === "git") {
      const reason = checkGit(args, outside, stay);
      if (reason) return reason;
    } else if (SHELLS.has(name)) {
      const flag = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
      const runsFile = args.some((a) => !a.startsWith("-") || a === "--version" || a === "--help");
      const script = flag >= 0 ? args[flag + 1] : runsFile ? "" : cmd.stdin;
      if (script === undefined) return "Don't pipe text into a shell: run the commands directly.";
      const reason = checkParsed(root, parseShell(script.replaceAll(LITERAL_DOLLAR, "$")), depth + 1);
      if (reason) return reason;
    } else if (INTERPRETERS.test(name)) {
      const code = [...args.filter((_, i) => INLINE_CODE.test(args[i - 1] ?? "")), cmd.stdin ?? ""].join("\n");
      const blocked = code.match(CODE_RUNS_GIT);
      if (blocked) return GIT_BLOCKED[blocked[1]];
      if (CODE_RUNS_GH.test(code)) return "Only Keel talks to GitHub.";
    } else if (name === "cd" || name === "pushd") {
      const target = args.find((a) => !a.startsWith("-"));
      if (target === undefined || outside(target)) return stay;
      dir = absolute(target);
    } else if (name === "source" || name === ".") {
      if (args[0] && outside(args[0])) return stay;
    } else if (name === "find") {
      const start = args.filter((a, i) => !a.startsWith("-") && args.slice(0, i).every((b) => !b.startsWith("-")));
      const exec = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
      if ((exec >= 0 || args.includes("-delete")) && start.some(forbidden)) return `Changes must stay inside the worktree (${root}).`;
      if (exec >= 0) {
        const reason = checkParsed(root, [{ words: args.slice(exec + 1).filter((a) => !/^(;|\+|\{\})$/.test(a)), writes: [] }], depth + 1);
        if (reason) return reason;
      }
    } else if (CHANGES_FILES.has(name)) {
      const paths = args.filter((a) => !a.startsWith("-")).flatMap((a) => (name === "dd" ? (a.startsWith("of=") ? [a.slice(3)] : []) : [a]));
      if (paths.some(forbidden)) return `Changes must stay inside the worktree (${root}).`;
    } else if (name === "sed" && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a))) {
      if (args.filter((a) => !a.startsWith("-")).slice(1).some(forbidden)) return `Changes must stay inside the worktree (${root}).`;
    }
  }
  return null;
}

/** Drop keywords, VAR=value words and wrappers like `env` or `timeout 60`, leaving the real command. */
function unwrap(words: string[]): string[] | string {
  let rest = words;
  for (;;) {
    const [w] = rest;
    if (w === undefined) return rest;
    if (w === "function") {
      rest = rest.slice(2);
      continue;
    }
    if (KEYWORDS.has(w) || /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w)) {
      rest = rest.slice(1);
      continue;
    }
    const wrapper = basename(w);
    const values = Object.hasOwn(WRAPPERS, wrapper) ? WRAPPERS[wrapper] : undefined;
    if (!values) return rest;
    let i = 1;
    if (wrapper === "command" && /^-[vV]$/.test(rest[1] ?? "")) return []; // `command -v git` only looks it up
    while (i < rest.length && rest[i].startsWith("-")) {
      if (wrapper === "env" && /^(-S|--split-string)/.test(rest[i])) return "Run the command directly, not through `env -S`.";
      i += values.includes(rest[i]) ? 2 : 1;
    }
    if (wrapper === "timeout") i++; // the duration
    rest = rest.slice(i);
    if (wrapper === "xargs" && rest.length === 1 && basename(rest[0]) === "git") return "Run git directly, not through `xargs`.";
  }
}

function checkGit(args: string[], outside: (p: string) => boolean, stay: string): string | null {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const [opt, inline] = args[i].split(/=(.*)/s);
    const value = inline ?? args[i + 1] ?? "";
    if (["-C", "--git-dir", "--work-tree"].includes(opt) && outside(value)) return stay;
    if ((opt === "-c" && !GIT_SAFE_CONFIG.test(value)) || opt === "--config-env" || opt === "--exec-path") {
      return "That git option can run other programs or change where git points. Leave it out.";
    }
    i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (rest.some((a) => /^(-O|--open-files-in-pager|--ext-diff|--output|--unsafe-paths)/.test(a))) return "That git option runs a program or writes a file. Leave it out.";
  if (sub === undefined || GIT_READ.has(sub)) return null;
  if (Object.hasOwn(GIT_BLOCKED, sub)) return GIT_BLOCKED[sub];
  // Listing branches and tags is fine; creating, moving and deleting them isn't.
  if ((sub === "branch" || sub === "tag") && rest.every((a) => /^(-a|-r|-v|-vv|-l|--list|--all|--show-current|--(no-)?(contains|merged)(=.*)?)$/.test(a))) return null;
  if (sub === "config" && rest[0] === "--get" && !/extraheader|credential|url\./i.test(rest[1] ?? "")) return null;
  return `\`git ${sub.replaceAll(LITERAL_DOLLAR, "$")}\` isn't allowed in a build: only git commands that look (status, diff, log, show…). Keel does the rest.`;
}
