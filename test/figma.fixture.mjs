// A stand-in for Figma's REST API, answering in the format its docs describe.
import { createServer } from "node:http";

export const TOKEN = "figd_test";
/** A real 1×1 PNG. */
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

const box = (width, height, x = 0, y = 0) => ({ absoluteBoundingBox: { x, y, width, height } });
const solid = (r, g, b, extra = {}) => [{ type: "SOLID", color: { r, g, b, a: 1 }, ...extra }];
const text = (id, characters, extra = {}) => ({ id, name: characters, type: "TEXT", characters, ...box(300, 24), style: { fontFamily: "Inter", fontWeight: 400, fontSize: 16, lineHeightPx: 24 }, fills: solid(0.0667, 0.0941, 0.1529), ...extra });

const login = {
  id: "1:2", name: "Login", type: "FRAME", ...box(390, 844, 500, 0),
  layoutMode: "VERTICAL", itemSpacing: 16, paddingTop: 48, paddingRight: 24, paddingBottom: 24, paddingLeft: 24, fills: solid(1, 1, 1),
  children: [
    { id: "1:3", name: "Logo", type: "GROUP", ...box(40, 40), children: [{ id: "1:4", name: "path", type: "VECTOR", ...box(40, 40), fills: solid(1, 0, 0) }] },
    text("1:5", "Welcome back", { style: { fontFamily: "Inter", fontWeight: 700, fontSize: 24, lineHeightPx: 32 }, styles: { text: "S:1", fill: "S:2" } }),
    text("1:6", "Old headline", { visible: false }),
    {
      id: "1:7", name: "Button", type: "INSTANCE", componentId: "9:1", ...box(342, 48), cornerRadius: 8, fills: solid(0.145, 0.388, 0.922, { opacity: 0.5 }),
      strokes: solid(0, 0, 0), strokeWeight: 2, componentProperties: { "Label#9:0": { type: "TEXT", value: "Sign in" }, State: { type: "VARIANT", value: "Disabled" }, "Icon#9:4": { type: "INSTANCE_SWAP", value: "9:9" } },
      children: [text("I1:7;9:2", "Sign in")],
    },
  ],
};
const signup = { id: "1:20", name: "Sign up", type: "FRAME", ...box(390, 844, 1000, 0), children: [text("1:21", "Create your account")] };
const section = { id: "2:1", name: "Accounts", type: "SECTION", ...box(2000, 1000), children: [signup, text("2:2", "Email login only. No Google button."), login] };
const many = { id: "3:1", name: "Page 1", type: "CANVAS", children: Array.from({ length: 10 }, (_, i) => ({ ...signup, id: `3:${i + 2}`, name: `S${i + 1}`, ...box(390, 844, i * 500, 0) })) };
const huge = { id: "4:1", name: "Table", type: "FRAME", ...box(1440, 9000), children: Array.from({ length: 1500 }, (_, i) => text(`4:${i + 2}`, `Row ${i}`)) };
const NODES = Object.fromEntries([login, section, many, huge, { id: "5:1", name: "Empty", type: "SECTION", children: [] }, { id: "6:1", name: "Photos", type: "FRAME", ...box(1440, 1024) }].map((n) => [n.id, n]));
const NAMES = {
  components: { "9:1": { name: "State=Disabled", componentSetId: "9:0" } },
  componentSets: { "9:0": { name: "Button" } },
  styles: { "S:1": { name: "heading/lg" }, "S:2": { name: "text/primary" } },
};

/** `refuse(n, url)` may answer the nth request itself with { status, headers, body }. */
export async function startFigma({ refuse } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://figma.test");
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), token: req.headers["x-figma-token"] });
    const json = (status, body, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    if (url.pathname.startsWith("/render/")) return res.writeHead(200, { "content-type": "image/png" }).end(url.pathname === "/render/6:1.png" ? Buffer.alloc(5_000_001) : PNG);
    const refusal = refuse?.(requests.length, url);
    if (refusal) return json(refusal.status, refusal.body ?? {}, refusal.headers);
    if (req.headers["x-figma-token"] !== TOKEN) return json(403, { status: 403, err: "Invalid token" });
    const [, , kind, key] = url.pathname.split("/");
    if (key !== "KEY1") return json(404, { status: 404, err: "Not found" });
    const ids = url.searchParams.get("ids").split(",");
    if (kind === "files") return json(200, { name: "Shop app", nodes: Object.fromEntries(ids.map((id) => [id, NODES[id] ? { document: NODES[id], ...NAMES } : null])) });
    return json(200, { err: null, images: Object.fromEntries(ids.map((id) => [id, id === "3:3" ? null : `${base}/render/${id}.${url.searchParams.get("format")}`])) });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  server.unref(); // a failing test shouldn't hang on it
  const base = `http://127.0.0.1:${server.address().port}`;
  return { url: base, requests, close: () => new Promise((r) => server.close(r)) };
}
