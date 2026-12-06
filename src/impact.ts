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
