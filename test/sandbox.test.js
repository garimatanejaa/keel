// What the builder's commands can reach: the environment they get, and the OS sandbox around them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { excerpt, execute, runCommand } from "../dist/exec.js";
import { DEFAULT_POLICY, launchFor, sandboxStatus, scrubbedEnv, seatbeltProfile } from "../dist/sandbox.js";

process.env.NO_COLOR = "1";
const folder = () => mkdtempSync(join(tmpdir(), "keel-sandbox-"));
const here = sandboxStatus(folder());
/** A folder that's neither temporary nor a cache, so the sandbox shouldn't let anything write there. Null where Keel is building itself: its sandbox already says no. */
function outsideFolder(t) {
  try {
    return mkdtempSync(join(homedir(), ".keel-sandbox-test-"));
  } catch (e) {
    if (process.env.KEEL_EXPECT_SANDBOX) throw e;
    t.skip(`can't write to the home folder here (${e.code})`);
    return null;
  }
}
const skip = !here.sandbox && `no OS sandbox on this machine: ${here.reason}`;

test("environment: no API keys, tokens or passwords, whatever they're called", () => {
  const env = scrubbedEnv(
    {
      PATH: "/bin", HOME: "/home/x", NODE_ENV: "test", KEYBOARD: "us",
      ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b", GOOGLE_GENERATIVE_AI_API_KEY: "c", GEMINI_API_KEY: "d",
      GH_TOKEN: "e", GITHUB_TOKEN: "f", NPM_TOKEN: "g", AWS_SECRET_ACCESS_KEY: "h", SSH_AUTH_SOCK: "/tmp/s",
      STRIPE_KEY: "i", GITLAB_PAT: "j", SENTRY_DSN: "k", DATABASE_URL: "postgres://app:hunter2@db/app",
      API_URL: "https://api.example.com", HTTPS_PROXY: "http://me:pw@proxy:8080", MY_REGISTRY_TOKEN: "l",
    },
    ["MY_REGISTRY_TOKEN"],
  );
  assert.deepEqual(
    Object.keys(env).filter((k) => !/^(GIT_|GCM_|GH_PROMPT|SSH_ASKPASS|CI$)/.test(k)).sort(),
    ["API_URL", "HOME", "HTTPS_PROXY", "KEYBOARD", "MY_REGISTRY_TOKEN", "NODE_ENV", "PATH"],
  );
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.CI, "1", "test runners don't sit in watch mode");
});

test("environment: git has no credential helper left, and auth headers in GIT_CONFIG_* are dropped", () => {
  const dir = folder();
  writeFileSync(join(dir, ".gitconfig"), `[credential]\n\thelper = "!f() { echo username=me; echo password=hunter2; }; f"\n`);
  const plain = { PATH: process.env.PATH, HOME: dir };
  const env = scrubbedEnv({
    ...plain,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: "AUTHORIZATION: basic c2VjcmV0",
    GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: "*",
  });
  assert.doesNotMatch(JSON.stringify(env), /AUTHORIZATION/);
  const passwordWith = (e) => spawnSync("git", ["credential", "fill"], { cwd: dir, env: e, encoding: "utf8", input: "protocol=https\nhost=example.invalid\n\n", timeout: 10_000 }).stdout;
  assert.match(passwordWith({ ...plain, GIT_CONFIG_NOSYSTEM: "1" }), /hunter2/, "the helper works when it's asked");
  assert.doesNotMatch(passwordWith(env), /hunter2/, "and a builder's git doesn't ask it");
  assert.equal(execFileSync("git", ["config", "safe.directory"], { cwd: dir, env, encoding: "utf8" }).trim(), "*", "harmless settings stay");
});

test("commands: no input to wait for, and a timeout ends everything they started", async () => {
  const dir = folder();
  assert.match(await runCommand(dir, "cat", 10_000), /^Exit code 0/);
  const started = Date.now();
  const res = await execute(dir, "sleep 30 & sleep 30; echo late", 300);
  assert.deepEqual([res.code, res.timedOut], [null, true]);
  assert.ok(Date.now() - started < 5_000);
});

test("excerpt: a failure in the middle of long output is kept, with the totals at the end", () => {
  const passing = (n) => Array.from({ length: n }, (_, i) => `ok ${i} - fine\n  ---\n  duration_ms: 1\n  ...`).join("\n");
  const long = `${passing(300)}\nnot ok 301 - adds up\n  error: 'expected 4, got 5'\n${passing(300)}\n# fail 1`;
  const shown = excerpt(long, 3000);
  assert.ok(shown.length < 3300);
  assert.match(shown, /^Failures:\nnot ok 301 - adds up\n {2}error: 'expected 4, got 5'/);
  assert.match(shown, /# fail 1$/);
  for (const line of ["--- FAIL: TestX (0.00s)", "FAILED tests/test_a.py::test_x - assert 1 == 2", "src/a.ts(3,1): error TS2322: no", "test a::b ... FAILED", "  ✖ adds up (2ms)", "error[E0308]: mismatched types"]) {
    assert.match(excerpt(`${line}\n${passing(300)}`, 3000), /^Failures:/, line);
  }
  assert.equal(excerpt("short", 3000), "short");
  assert.doesNotMatch(excerpt(passing(300), 3000), /Failures:/);
});

test("macOS profile: writes only to the allowed folders, credentials unreadable, .git file fixed", () => {
  const profile = seatbeltProfile(["/w/wt", "/tmp"], false, ["/home/x/.ssh"], ["/w/wt/.git"]);
  const at = (rule) => {
    const i = profile.indexOf(rule);
    assert.ok(i >= 0, rule);
    return i;
  };
  assert.ok(at("(deny file-write*)") < at('(allow file-write* (subpath "/w/wt") (subpath "/tmp")'), "later rules win");
  assert.ok(at('(allow file-write* (subpath "/w/wt")') < at('(deny file-write* (subpath "/w/wt/.git"))'));
  assert.ok(at("(deny network*)") < at('(allow network-outbound (remote ip "localhost:*"))'));
  assert.ok(at('(allow network* (subpath "/"))') < at('(deny network-outbound (subpath "/home/x/.ssh"))'));
  at('(deny file-read* (subpath "/home/x/.ssh"))');
  assert.doesNotMatch(seatbeltProfile(["/w"], true), /deny network\*/);
});

test("launch: off is plain bash; required refuses to run without a sandbox", () => {
  assert.deepEqual(launchFor("/w", "ls", { ...DEFAULT_POLICY, sandbox: "off" }), { file: "bash", args: ["-c", "ls"], sandbox: null });
  assert.throws(() => launchFor("/w", "ls", { ...DEFAULT_POLICY, sandbox: "required" }, "win32"), /"required", but Keel has no sandbox for win32/);
});

test("launch: a sandbox that's installed but can't start is noticed, not used", () => {
  const bin = folder();
  writeFileSync(join(bin, "bwrap"), "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n", { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const cwd = folder();
    const status = sandboxStatus(cwd, DEFAULT_POLICY, "linux");
    assert.equal(status.sandbox, null);
    assert.match(status.reason, /installed but doesn't work here \(bwrap: setting up uid map: Permission denied\).*user namespaces/);
    assert.equal(launchFor(cwd, "ls", DEFAULT_POLICY, "linux").sandbox, null);
  } finally {
    process.env.PATH = path;
  }
});

test("sandbox: this machine has one that works", { skip: !process.env.KEEL_EXPECT_SANDBOX && "only checked in CI" }, () => {
  assert.ok(here.sandbox, here.reason);
  const offline = sandboxStatus(folder(), { ...DEFAULT_POLICY, network: false });
  assert.ok(offline.sandbox, offline.reason);
});

test("sandbox: a command can write to its worktree and nowhere else", { skip }, async (t) => {
  const dir = folder();
  writeFileSync(join(dir, ".git"), "gitdir: /somewhere\n");
  const outside = outsideFolder(t);
  if (!outside) return;
  try {
    const out = await runCommand(dir, `echo ok > inside.txt; echo bad > ${JSON.stringify(join(outside, "x.txt"))}; echo "gitdir: /evil" > .git`, 20_000);
    assert.equal(readFileSync(join(dir, "inside.txt"), "utf8").trim(), "ok");
    assert.ok(!existsSync(join(outside, "x.txt")), out);
    assert.equal(readFileSync(join(dir, ".git"), "utf8"), "gitdir: /somewhere\n", "the file that says which repo this is can't be changed");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("sandbox: credential files can't be read, unless passFiles says so", { skip }, async (t) => {
  const dir = folder();
  const secrets = outsideFolder(t);
  if (!secrets) return;
  mkdirSync(join(secrets, "folder"));
  writeFileSync(join(secrets, "folder", "key"), "hunter2\n");
  writeFileSync(join(secrets, "token"), "hunter2\n");
  const hide = [join(secrets, "folder"), join(secrets, "token")];
  // Through node, so it isn't the command check that stops it.
  const readBoth = `for f in folder/key token; do node -e 'process.stdout.write(require("fs").readFileSync(process.argv[1], "utf8"))' "${secrets}/$f"; done`;
  try {
    assert.doesNotMatch(await runCommand(dir, readBoth, 20_000, { ...DEFAULT_POLICY, hide }), /hunter2/);
    const passed = await runCommand(dir, readBoth, 20_000, { ...DEFAULT_POLICY, hide, passFiles: [join(secrets, "token")] });
    assert.equal(passed.match(/hunter2/g)?.length, 1, passed);
  } finally {
    rmSync(secrets, { recursive: true, force: true });
  }
});

test("sandbox: network off still lets tests talk to a local server", { skip }, async () => {
  const dir = folder();
  writeFileSync(
    join(dir, "local.mjs"),
    `import { createServer } from "node:http";
const s = createServer((_, res) => res.end("pong")).listen(0, "127.0.0.1", async () => {
  console.log(await (await fetch("http://127.0.0.1:" + s.address().port)).text());
  s.close();
  await fetch("http://1.1.1.1", { signal: AbortSignal.timeout(3000) }).then(() => console.log("ONLINE"), () => console.log("cut off"));
});`,
  );
  const out = await runCommand(dir, "node local.mjs", 20_000, { ...DEFAULT_POLICY, network: false });
  assert.match(out, /pong\ncut off/);
});
