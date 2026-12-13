import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { privateDirectory, projectState } from "./storage/private.js";

/** The router/worker ABI and durable shard format are versioned independently of the MCP catalog. */
export const GENERATION_PROTOCOL = 1;
export const BUILD_ID = /^[a-f0-9]{64}$/;
export const WORKER_ENTRY = "dist/src/generation-worker.js";

interface BuildSeal {
  protocol: number;
  build: string;
}

export function buildsDirectory(cwd: string): string {
  return join(projectState(cwd), "builds");
}

function runtimeEntries() {
  return ["dist/src", "node_modules", "package.json", "package-lock.json"];
}

/**
 * Hash paths and contents, including installed production dependencies. Ignore npm's executable
 * shims, which are symlinks and aren't used by the worker. Reject all other links (including npm
 * links to external checkouts) rather than allowing later code loads to escape the copy.
 */
async function walkRuntime(root: string, visit: (path: string, kind: "directory" | "file") => Promise<void>): Promise<void> {
  const walk = async (path: string): Promise<void> => {
    const source = join(root, path);
    const info = await lstat(source);
    if (info.isFile()) { await visit(path, "file"); return; }
    if (!info.isDirectory()) throw new Error(`Unsupported runtime entry: ${source}`);
    await visit(path, "directory");
    const names: string[] = [];
    for await (const entry of await opendir(source)) {
      if (entry.name !== ".bin" || basename(path) !== "node_modules") names.push(entry.name);
    }
    for (const name of names.sort()) await walk(join(path, name));
  };
  if (!(await lstat(join(root, "dist"))).isDirectory()) throw new Error("Unsafe compiled runtime directory");
  for (const entry of runtimeEntries()) await walk(entry);
  // These bundled templates are used at runtime. Copy only tracked-format examples, never live
  // project configuration, credentials, state or agent definitions from the trusted checkout.
  const definitions = join(root, ".agents", "agents");
  let templates: string[];
  try {
    for (const directory of [dirname(definitions), definitions]) {
      if (!(await lstat(directory)).isDirectory()) throw new Error(`Unsafe template directory: ${directory}`);
    }
    templates = [];
    for await (const entry of await opendir(definitions)) if (/^[A-Za-z0-9_.-]+\.md\.example$/.test(entry.name)) templates.push(entry.name);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  for (const name of templates.sort()) await walk(join(".agents", "agents", name));
}

async function runtimeHash(root: string): Promise<string> {
  const hash = createHash("sha256");
  await walkRuntime(root, async (path, kind) => {
    hash.update(kind).update("\0").update(path).update("\0");
    if (kind === "directory") return;
    const fileHash = createHash("sha256");
    const file = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fileHash.update(await file.readFile()); }
    finally { await file.close(); }
    hash.update(fileHash.digest());
  });
  return hash.digest("hex");
}

/**
 * Called by the trusted local install/CLI, never by RPC input. Copy first, then verify that all
 * runtime inputs still match the original. Publish only a complete, sealed directory.
 */
export async function prepareHostBuild(cwd: string, install: string): Promise<string> {
  const state = projectState(cwd);
  const builds = buildsDirectory(cwd);
  const source = await realpath(install);
  await privateDirectory(state);
  await privateDirectory(builds);
  const distance = relative(source, await realpath(builds));
  if (!isAbsolute(distance) && (!distance || ["node_modules", join("dist", "src")].some(entry =>
    distance === entry || distance.startsWith(entry + sep)))) {
    throw new Error("Build storage overlaps the runtime inputs");
  }
  const temporary = join(builds, `.prepare-${randomUUID()}`);
  await mkdir(temporary, { mode: 0o700 });
  try {
    const original = await runtimeHash(source);
    await walkRuntime(source, async (path, kind) => {
      const target = join(temporary, path);
      if (kind === "directory") { await mkdir(target, { recursive: true, mode: 0o700 }); return; }
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const input = await open(join(source, path), constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await writeFile(target, await input.readFile(), { mode: 0o400, flag: "wx" }); }
      finally { await input.close(); }
    });
    if (!(await lstat(join(temporary, WORKER_ENTRY))).isFile()) throw new Error("Compile the host before preparing its build");
    const build = await runtimeHash(temporary);
    if (original !== build || build !== await runtimeHash(source)) throw new Error("Runtime files changed while preparing the host build");
    const seal: BuildSeal = { protocol: GENERATION_PROTOCOL, build };
    await writeFile(join(temporary, "seal.json"), JSON.stringify(seal), { mode: 0o400, flag: "wx" });
    try { await rename(temporary, join(builds, build)); }
    catch (error) {
      if (!existsConflict(error)) throw error;
      await verifyHostBuild(cwd, build);
    }
    return build;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export class BuildNotPreparedError extends Error {
  readonly code = "BUILD_NOT_PREPARED";

  constructor(build: string, cwd?: string) {
    super(`Build ${build} was not prepared for this project${cwd ? ` (${cwd})` : ""}. Builds are project-specific. ` +
      "Run subagent-mcp host prepare from the project or pass --cwd DIR, then upgrade with the returned ID.");
  }
}

export async function verifyHostBuild(cwd: string, build: string): Promise<string> {
  if (!BUILD_ID.test(build)) throw new Error("Expected a prepared build's 64-character SHA-256 ID");
  const builds = buildsDirectory(cwd);
  const root = join(builds, build);
  const canonical = await realpath(root).catch(error => {
    if (error?.code !== "ENOENT") throw error;
    throw new BuildNotPreparedError(build, cwd);
  });
  if (canonical !== resolve(await realpath(projectState(cwd)), "builds", build)) {
    throw new Error("Prepared build must be inside private build storage");
  }
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Error("Unsafe prepared build directory");
  const sealPath = join(root, "seal.json");
  if (!(await lstat(sealPath)).isFile()) throw new Error("Missing prepared build seal");
  const seal = JSON.parse(await readFile(sealPath, "utf8")) as Partial<BuildSeal>;
  if (seal.protocol !== GENERATION_PROTOCOL || seal.build !== build || await runtimeHash(root) !== build) {
    throw new Error("Prepared build failed integrity or protocol verification");
  }
  return join(root, WORKER_ENTRY);
}

function existsConflict(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "EEXIST" || error.code === "ENOTEMPTY");
}
