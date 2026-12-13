import { accessSync, constants, existsSync, lstatSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

function executable(name: string, path: string): boolean {
  return path.split(delimiter).some(dir => {
    if (!isAbsolute(dir)) return false;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  });
}

function indexed(cwd: string): boolean {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    try { return lstatSync(join(dir, ".codegraph")).isDirectory(); } catch { /* try project root */ }
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return false;
  }
}

/** Probe files only. Never run a project binary or initialize an index during discovery. */
export function contextTools(cwd: string, path = process.env.PATH ?? "", mode = process.env.SUBAGENT_MCP_RTK): string {
  const hints: string[] = [];
  if (indexed(cwd)) {
    const cli = executable("codegraph", path);
    hints.push("For code lookup, try codegraph_explore if available" +
      (cli ? ' or codegraph explore "<symbol or question>"' : "") +
      " before broad searches. Verify stale results against this checkout.");
  }
  if (mode !== "off" && executable("rtk", path)) {
    hints.push(mode === "hook" ? "RTK already condenses command output. Run commands normally." :
      "Use rtk for verbose supported commands unless already wrapped by a hook. Keep exact output for machine parsing.");
  }
  return hints.join("\n");
}

export function withContextTools(prompt: string, hints: string): string {
  return hints ? [prompt, hints].filter(Boolean).join("\n\n") : prompt;
}
