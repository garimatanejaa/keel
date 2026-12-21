#!/usr/bin/env node
import { load, save } from "./store.js";
import { addItem, completeItem, openItems, removeItem } from "./todos.js";
import { formatList } from "./format.js";

const [command, ...args] = process.argv.slice(2);
const id = () => {
  const n = Number(args[0]);
  if (!Number.isInteger(n)) throw new Error("Give the todo's id, e.g. `todo done 3`.");
  return n;
};

const commands = {
  add: () => {
    const list = addItem(load(), args.join(" "));
    save(list);
    console.log(`Added #${list.nextId - 1}.`);
  },
  list: () => console.log(formatList(openItems(load()))),
  all: () => console.log(formatList(load().items)),
  done: () => {
    save(completeItem(load(), id()));
    console.log("Done.");
  },
  rm: () => {
    save(removeItem(load(), id()));
    console.log("Removed.");
  },
};

try {
  const run = commands[command];
  if (!run) {
    console.log("todo add <text> | list | all | done <id> | rm <id>");
    process.exitCode = command ? 1 : 0;
  } else run();
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
