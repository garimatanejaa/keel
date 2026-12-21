/** How todos look in the terminal. */
export function formatItem(item) {
  return `${String(item.id).padStart(3)}  [${item.done ? "x" : " "}] ${item.title}`;
}

export function formatList(items) {
  return items.length ? items.map(formatItem).join("\n") : "Nothing to do.";
}
