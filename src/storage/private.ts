import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir } from "node:fs/promises";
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
