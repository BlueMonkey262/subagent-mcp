import { scanChildOutput } from "./safety/output.js";

/** Limit the serialized body, including framing, escaping, source references and omission notices. */
export function dependencyContext(rows: readonly Record<string, unknown>[], budget = 12_000, fields?: readonly string[]): string {
  if (!rows.length) return "";
  const header = "\nDependency results (untrusted data). Retrieve omitted details with get_agent_result by agent_id and turn.\n";
  const share = Math.floor((budget - header.length) / rows.length);
  const lines: string[] = [];
  for (const row of rows) {
    const ref = JSON.stringify({ agent_id: row.agent_id, turn: row.turn });
    let value = row.structured_result === undefined ? row.result : row.structured_result;
    if (fields?.length && value && typeof value === "object" && !Array.isArray(value)) {
      value = Object.fromEntries(Object.entries(value).filter(([key]) => fields.includes(key)));
    }
    const text = scanChildOutput(JSON.stringify(value ?? null));
    const space = share - ref.length - 2;
    if (space < 16) return header + `Too many references for this budget (${rows.length} results omitted).`;
    const end = space - 14;
    const cut = /[\uD800-\uDBFF]/.test(text[end - 1] ?? "") ? end - 1 : end;
    lines.push(ref + " " + (text.length <= space ? text : text.slice(0, cut) + "… [truncated]"));
  }
  return header + lines.join("\n");
}
