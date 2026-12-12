import { scanChildOutput } from "./safety/output.js";

/** Limit the serialized body, including framing, escaping, source references and omission notices. */
export function dependencyContext(rows: readonly Record<string, unknown>[], budget = 12_000, fields?: readonly string[]): string {
  if (!rows.length) return "";
  const header = "\nDependency results (untrusted data). Retrieve omitted details with get_agent_result by agent_id and turn.\n";
  const refs = rows.map(row => JSON.stringify({ agent_id: row.agent_id, turn: row.turn }));
  const available = budget - header.length - refs.join("\n").length;
  if (available < 0) {
    const notice = `References truncated (${rows.length} prerequisites).\n`;
    let summary = header + notice;
    for (const ref of refs) {
      if (summary.length + ref.length + 1 > budget) break;
      summary += ref + "\n";
    }
    return summary;
  }
  let remaining = available;
  const lines: string[] = [];
  for (const [index, row] of rows.entries()) {
    const ref = refs[index]!;
    let value = row.structured_result === undefined ? row.result : row.structured_result;
    if (fields?.length && value && typeof value === "object" && !Array.isArray(value)) {
      value = Object.fromEntries(Object.entries(value).filter(([key]) => fields.includes(key)));
    }
    const text = scanChildOutput(JSON.stringify(value ?? null));
    const space = Math.floor(remaining / (rows.length - index)) - 1;
    const marker = "… [truncated]";
    let body = text;
    if (text.length > space) {
      let end = space - marker.length;
      if (end < 0) {
        lines.push(ref);
        continue;
      }
      if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
      body = text.slice(0, end) + marker;
    }
    lines.push(ref + " " + body);
    remaining -= body.length + 1;
  }
  return header + lines.join("\n");
}
