import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function projectKey(cwd: string): string {
  let path = resolve(cwd);
  try { path = realpathSync(path); } catch { /* caller may be inspecting a missing project */ }
  return createHash("sha256").update(path).digest("hex").slice(0, 32);
}

export function projectState(cwd: string): string {
  const base = process.env.XDG_STATE_HOME;
  return join(base && isAbsolute(base) ? base : join(homedir(), ".local", "state"), "subagent-mcp", "projects", projectKey(cwd));
}

export async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error(`Unsafe state directory: ${directory}`);
  if (info.mode & 0o077) await chmod(directory, 0o700);
}


// State files must be regular, user-owned files. Opening with O_NOFOLLOW also checks the
// file that is actually read if a symlink is substituted after a pathname check.
function checkPrivateFile(path: string, info: Stats): void {
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
    throw new Error(`Unsafe state file: ${path}`);
  }
}

export async function assertPrivateFile(path: string): Promise<void> {
  try { checkPrivateFile(path, await lstat(path)); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export async function readPrivateFile(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkPrivateFile(path, await file.stat());
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export function readPrivateFileSync(path: string): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkPrivateFile(path, fstatSync(file));
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}
