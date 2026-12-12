import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { BUILD_ID } from "./host-builds.js";
import type { HostPaths } from "./host.js";
import { readPrivateFileSync } from "./storage/private.js";

export const LANE_ID = /^(base|[a-f0-9]{16})$/;
export const generationManifest = z.strictObject({
  version: z.literal(1),
  active: z.string().regex(LANE_ID),
  previous: z.string().regex(BUILD_ID).optional(),
  lanes: z.array(z.strictObject({
    id: z.string().regex(LANE_ID),
    build: z.string().regex(BUILD_ID),
    archived: z.boolean(),
  })).min(1),
}).superRefine((manifest, context) => {
  if (new Set(manifest.lanes.map(lane => lane.id)).size !== manifest.lanes.length
      || !manifest.lanes.some(lane => lane.id === manifest.active && !lane.archived)) {
    context.addIssue({ code: "custom", message: "Invalid active lane or duplicate lane IDs" });
  }
});
export type GenerationManifest = z.infer<typeof generationManifest>;

export function manifestPath(paths: HostPaths): string { return join(paths.directory, "generations.json"); }
export function databasePath(paths: HostPaths): string { return join(paths.directory, "generations.sqlite"); }

export function readManifest(paths: HostPaths): GenerationManifest | undefined {
  try { return generationManifest.parse(JSON.parse(readPrivateFileSync(manifestPath(paths)))); }
  catch (error) { if (!missing(error)) throw error; return undefined; }
}

export function lanePaths(paths: HostPaths, id: string): HostPaths {
  if (!LANE_ID.test(id)) throw new Error("Invalid host lane");
  if (id === "base") return paths;
  const directory = join(paths.directory, "lanes", id);
  return { ...paths, directory, snapshotPath: join(directory, "sessions.json") };
}

/** Commit ownership before publishing it in memory. A crash sees either complete manifest. */
export function durableJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(file, JSON.stringify(value) + "\n");
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  // Rename is the commit point. After it succeeds, readers see the new value even if the device
  // refuses to sync directory metadata. Callers must publish the same state in memory.
  try {
    const parent = openSync(dirname(path), "r");
    try { fsyncSync(parent); }
    finally { closeSync(parent); }
  } catch (error) {
    process.stderr.write(`subagent-mcp: could not sync directory for ${path}: ${String(error)}\n`);
  }
}

export function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
