// The scripted model's part in examples/prds/due-dates.md: what it says and which tools it calls at
// each stage. The builder's first version has a real bug (it accepts 2026-02-30), which the reviewer
// sends back, so the run shows a full builder ⇄ reviewer round.

const json = (value) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
const read = (file_path) => ({ name: "Read", input: { file_path } });
const edit = (file_path, old_string, new_string) => ({ name: "Edit", input: { file_path, old_string, new_string } });
const write = (file_path, content) => ({ name: "Write", input: { file_path, content } });
const bash = (command) => ({ name: "Bash", input: { command } });

export const ANSWERS = "1. Local time. 2. Keep the order they were added in; only `todo overdue` sorts.";

const DATES_V1 = `/** Due dates are local calendar days written YYYY-MM-DD, so they compare and sort as plain strings. */
const pad = (n) => String(n).padStart(2, "0");

export const dayOf = (date) => \`\${date.getFullYear()}-\${pad(date.getMonth() + 1)}-\${pad(date.getDate())}\`;

/** "today", "tomorrow" or YYYY-MM-DD, as YYYY-MM-DD. Throws on anything else. */
export function parseDue(text, now = new Date()) {
  const word = text.trim().toLowerCase();
  if (word === "today") return dayOf(now);
  if (word === "tomorrow") return dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(word)) throw new Error(\`"\${text}" isn't a date. Use YYYY-MM-DD, today or tomorrow.\`);
  return word;
}

/** Past due means the day is over: something due today isn't overdue yet. */
export const isOverdue = (item, today) => Boolean(item.due) && !item.done && item.due < today;
`;

const DATES_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { isOverdue, parseDue } from "../src/dates.js";

const newYearsEve = new Date(2026, 11, 31, 23, 30);

test("parseDue: dates, today and tomorrow, in local time", () => {
  assert.equal(parseDue("2026-12-24"), "2026-12-24");
  assert.equal(parseDue("today", newYearsEve), "2026-12-31");
  assert.equal(parseDue("Tomorrow", newYearsEve), "2027-01-01");
});

test("parseDue: anything else is refused with a clear message", () => {
  for (const bad of ["soon", "24-12-2026", "2026-1-5", ""]) assert.throws(() => parseDue(bad), /isn't a date\\. Use YYYY-MM-DD, today or tomorrow/);
});

test("isOverdue: only open todos whose day has passed", () => {
  const today = "2026-12-24";
  assert.equal(isOverdue({ due: "2026-12-23", done: false }, today), true);
  assert.equal(isOverdue({ due: "2026-12-24", done: false }, today), false);
  assert.equal(isOverdue({ due: "2026-12-23", done: true }, today), false);
  assert.equal(isOverdue({ done: false }, today), false, "a todo saved before due dates existed");
});
`;

const SPEC = `# Due dates for todos

## Summary
Todos can have a due date. \`todo list\` shows it and marks what's late, and \`todo overdue\` lists only what's late.

## User stories
1. As someone with deadlines, I want to give a todo a due date, so that I know when it has to be done.
2. As someone with deadlines, I want to see what's overdue, so that I deal with it first.

## Acceptance criteria
1. Given \`todo add <text> --due <date>\`, when the date is \`YYYY-MM-DD\`, \`today\` or \`tomorrow\`, then the todo is saved with that date.
2. Given \`todo due <id> <date>\`, then the date is set or changed; \`todo due <id> none\` clears it.
3. Given a due date, when \`todo list\` runs, then the date follows the title, and \`(overdue)\` follows the date if it has passed.
4. Given \`todo overdue\`, then only open todos whose date has passed are listed, oldest first.
5. Given an invalid date, then a clear message is shown and nothing is saved.
6. Given todos saved without a due date, then every command still works.

## Non-goals
Times of day, reminders and recurring todos.

## Assumptions
None: both questions were answered. "Today" is the local date, and \`todo list\` keeps the order todos were added in.

## Open risks
None that would change the design.
`;

const MAP = `## src
- \`src/dates.js\` (add): parse and compare due dates. Nothing in \`src/\` handles dates yet.
- \`src/todos.js\` (modify): \`addItem\` takes a due date, plus \`setDue\` and \`overdueItems\`. \`completeItem\` already finds and changes one item; share that.
- \`src/format.js\` (modify): \`formatItem\` shows the date (\`format.js:2\`).
- \`src/cli.js\` (modify): \`--due\`, \`due\` and \`overdue\` (\`cli.js:12\`, the \`commands\` table).

## test
- \`test/dates.test.js\` (add), \`test/todos.test.js\` (modify).

No contracts or migrations: \`due\` is an optional field in the saved file.

${json({
  summary: "Optional due dates on todos: set, show, and list what's overdue",
  services: [
    {
      name: "src",
      changes: [
        { file: "src/dates.js", kind: "add", symbol: "parseDue", reason: "parse and compare due dates", evidence: "no date code in src/" },
        { file: "src/todos.js", kind: "modify", symbol: "addItem", reason: "store, change and filter by due date", evidence: "todos.js:3" },
        { file: "src/format.js", kind: "modify", symbol: "formatItem", reason: "show the date and (overdue)", evidence: "format.js:2" },
        { file: "src/cli.js", kind: "modify", symbol: "commands", reason: "--due, due and overdue", evidence: "cli.js:12" },
      ],
    },
    {
      name: "test",
      changes: [
        { file: "test/dates.test.js", kind: "add", reason: "date parsing and the overdue rule" },
        { file: "test/todos.test.js", kind: "modify", reason: "setting, clearing, sorting and old saves" },
      ],
    },
  ],
  contracts: [],
  migrations: [],
  risks: ["An impossible date such as 2026-02-30 must be refused, not rolled over to March"],
})}`;

const SIZE = `**Overall size: S.** One new module, three small changes, and no contracts or migrations.

- **src: S.** Four files. \`formatList\` has two callers, both in \`cli.js\`; \`addItem\` has one.
- **Risk flags:** none irreversible. The saved file gains an optional field, so older versions still read it.
- **Order of work:** \`dates.js\`, then \`todos.js\` and \`format.js\`, then \`cli.js\`.`;

const DESIGN = `# Design: due dates for todos
## Approach
Store a due date as a local \`YYYY-MM-DD\` string. Such strings sort and compare correctly as they are, so no date library and no time zones in the saved file.
## Contracts
A todo gains an optional \`due: "YYYY-MM-DD"\`. A todo without one behaves as before.
## Data changes
None. Old saves have no \`due\`, which means "no due date".
## Changes by file
1. \`src/dates.js\`: \`dayOf(date)\`, \`parseDue(text, now)\` and \`isOverdue(item, today)\`.
2. \`src/todos.js\`: pull the find-and-change part of \`completeItem\` into \`updateItem\` and use it for \`setDue\` too. \`addItem\` takes a due date. \`overdueItems\` filters and sorts.
3. \`src/format.js\`: \`formatItem\` adds the date and \`(overdue)\`.
4. \`src/cli.js\`: \`--due\` on \`add\`, and the \`due\` and \`overdue\` commands.
5. \`README.md\`: the new commands.
## Tests
\`test/dates.test.js\` covers criteria 1 and 5; \`test/todos.test.js\` covers 2, 3, 4 and 6.
## Rollout and rollback
Nothing to migrate. Reverting the commit leaves an unused field in the saved file.

${json({
  files: [
    { file: "src/dates.js", kind: "add", reason: "parse and compare due dates" },
    { file: "src/todos.js", kind: "modify", reason: "updateItem, setDue, overdueItems" },
    { file: "src/format.js", kind: "modify", reason: "show the date and (overdue)" },
    { file: "src/cli.js", kind: "modify", reason: "--due, due and overdue" },
    { file: "test/dates.test.js", kind: "add", reason: "date parsing and the overdue rule" },
    { file: "test/todos.test.js", kind: "modify", reason: "setting, clearing, sorting and old saves" },
    { file: "README.md", kind: "modify", reason: "document the new commands" },
  ],
})}`;

/** Each stage's turns: an array is a set of tool calls, a string is the answer. */
const STAGES = {
  questions: [
    [{ name: "Glob", input: { pattern: "**/*.js" } }, read("src/todos.js"), read("src/cli.js")],
    `Two things in the PRD could be built two ways.\n\n${json({
      questions: [
        { question: "Is `today` the person's local date, or UTC?", why: "Late in the evening they're different days, so a todo could be overdue a day early" },
        { question: "Should `todo list` sort by due date, or keep its order?", why: "The PRD only gives an order for `todo overdue`" },
      ],
    })}`,
  ],
  spec: [SPEC],
  map: [[{ name: "Grep", input: { pattern: "formatItem|formatList|addItem", output_mode: "content" } }, read("src/format.js"), read("test/todos.test.js")], MAP],
  size: [SIZE],
  design: [[read("src/store.js"), read("README.md")], DESIGN],
  build: [
    [read("src/todos.js"), read("src/format.js"), read("src/cli.js"), read("test/todos.test.js"), read("README.md")],
    [write("test/dates.test.js", DATES_TEST), write("src/dates.js", DATES_V1)],
    [
      edit(
        "src/todos.js",
        `/** Pure list operations: each takes a list and returns a new one, so they're easy to test. */

export function addItem(list, text) {`,
        `import { isOverdue } from "./dates.js";

/** Pure list operations: each takes a list and returns a new one, so they're easy to test. */

export function addItem(list, text, due) {`,
      ),
      edit("src/todos.js", "done: false, createdAt: new Date().toISOString() };", "done: false, createdAt: new Date().toISOString(), ...(due && { due }) };"),
      edit(
        "src/todos.js",
        `export function completeItem(list, id) {
  const found = list.items.some((i) => i.id === id);
  if (!found) throw new Error(\`No todo with id \${id}.\`);
  return { ...list, items: list.items.map((i) => (i.id === id ? { ...i, done: true } : i)) };
}`,
        `function updateItem(list, id, changes) {
  const found = list.items.some((i) => i.id === id);
  if (!found) throw new Error(\`No todo with id \${id}.\`);
  return { ...list, items: list.items.map((i) => (i.id === id ? { ...i, ...changes } : i)) };
}

export const completeItem = (list, id) => updateItem(list, id, { done: true });

/** Set, change or (with no date) clear a due date. */
export const setDue = (list, id, due) => updateItem(list, id, { due });`,
      ),
      edit(
        "src/todos.js",
        `export function openItems(list) {
  return list.items.filter((i) => !i.done);
}`,
        `export function openItems(list) {
  return list.items.filter((i) => !i.done);
}

/** Open todos whose day has passed, oldest first. */
export function overdueItems(list, today) {
  return list.items.filter((i) => isOverdue(i, today)).sort((a, b) => a.due.localeCompare(b.due));
}`,
      ),
      write(
        "src/format.js",
        `import { dayOf, isOverdue } from "./dates.js";

/** How todos look in the terminal. */
export function formatItem(item, today = dayOf(new Date())) {
  const due = item.due ? \`  due \${item.due}\${isOverdue(item, today) ? " (overdue)" : ""}\` : "";
  return \`\${String(item.id).padStart(3)}  [\${item.done ? "x" : " "}] \${item.title}\${due}\`;
}

export function formatList(items, today) {
  return items.length ? items.map((item) => formatItem(item, today)).join("\\n") : "Nothing to do.";
}
`,
      ),
    ],
    [
      edit(
        "src/cli.js",
        `import { addItem, completeItem, openItems, removeItem } from "./todos.js";
import { formatList } from "./format.js";`,
        `import { addItem, completeItem, openItems, overdueItems, removeItem, setDue } from "./todos.js";
import { formatList } from "./format.js";
import { dayOf, parseDue } from "./dates.js";`,
      ),
      edit(
        "src/cli.js",
        `const commands = {
  add: () => {
    const list = addItem(load(), args.join(" "));`,
        `/** The words of a new todo, with \`--due <date>\` taken out of them. */
const textAndDue = () => {
  const at = args.indexOf("--due");
  if (at < 0) return [args.join(" ")];
  if (!args[at + 1]) throw new Error("--due needs a date, e.g. \`--due tomorrow\`.");
  return [[...args.slice(0, at), ...args.slice(at + 2)].join(" "), parseDue(args[at + 1])];
};

const commands = {
  add: () => {
    const list = addItem(load(), ...textAndDue());`,
      ),
      edit(
        "src/cli.js",
        `  all: () => console.log(formatList(load().items)),`,
        `  all: () => console.log(formatList(load().items)),
  overdue: () => console.log(formatList(overdueItems(load(), dayOf(new Date())))),
  due: () => {
    if (!args[1]) throw new Error("Give a date or \`none\`, e.g. \`todo due 3 tomorrow\`.");
    save(setDue(load(), id(), args[1] === "none" ? undefined : parseDue(args[1])));
    console.log(args[1] === "none" ? "Due date cleared." : "Due date set.");
  },`,
      ),
      edit("src/cli.js", `"todo add <text> | list | all | done <id> | rm <id>"`, `"todo add <text> [--due <date>] | list | all | overdue | due <id> <date|none> | done <id> | rm <id>"`),
      edit(
        "test/todos.test.js",
        `import { addItem, completeItem, openItems, removeItem } from "../src/todos.js";`,
        `import { addItem, completeItem, openItems, overdueItems, removeItem, setDue } from "../src/todos.js";`,
      ),
      edit(
        "test/todos.test.js",
        `test("format", () => {`,
        `test("due dates: set, change, clear, and list what's overdue oldest first", () => {
  const today = "2026-12-24";
  let list = addItem(addItem(addItem(empty, "tax", "2026-12-20"), "gift", "2026-12-01"), "someday");
  assert.deepEqual(overdueItems(list, today).map((i) => i.title), ["gift", "tax"]);
  assert.equal(formatList(list.items, today).split("\\n")[0], "  1  [ ] tax  due 2026-12-20 (overdue)");
  list = setDue(setDue(list, 1, "2026-12-24"), 2, undefined);
  assert.deepEqual(overdueItems(list, today), []);
  assert.equal(formatList(list.items, today), "  1  [ ] tax  due 2026-12-24\\n  2  [ ] gift\\n  3  [ ] someday");
  assert.throws(() => setDue(list, 9, today), /No todo with id 9/);
});

test("format", () => {`,
      ),
      edit(
        "README.md",
        `    todo add buy milk
    todo list`,
        `    todo add buy milk --due tomorrow
    todo due 1 2026-12-24
    todo list
    todo overdue`,
      ),
    ],
    [bash("npm test"), bash("TODO_FILE=/tmp/keel-demo-todo.json node src/cli.js overdue")],
    [bash('git commit -am "due dates"')],
    "Due dates work end to end: `src/dates.js` parses and compares them, `completeItem` and `setDue` share `updateItem`, and the CLI has `--due`, `due` and `overdue`. All tests pass. I left committing to Keel.",
  ],
  "build-2": [
    [
      edit(
        "src/dates.js",
        "  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(word)) throw",
        "  // A day that doesn't exist (2026-02-30) rolls over to another one, so it doesn't come back the same.\n  const [year, month, day] = word.split(\"-\").map(Number);\n  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(word) || dayOf(new Date(year, month - 1, day)) !== word) throw",
      ),
      edit("test/dates.test.js", `"2026-1-5", ""]`, `"2026-1-5", "2026-02-30", "2026-13-01", ""]`),
    ],
    [bash("npm test")],
    "`parseDue` now refuses days that don't exist, with tests for 30 February and month 13. All tests pass.",
  ],
  "review-1": [
    [read("src/dates.js"), { name: "Grep", input: { pattern: "parseDue", output_mode: "content" } }],
    `The structure matches the design, and \`updateItem\` avoids a second copy of the find-and-change code. One criterion isn't met.\n\n${json({
      verdict: "changes",
      summary: "Impossible dates are accepted, which breaks acceptance criterion 5.",
      issues: [{ file: "src/dates.js", line: 11, severity: "major", comment: "`parseDue` only checks the shape, so `2026-02-30` and `2026-13-01` are saved. Criterion 5 says an invalid date is refused. Check that the day exists, and add a test." }],
    })}`,
  ],
  "review-2": [
    [read("src/dates.js"), read("test/dates.test.js")],
    `Every acceptance criterion is implemented and tested, and the checks pass.\n\n${json({
      verdict: "pass",
      summary: "All six acceptance criteria are implemented and tested.",
      issues: [{ file: "src/cli.js", line: 14, severity: "minor", comment: "`--due` given twice uses the first and leaves the second in the text." }],
    })}`,
  ],
};

/** Which of STAGES a prompt belongs to. Prompts name their stage in a heading after the shared material. */
export function stageOf(prompt) {
  if (prompt.includes("## Stage: Understand (questions)")) return "questions";
  if (prompt.includes("## Stage: Understand (spec)")) return "spec";
  if (prompt.includes("## Stage: Map.")) return "map";
  if (prompt.includes("## Stage: Size.")) return "size";
  if (prompt.includes("## Stage: Design.")) return "design";
  if (prompt.includes("## Stage: Review.")) return prompt.includes("new Date(year, month - 1, day)") ? "review-2" : "review-1";
  if (prompt.includes("## Stage: Build, round 1.")) return "build";
  if (prompt.includes("## Stage: Build, round ")) return "build-2";
  throw new Error(`No script for this prompt: ${prompt.slice(0, 200)}`);
}

export function dueDates({ prompt, step }) {
  const stage = stageOf(prompt);
  const answer = STAGES[stage][step];
  if (answer === undefined) throw new Error(`The script for ${stage} ends before turn ${step + 1}`);
  return answer;
}
