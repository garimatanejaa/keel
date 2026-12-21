// Starting from a design: reading Figma, and what every stage gets to see of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFigmaLink, readFigma } from "../dist/figma.js";
import { runBuild } from "../dist/build.js";
import { answerQuestions, runPlan } from "../dist/plan.js";
import { loadDesign, readSources, saveDesign } from "../dist/screens.js";
import { scrubbedEnv } from "../dist/sandbox.js";
import { featureDir, loadState } from "../dist/state.js";
import { PNG, startFigma, TOKEN } from "./figma.fixture.mjs";
import { approved, builder, fakeModel, planner, review, setup, withModel } from "./support.js";

const link = (node) => ({ file: "KEY1", node });

async function withFigma(fn, options) {
  const figma = await startFigma(options);
  const before = { FIGMA_TOKEN: process.env.FIGMA_TOKEN, FIGMA_API_URL: process.env.FIGMA_API_URL };
  Object.assign(process.env, { FIGMA_TOKEN: TOKEN, FIGMA_API_URL: figma.url });
  const printed = [];
  const { log } = console;
  console.log = (line) => printed.push(line);
  try {
    return await fn(figma, printed);
  } finally {
    console.log = log;
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await figma.close();
  }
}

test("links: the file and node, from every kind of design link; anything else is explained", () => {
  assert.deepEqual(parseFigmaLink("https://www.figma.com/design/KEY1/Shop-app?node-id=1-2&t=abc-1"), link("1:2"));
  assert.deepEqual(parseFigmaLink("https://figma.com/file/KEY1/Shop?type=design&node-id=1%3A2"), link("1:2"));
  assert.deepEqual(parseFigmaLink("https://www.figma.com/design/KEY1/branch/KEY2/Shop?node-id=I1-2%3B3-4"), { file: "KEY2", node: "I1:2;3:4" });
  assert.equal(parseFigmaLink("docs/prd.md"), null);
  assert.equal(parseFigmaLink("https://figma.com.example.org/design/KEY1/x?node-id=1-2"), null);
  assert.throws(() => parseFigmaLink("https://www.figma.com/design/KEY1/Shop-app"), /whole Figma file.*Copy link to selection/);
  assert.throws(() => parseFigmaLink("https://www.figma.com/board/KEY1/Ideas?node-id=1-2"), /isn't to one/);
});

test("a screen: its picture, and its layers with text, sizes, colours, styles and components", async () => {
  const { design, requests } = await withFigma(async (figma) => ({ design: await readFigma(link("1:2")), requests: figma.requests }));
  assert.equal(design.title, "Login");
  assert.deepEqual(design.screens, [{ name: "Login", ext: ".png", data: PNG }]);
  assert.equal(
    design.outline,
    `### Login

- frame "Login": 390×844, column, gap 16, padding 48 24 24 24, fill #FFFFFF
  - drawing "Logo": 40×40
  - "Welcome back": 300×24, Inter 700 24/32, text style "heading/lg", colour #111827 ("text/primary")
  - component Button (Label=Sign in, State=Disabled) "Button": 342×48, fill #2563EB at 50%, border 2 #000000, radius 8
    - "Sign in": 300×24, Inter 400 16/24, colour #111827`,
  );
  // Two reads per link, both with the token. The picture comes from elsewhere, and without it.
  assert.deepEqual(requests.map((r) => [r.path, r.token]), [["/v1/files/KEY1/nodes", TOKEN], ["/v1/images/KEY1", TOKEN], ["/render/1:2.png", undefined]]);
  assert.deepEqual(requests[1].query, { ids: "1:2", format: "png", scale: "2.00" });
});

test("a section: every screen in reading order, with the designer's notes", async () => {
  const design = await withFigma(() => readFigma(link("2:1")));
  assert.equal(design.title, "Accounts");
  assert.deepEqual(design.screens.map((s) => s.name), ["Login", "Sign up"]);
  assert.match(design.outline, /### Notes beside the screens\n\n- "Email login only\. No Google button\."/);
});

test("too much for one feature: says what it left out, and scales big screens down", async () => {
  await withFigma(async (figma, printed) => {
    const page = await readFigma(link("3:1"));
    assert.equal(page.title, "Shop app", "a page called Page 1 says nothing, so the file's name is used");
    assert.equal(page.screens.length, 7, "8, minus one Figma couldn't draw");
    assert.match(printed.join("\n"), /has 10 screens.*leaves out "S9", "S10"[\s\S]*couldn't draw "S2"/);
    const table = await readFigma(link("4:1"));
    assert.ok(table.outline.length < 41_000);
    assert.match(table.outline, /more layers left out\. The pictures show them\.\)$/);
    assert.match(printed.at(-1), /more layers than Keel sends/);
    assert.equal(figma.requests.filter((r) => r.path.startsWith("/v1/images")).at(-1).query.scale, "0.22");
  });
});

test("pictures too big for a model as PNG come as JPEG instead", async () => {
  await withFigma(async (figma) => {
    const design = await readFigma(link("6:1"));
    assert.deepEqual(design.screens, [{ name: "Photos", ext: ".jpg", data: PNG }]);
    assert.deepEqual(figma.requests.filter((r) => r.path.startsWith("/v1/images")).map((r) => r.query.format), ["png", "jpg"]);
  });
});

test("refusals say what to do next, and never show the token", async () => {
  const failure = (node, options, env = {}) =>
    withFigma(async () => {
      Object.assign(process.env, env);
      const error = await readFigma(link(node)).then(() => assert.fail("it worked"), (e) => e.message);
      assert.ok(!error.includes(process.env.FIGMA_TOKEN || "figd_"), error);
      return error;
    }, options);
  assert.match(await failure("1:2", {}, { FIGMA_TOKEN: "" }), /needs a Figma token.*Settings > Security.*export FIGMA_TOKEN/);
  assert.match(await failure("1:2", {}, { FIGMA_TOKEN: "figd_wrong" }), /refused\. The token is wrong.*"Invalid token"/);
  assert.match(await failure("7:7"), /nothing at that link any more/);
  assert.match(await failure("5:1"), /"Empty" has no screens/);
  const monthly = { status: 429, headers: { "retry-after": "864000", "x-figma-rate-limit-type": "low" } };
  assert.match(await failure("1:2", { refuse: () => monthly }), /used up; it opens again in about 10 days\. View and Collab seats.*export the screen as a PNG/);
  const elsewhere = await startFigma();
  assert.match(await failure("1:2", { refuse: () => ({ status: 302, headers: { location: `${elsewhere.url}/v1/files/KEY1/nodes?ids=1:2` } }) }), /Couldn't reach Figma/);
  await elsewhere.close();
  assert.equal(elsewhere.requests.length, 0, "the token never follows a redirect");
  assert.match(await failure("1:2", {}, { FIGMA_API_URL: "http://127.0.0.1:1" }), /Couldn't reach Figma/);
  assert.equal(scrubbedEnv({ FIGMA_TOKEN: TOKEN }).FIGMA_TOKEN, undefined, "the builder's commands never get it");
});

test("a short rate limit is waited out", async () => {
  await withFigma(
    async (_figma, printed) => {
      assert.equal((await readFigma(link("1:2"))).title, "Login");
      assert.match(printed.join("\n"), /slow down; trying again in 1s/);
    },
    { refuse: (n) => (n === 1 ? { status: 429, headers: { "retry-after": "1" } } : null) },
  );
});

test("sources: one PRD at most, images and links beside it, nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-src-"));
  const at = (name, data = "x") => {
    writeFileSync(join(dir, name), data);
    return join(dir, name);
  };
  const [prd, other, shot] = [at("a.md"), at("b.md"), at("Login.PNG", PNG)];
  assert.deepEqual(readSources([prd, shot, "https://figma.com/design/KEY1/x?node-id=1-2"]).map((s) => s.kind), ["prd", "image", "figma"]);
  assert.throws(() => readSources([prd, other]), /one PRD at a time/);
  assert.throws(() => readSources(["https://example.com/prd"]), /can read Figma links, not this one/);
  assert.throws(() => readSources([at("big.jpg", Buffer.alloc(5_000_001))]), /over 5 MB/);
  assert.equal(await loadDesign(readSources([prd])), null);
  const design = await loadDesign(readSources([shot]));
  assert.deepEqual([design.title, design.screens[0].ext], ["Login", ".png"]);
});

/** A feature that starts from a design, with no PRD yet. */
async function designed(options) {
  const project = setup(options);
  rmSync(join(featureDir(project.root, "demo"), "prd.md"));
  saveDesign(project.root, project.state, await withFigma(() => readFigma(link("1:2"))));
  return project;
}

/** Plans like `planner`, writing the PRD first, and keeps the pictures each request carried. */
function designPlanner(options) {
  const plan = planner(options);
  return fakeModel((call) => (call.prompt.includes("Stage: Understand (PRD)") ? "# Sign in with email\n\n## What changes\nPeople can sign in." : plan.respond(call)));
}

test("from a design alone: Keel writes the PRD, asks the person to check it, and shows the screens once per session", async () => {
  const { root, config, state, run } = await designed();
  state.nonInteractive = false;
  const fake = designPlanner();
  await withModel(fake, () => runPlan(run));
  let saved = loadState(root, "demo");
  assert.equal(saved.phase, "questions", "no questions from the model, but the PRD still needs a person");
  assert.equal(saved.title, "Sign in with email");
  assert.match(readFileSync(join(featureDir(root, "demo"), "questions.json"), "utf8"), /Keel wrote the PRD from your design/);
  // The person fixes the PRD in the file: the later stages work from what it says now.
  writeFileSync(join(featureDir(root, "demo"), "prd.md"), "# Sign in with email\n\nNo password reset yet.\n");
  await withModel(fake, () => answerQuestions({ config, state: saved, root }, "1. I edited it"));
  saved = loadState(root, "demo");
  assert.equal(saved.phase, "designed");
  assert.deepEqual(saved.runs.map((r) => r.step), ["prd", "questions", "spec", "map", "size", "design"]);
  const { calls } = fake;
  assert.ok(calls[0].prompt.startsWith("<screens>"));
  assert.match(calls[0].prompt, /Screen 1: Login[\s\S]*"Welcome back": 300×24[\s\S]*<\/screens>/);
  assert.match(calls[2].prompt, /No password reset yet/);
  assert.deepEqual(calls.map((c) => c.pictures.length), [1, 1, 1, 1, 1, 1], "one copy in each conversation, never repeated");
  assert.equal(calls[0].pictures[0], PNG.toString("base64"));
});

test("a session that starts fresh gets the screens again", async () => {
  const { run } = await designed({ reuseSessions: false });
  const fake = designPlanner();
  await withModel(fake, () => runPlan(run));
  assert.deepEqual(fake.calls.map((c) => [c.userTurns, c.pictures.length]), Array(6).fill([1, 1]));
});

test("--yes: the PRD isn't questioned", async () => {
  const { root, run } = await designed();
  await withModel(designPlanner(), () => runPlan(run));
  assert.equal(loadState(root, "demo").phase, "designed");
});

test("the builder and the reviewer both see the screens", async () => {
  const { root, run, state } = approved();
  saveDesign(root, state, { title: "Login", outline: "- Login", screens: [{ name: "Login", ext: ".png", data: PNG }] });
  const fake = builder({ reviews: [review("changes", [{ file: "a.js", severity: "major", comment: "wrong colour" }]), review("pass")] });
  await withModel(fake, () => runBuild(run));
  assert.equal(loadState(root, "demo").phase, "built");
  assert.ok(fake.calls.length >= 5);
  for (const call of fake.calls) assert.equal(call.pictures.length, 1, call.prompt.slice(0, 200));
});
