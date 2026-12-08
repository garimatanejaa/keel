import { z } from "zod";

/**
 * impact-map.json — the machine-readable half of the impact map.
 * Replay scores against it, so its shape is Keel's, not the agent's.
 */
export const ImpactMap = z.object({
  summary: z.string(),
  services: z.array(
    z.object({
      name: z.string(),
      changes: z.array(
        z.object({
          file: z.string(),
          kind: z.enum(["add", "modify", "delete"]),
          symbol: z.string().optional(),
          reason: z.string(),
          evidence: z.string().optional(),
        }),
      ),
    }),
  ),
  contracts: z
    .array(z.object({ name: z.string(), kind: z.string(), change: z.string() }))
    .default([]),
  migrations: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
});

export type ImpactMap = z.infer<typeof ImpactMap>;

export function predictedFiles(map: ImpactMap): string[] {
  return [...new Set(map.services.flatMap((s) => s.changes.map((c) => normalize(c.file))))];
}

export function normalize(file: string) {
  return file.replace(/^\.\//, "").replace(/\\/g, "/");
}

/** The file list the Design stage ends with. */
export const DesignFiles = z.object({
  files: z.array(
    z.object({
      file: z.string(),
      kind: z.enum(["add", "modify", "delete"]),
      reason: z.string().default(""),
    }),
  ),
});
export type DesignFiles = z.infer<typeof DesignFiles>;

export const ADDED_BY_DESIGN = "added by design";

/**
 * Design can plan changes the Map stage didn't (e.g. generalising a helper in another file).
 * Fold those into the impact map, so the plan and its replay score agree with what gets built.
 * Files the map lists but the design doesn't mention are reported, never removed.
 */
export function mergeDesignFiles(map: ImpactMap, design: DesignFiles["files"]) {
  const known = new Set(predictedFiles(map));
  const added = design.filter((d) => !known.has(normalize(d.file)));
  const mentioned = new Set(design.map((d) => normalize(d.file)));
  const notInDesign = [...known].filter((f) => !mentioned.has(f));
  if (added.length === 0) return { map, added: [] as string[], notInDesign };

  const seen = new Set<string>();
  const changes = added
    .filter((d) => !seen.has(normalize(d.file)) && seen.add(normalize(d.file)))
    .map((d) => ({ file: normalize(d.file), kind: d.kind, reason: d.reason || "planned in design.md", evidence: "design.md" }));
  const others = map.services.filter((s) => s.name !== ADDED_BY_DESIGN);
  const existing = map.services.find((s) => s.name === ADDED_BY_DESIGN)?.changes ?? [];
  return {
    map: { ...map, services: [...others, { name: ADDED_BY_DESIGN, changes: [...existing, ...changes] }] },
    added: changes.map((c) => c.file),
    notInDesign,
  };
}
