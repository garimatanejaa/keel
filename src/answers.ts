import { z } from "zod";

/** Reading what a stage answers: markdown for people, usually ending in one JSON block for Keel. */

export const Questions = z.object({
  questions: z.array(z.object({ question: z.string(), why: z.string().default("") })).default([]),
});
export type Question = z.infer<typeof Questions>["questions"][number];

export const Review = z.object({
  verdict: z.enum(["pass", "changes"]),
  summary: z.string().default(""),
  issues: z
    .array(
      z.object({
        file: z.string().default(""),
        line: z.number().nullish(),
        severity: z.enum(["blocker", "major", "minor"]),
        comment: z.string(),
      }),
    )
    .default([]),
});
export type Review = z.infer<typeof Review>;

const FENCE = "```json";

/** The JSON in the last ```json block of an answer (or the whole answer, when it's only JSON). */
export function extractJson(text: string): unknown {
  const start = text.lastIndexOf(FENCE);
  const body = start >= 0 ? text.slice(start + FENCE.length) : text;
  // A string inside the JSON may contain a fence of its own, so try each closing one in turn.
  for (let end = body.indexOf("```"); end >= 0; end = body.indexOf("```", end + 3)) {
    const parsed = tryParse(body.slice(0, end));
    if (parsed) return parsed.value;
  }
  const whole = tryParse(body);
  if (whole) return whole.value;
  throw new Error(start >= 0 ? "the last ```json block isn't valid JSON" : "there is no ```json block in it");
}

function tryParse(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

/** Everything before the last ```json block: the human-readable part. */
export function stripJson(text: string): string {
  const start = text.lastIndexOf(FENCE);
  return (start >= 0 ? text.slice(0, start) : text).trim();
}

/** The answer's JSON checked against the shape Keel needs, or what's wrong with it in words the agent can act on. */
export function readAnswer<T>(text: string, schema: z.ZodType<T>): { value: T } | { problem: string } {
  let json: unknown;
  try {
    json = extractJson(text);
  } catch (e) {
    return { problem: (e as Error).message };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { value: parsed.data };
  return { problem: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "the top level"}: ${i.message}`).join("; ") };
}

/** One `## Heading` section of a markdown file, without its heading. */
export function section(markdown: string, heading: string): string {
  const lines = markdown.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (start < 0) return "";
  const length = lines.slice(start + 1).findIndex((l) => /^##? /.test(l));
  return lines.slice(start + 1, length < 0 ? undefined : start + 1 + length).join("\n").trim();
}
