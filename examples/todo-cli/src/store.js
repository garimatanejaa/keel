import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/** Where the list lives. TODO_FILE overrides it (the tests use a temp file). */
export const storePath = () => process.env.TODO_FILE ?? join(homedir(), ".todo.json");

export function load() {
  const file = storePath();
  if (!existsSync(file)) return { nextId: 1, items: [] };
  return JSON.parse(readFileSync(file, "utf8"));
}

export function save(list) {
  writeFileSync(storePath(), JSON.stringify(list, null, 2) + "\n");
}
