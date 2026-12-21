import { test } from "node:test";
import assert from "node:assert/strict";
import { addItem, completeItem, openItems, removeItem } from "../src/todos.js";
import { formatList } from "../src/format.js";

const empty = { nextId: 1, items: [] };

test("add, complete and remove", () => {
  let list = addItem(addItem(empty, "milk"), "  bread ");
  assert.deepEqual(list.items.map((i) => i.title), ["milk", "bread"]);
  list = completeItem(list, 1);
  assert.deepEqual(openItems(list).map((i) => i.id), [2]);
  list = removeItem(list, 2);
  assert.equal(list.items.length, 1);
});

test("errors are clear", () => {
  assert.throws(() => addItem(empty, "  "), /needs some text/);
  assert.throws(() => completeItem(empty, 9), /No todo with id 9/);
});

test("format", () => {
  assert.equal(formatList([]), "Nothing to do.");
  assert.equal(formatList([{ id: 1, title: "milk", done: true }]), "  1  [x] milk");
});
