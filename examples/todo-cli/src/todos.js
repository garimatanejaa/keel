/** Pure list operations: each takes a list and returns a new one, so they're easy to test. */

export function addItem(list, text) {
  const title = text.trim();
  if (!title) throw new Error("A todo needs some text.");
  const item = { id: list.nextId, title, done: false, createdAt: new Date().toISOString() };
  return { nextId: list.nextId + 1, items: [...list.items, item] };
}

export function completeItem(list, id) {
  const found = list.items.some((i) => i.id === id);
  if (!found) throw new Error(`No todo with id ${id}.`);
  return { ...list, items: list.items.map((i) => (i.id === id ? { ...i, done: true } : i)) };
}

export function removeItem(list, id) {
  const items = list.items.filter((i) => i.id !== id);
  if (items.length === list.items.length) throw new Error(`No todo with id ${id}.`);
  return { ...list, items };
}

export function openItems(list) {
  return list.items.filter((i) => !i.done);
}
