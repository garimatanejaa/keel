import { setTimeout as sleep } from "node:timers/promises";
import { log } from "./log.js";

/**
 * Reading a design from Figma's REST API with the person's own token: which screens a link points at,
 * a picture of each, and an outline of their layers (text, sizes, colours, components). Two read-only
 * requests per link (three if the pictures are too big as PNG), because a View seat gets only 20 a month.
 */

export interface FigmaLink {
  file: string;
  node: string;
}

export interface Picture {
  name: string;
  ext: string;
  data: Buffer;
}

export interface Design {
  /** What the link points at: the screen's, section's or page's name. */
  title: string;
  screens: Picture[];
  /** The screens' layers as text. Empty when they came as pictures only. */
  outline: string;
}

/** The parts of Figma's node format that Keel reads. */
interface Node {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  children?: Node[];
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number } | null;
  layoutMode?: "NONE" | "HORIZONTAL" | "VERTICAL" | "GRID";
  itemSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  cornerRadius?: number;
  opacity?: number;
  fills?: Paint[];
  strokes?: Paint[];
  strokeWeight?: number;
  characters?: string;
  style?: { fontFamily?: string; fontSize?: number; fontWeight?: number; lineHeightPx?: number };
  /** Named styles by kind ("fill", "text"…), as ids into the response's `styles`. */
  styles?: Record<string, string>;
  componentId?: string;
  componentProperties?: Record<string, { type: string; value: string | boolean }>;
}

interface Paint {
  type: string;
  visible?: boolean;
  opacity?: number;
  color?: { r: number; g: number; b: number; a?: number };
}

/** What ids inside a node stand for. */
interface Names {
  components: Record<string, { name: string; componentSetId?: string }>;
  componentSets: Record<string, { name: string }>;
  styles: Record<string, { name: string }>;
}

const MAX_SCREENS = 8;
const MAX_OUTLINE = 40_000;
/** Longest side of a rendered screen, in pixels. Models scale down anything much bigger. */
const MAX_PIXELS = 2000;
/** Per picture, and for all of them: under what every provider takes in one request. */
export const MAX_IMAGE_BYTES = 5_000_000;
const MAX_TOTAL_BYTES = 12_000_000;
/** Wait out a rate limit up to this long. Beyond it (a monthly limit), say so instead. */
const MAX_WAIT_S = 60;

const TOKEN_HELP =
  "In Figma, open Settings > Security > Personal access tokens and make one that can only read file content. " +
  "Then run `export FIGMA_TOKEN=…` in this terminal, or put that line in your shell profile.";

/** The file and node a Figma link points at, or null if this isn't a Figma link. */
export function parseFigmaLink(text: string): FigmaLink | null {
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (!/(^|\.)figma\.com$/.test(url.hostname)) return null;
  const path = url.pathname.match(/^\/(?:design|file|proto)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/);
  const node = url.searchParams.get("node-id");
  if (!path) throw new Error(`Keel reads Figma design files, and this link isn't to one: ${text}`);
  if (!node) throw new Error("That link is to a whole Figma file. Right-click the screen or section you want in Figma, choose Copy link to selection, and use that link (in quotes).");
  return { file: path[2] ?? path[1], node: node.replaceAll("-", ":") };
}

export async function readFigma(link: FigmaLink): Promise<Design> {
  const token = process.env.FIGMA_TOKEN?.trim();
  if (!token) throw new Error(`Keel needs a Figma token to read that link. ${TOKEN_HELP}`);

  const file = await get<{ name: string; nodes: Record<string, (Names & { document: Node }) | null> }>(`/v1/files/${link.file}/nodes?ids=${encodeURIComponent(link.node)}`, token);
  const found = file.nodes[link.node];
  if (!found) throw new Error("Figma has nothing at that link any more. Copy the link to the screen again.");

  const all = screensIn(found.document);
  if (all.length === 0) throw new Error(`"${found.document.name}" has no screens in it. Link to a frame, or to a section or page with frames.`);
  const screens = all.slice(0, MAX_SCREENS);
  if (all.length > MAX_SCREENS) {
    log.warn(`"${found.document.name}" has ${all.length} screens. Keel uses the first ${MAX_SCREENS} and leaves out ${all.slice(MAX_SCREENS).map((s) => `"${s.name}"`).join(", ")}. Link to a smaller section to choose others.`);
  }

  const longest = Math.max(1, ...screens.map((s) => Math.max(s.absoluteBoundingBox?.width ?? 0, s.absoluteBoundingBox?.height ?? 0)));
  const scale = Math.max(0.1, Math.min(2, MAX_PIXELS / longest)).toFixed(2);
  let missing: Node[] = [];
  const draw = async (format: "png" | "jpg") => {
    const { images } = await get<{ images: Record<string, string | null> }>(`/v1/images/${link.file}?ids=${screens.map((s) => encodeURIComponent(s.id)).join(",")}&format=${format}&scale=${scale}`, token);
    const pictures: Picture[] = [];
    missing = screens.filter((s) => !images[s.id]);
    for (const { id, name } of screens) {
      const url = images[id];
      if (url) pictures.push({ name, ext: `.${format}`, data: await download(url) });
    }
    return pictures;
  };
  let drawn = await draw("png");
  // PNG keeps text sharp, but a screen full of photos can be too big for a model as one.
  if (drawn.some((p) => p.data.length > MAX_IMAGE_BYTES) || drawn.reduce((sum, p) => sum + p.data.length, 0) > MAX_TOTAL_BYTES) drawn = await draw("jpg");
  if (missing.length && drawn.length) log.warn(`Figma couldn't draw ${missing.map((s) => `"${s.name}"`).join(", ")}. Keel goes on with the layers only.`);
  if (drawn.length === 0) throw new Error("Figma couldn't draw any of those screens. Check that they aren't empty or hidden.");

  const unnamed = /^(frame|group|section|page)\s*\d*$/i.test(found.document.name);
  return { title: unnamed ? file.name : found.document.name, screens: drawn, outline: outlineOf(found.document, screens, found) };
}

// ─── Requests ────────────────────────────────────────────────────────────────

async function get<T>(path: string, token: string): Promise<T> {
  const api = process.env.FIGMA_API_URL ?? "https://api.figma.com";
  for (let attempt = 1; ; attempt++) {
    // No redirects: the token goes to Figma and nowhere else.
    const res = await reach(api + path, { headers: { "X-Figma-Token": token }, redirect: "error" });
    if (res.ok) return (await res.json()) as T;
    const wait = Number(res.headers.get("retry-after")) || 0;
    if (res.status === 429 && wait > 0 && wait <= MAX_WAIT_S && attempt < 4) {
      log.warn(`Figma asks Keel to slow down; trying again in ${wait}s.`);
      await sleep(wait * 1000);
      continue;
    }
    throw new Error(problem(res, await res.text()));
  }
}

async function download(url: string): Promise<Buffer> {
  const res = await reach(url);
  if (!res.ok) throw new Error(`Couldn't download a screen's picture from Figma (${res.status}). Try again.`);
  return Buffer.from(await res.arrayBuffer());
}

async function reach(url: string, init: RequestInit = {}) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    const { message, cause } = e as Error;
    throw new Error(`Couldn't reach Figma (${cause instanceof Error ? cause.message : message}).`);
  }
}

/** What to do about a refusal, in the person's terms. */
function problem(res: Response, body: string): string {
  let said = "";
  try {
    const { err, message } = JSON.parse(body) as { err?: string; message?: string };
    said = err ?? message ?? "";
  } catch {
    // Not JSON: the status has to do.
  }
  const detail = said ? ` Figma says: "${said.slice(0, 200)}".` : "";
  if (res.status === 429) {
    const viewer = res.headers.get("x-figma-rate-limit-type") === "low";
    const hours = Math.ceil((Number(res.headers.get("retry-after")) || 0) / 3600);
    return `Figma's limit for your account is used up${hours ? `; it opens again in about ${hours > 48 ? `${Math.ceil(hours / 24)} days` : `${hours} hour(s)`}` : ""}.${viewer ? " View and Collab seats get only a few reads a month." : ""} You can export the screen as a PNG and give Keel that file instead.`;
  }
  if (res.status === 403) return `Figma refused. The token is wrong, expired or can't read file content, or the file's owner doesn't let you copy from it.${detail} ${TOKEN_HELP}`;
  if (res.status === 404) return `Figma can't find that file, or your account can't open it.${detail}`;
  return `Figma answered ${res.status}.${detail} Try again, or export the screen as a PNG and give Keel that file.`;
}

// ─── From layers to text ─────────────────────────────────────────────────────

const shown = (nodes: Node[] = []) => nodes.filter((n) => n.visible !== false);
const isGroupOfScreens = (n: Node) => n.type === "CANVAS" || n.type === "SECTION";
const SCREEN_TYPES = new Set(["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE"]);

/** The screens a node stands for: itself, or the frames in a section or page, in reading order. */
function screensIn(node: Node): Node[] {
  if (!isGroupOfScreens(node)) return [node];
  const row = (n: Node) => Math.round((n.absoluteBoundingBox?.y ?? 0) / 100);
  const column = (n: Node) => n.absoluteBoundingBox?.x ?? 0;
  return shown(node.children)
    .sort((a, b) => row(a) - row(b) || column(a) - column(b))
    .flatMap((n) => (isGroupOfScreens(n) ? screensIn(n) : SCREEN_TYPES.has(n.type) ? [n] : []));
}

/** Every screen's layers as an indented list, and any notes the designer left beside them. */
function outlineOf(root: Node, screens: Node[], names: Names): string {
  const notes = notesBeside(root).map((text) => `- ${JSON.stringify(text)}`);
  const lines = screens.flatMap((s) => [`### ${s.name}`, "", ...layers(s, names), ""]);
  if (notes.length) lines.push("### Notes beside the screens", "", ...notes);
  let fits = 0;
  for (let size = 0; fits < lines.length; fits++) {
    size += lines[fits].length + 1;
    if (size > MAX_OUTLINE) break;
  }
  if (fits === lines.length) return lines.join("\n").trim();
  log.warn(`The design has more layers than Keel sends: ${lines.length - fits} of ${lines.length} are left out. The pictures still show everything; link to fewer screens for the full detail.`);
  return `${lines.slice(0, fits).join("\n")}\n(${lines.length - fits} more layers left out. The pictures show them.)`;
}

const notesBeside = (node: Node): string[] =>
  isGroupOfScreens(node) ? shown(node.children).flatMap((n) => (n.type === "TEXT" && n.characters ? [n.characters] : notesBeside(n))) : [];

function layers(node: Node, names: Names, depth = 0): string[] {
  const line = `${"  ".repeat(depth)}- ${describe(node, names)}`;
  if (isDrawing(node)) return [line];
  return [line, ...shown(node.children).flatMap((n) => layers(n, names, depth + 1))];
}

const SHAPES = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "REGULAR_POLYGON"]);
/** An icon or illustration: its name says enough, its paths say nothing. */
const isDrawing = (node: Node): boolean => SHAPES.has(node.type) || (node.type !== "TEXT" && shown(node.children).length > 0 && shown(node.children).every(isDrawing));

function describe(node: Node, names: Names): string {
  const about: string[] = [];
  const box = node.absoluteBoundingBox;
  if (box) about.push(`${px(box.width)}×${px(box.height)}`);
  if (node.layoutMode && node.layoutMode !== "NONE") about.push({ HORIZONTAL: "row", VERTICAL: "column", GRID: "grid" }[node.layoutMode]);
  if (node.itemSpacing) about.push(`gap ${px(node.itemSpacing)}`);
  const padding = [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft].map((p) => px(p ?? 0));
  if (padding.some((p) => p !== 0)) about.push(`padding ${new Set(padding).size === 1 ? padding[0] : padding.join(" ")}`);
  const { fontFamily, fontSize, lineHeightPx, fontWeight } = node.style ?? {};
  if (node.type === "TEXT" && fontSize) about.push(`${[fontFamily, fontWeight].filter(Boolean).join(" ")} ${px(fontSize)}${lineHeightPx ? `/${px(lineHeightPx)}` : ""}`.trim());
  const named = (...kinds: string[]) => kinds.map((k) => names.styles[node.styles?.[k] ?? ""]?.name).find(Boolean);
  const paint = (label: string, paints: Paint[] | undefined, style?: string) => {
    const colours = (paints ?? []).filter((p) => p.visible !== false).map(colour);
    if (colours.length) about.push(`${label} ${colours.join(" + ")}${style ? ` ("${style}")` : ""}`);
  };
  if (named("text")) about.push(`text style "${named("text")}"`);
  if (!SHAPES.has(node.type)) {
    paint(node.type === "TEXT" ? "colour" : "fill", node.fills, named("fill", "fills"));
    paint(`border ${px(node.strokeWeight ?? 1)}`, node.strokes, named("stroke", "strokes"));
  }
  if (node.cornerRadius) about.push(`radius ${px(node.cornerRadius)}`);
  if (node.opacity !== undefined && node.opacity < 1) about.push(`opacity ${Number(node.opacity.toFixed(2))}`);
  const what = node.type === "TEXT" ? JSON.stringify(node.characters ?? "") : `${component(node, names) ?? (isDrawing(node) ? "drawing" : node.type.toLowerCase())} "${node.name}"`;
  return about.length ? `${what}: ${about.join(", ")}` : what;
}

/** `component Button (State=Default, Label=Sign in)`, for a layer that's an instance of one. */
function component(node: Node, names: Names): string | null {
  const source = names.components[node.componentId ?? ""];
  if (!source) return null;
  const name = names.componentSets[source.componentSetId ?? ""]?.name ?? source.name;
  const props = Object.entries(node.componentProperties ?? {})
    .filter(([, p]) => p.type !== "INSTANCE_SWAP")
    .map(([key, p]) => `${key.replace(/#.*$/, "")}=${p.value}`);
  return `component ${name}${props.length ? ` (${props.join(", ")})` : ""}`;
}

const px = (n: number) => Math.round(n * 10) / 10;

function colour({ type, color, opacity }: Paint): string {
  if (type !== "SOLID" || !color) return type.toLowerCase().replaceAll("_", " ");
  const hex = [color.r, color.g, color.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
  const alpha = (color.a ?? 1) * (opacity ?? 1);
  return `#${hex.toUpperCase()}${alpha < 1 ? ` at ${Math.round(alpha * 100)}%` : ""}`;
}
