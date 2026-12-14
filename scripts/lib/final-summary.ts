// Story 3.9: benchmark line 8 ("final summary"). The building agent ends its last reply with a fixed, delimited block that
// reads the brief back: the app's purpose, the entities and bricks it chose and why, the decisions it made where the brief
// was ambiguous, and the preview URL it deployed. The harness checks the block against what exists (the final blueprint
// and the preview Studio deployed), never against the prompt, so echoing the brief cannot pass it.
//
// The check is deterministic. Case and whitespace are normalised (and markdown `*`, backticks and `_` emphasis
// wrappers dropped; an underscore inside a name stays). It needs:
// - the block, between a `SUMMARY:` line and an `END SUMMARY` line (the last such block of the message);
// - the five fields, each with some text: Purpose, Entities, Bricks, Decisions, Preview;
// - every entity of the final blueprint listed under Entities, and every enabled brick id listed under Bricks (a
//   mention in another field does not count);
// - the preview URL inside the block;
// - nothing listed under Entities or Bricks that is not in the blueprint. The listed names are read from each item line
//   (the least indented ones): the bullet and the explanation (after ":", " - " or a dash) go, and the rest splits into
//   names on commas, "and", "&", slashes and bullets. A name with a parenthesised id ("Credits (credit-wallet)") counts
//   as that id.

/** The block the agent is asked for, as the prompt shows it. */
export const SUMMARY_TEMPLATE = [
  "SUMMARY:",
  "Purpose: <what the app is for, in a sentence or two>",
  "Entities:",
  "- <each entity of the final blueprint, by its exact name>: <why>",
  "Bricks:",
  "- <each enabled brick, by its exact id>: <why>",
  "Decisions: <each decision you made where the brief was ambiguous>",
  "Preview: <the preview workerUrl>",
  "END SUMMARY",
].join("\n");

const FIELDS = ["purpose", "entities", "bricks", "decisions", "preview"] as const;
type Field = (typeof FIELDS)[number];

export interface FinalSummaryExpectation {
  entities: string[];
  bricks: string[];
  /** The preview's worker URL as Studio recorded it; null when nothing was deployed. */
  previewUrl: string | null;
}

export interface FinalSummaryJudgement {
  outcome: "pass" | "fail";
  evidence: string;
  /** What the block lacks: fields, entities, bricks, the URL. */
  missing: string[];
  /** Names listed under Entities or Bricks that the blueprint does not have. */
  unknown: string[];
}

// Markdown `*`, backticks and `_` emphasis wrappers go; an underscore inside a name (sample_usage_entries) stays.
const normalise = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/[*`]/g, "")
    .replace(/(?<![a-z0-9])_+|_+(?![a-z0-9])/gi, "")
    .toLowerCase();

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** The text between the last `SUMMARY:` line and the `END SUMMARY` line after it, or null. */
export function summaryBlockOf(message: string | null | undefined): string | null {
  if (!message) return null;
  const lines = normalise(message).split("\n");
  let start = -1;
  let block: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim().replace(/^#+\s*/, "");
    if (line.startsWith("summary:")) start = i;
    else if (/^end summary\b/.test(line) && start >= 0) {
      const first = lines[start]!.trim()
        .replace(/^#+\s*/, "")
        .slice("summary:".length);
      block = [first, ...lines.slice(start + 1, i)].join("\n");
      start = -1;
    }
  }
  return block;
}

/** The block's fields: each label's text, from its line to the next label. */
function fieldsOf(block: string): Map<Field, string> {
  const fields = new Map<Field, string>();
  let current: Field | null = null;
  for (const raw of block.split("\n")) {
    // A label starts its line (a heading's # aside); a bulleted "- preview: ..." is an item of the field above.
    const line = raw.trim().replace(/^#+\s*/, "");
    const label = new RegExp(`^(${FIELDS.join("|")})\\s*:\\s*(.*)$`).exec(line);
    if (label) {
      current = label[1] as Field;
      fields.set(current, label[2]!);
    } else if (current) fields.set(current, `${fields.get(current)}\n${raw}`);
  }
  return fields;
}

/** Splits `text` wherever `separator` matches at the start of the rest, outside parentheses and brackets. */
function topLevelParts(text: string, separator: RegExp): string[] {
  const at = new RegExp(`^(?:${separator.source})`);
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    const sep = depth === 0 ? at.exec(text.slice(i)) : null;
    if (sep && sep[0].length > 0) {
      parts.push(current);
      current = "";
      i += sep[0].length;
      continue;
    }
    if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    current += ch;
    i += 1;
  }
  parts.push(current);
  return parts;
}

/** Where an item's explanation starts: ":", " - " or a dash. */
const EXPLANATION = /\s*:\s*|\s+-\s+|\s*[—–]\s*/;
/** Between the names of a list: commas, semicolons, "&", slashes and bullets (each optionally followed by "and"), or "and". */
const LIST_SEPARATOR = /\s*[,;&/•]\s*(?:and\s+)?|\s+and\s+/;

/**
 * The names a field lists (see the file comment). Each item line (the least indented ones) loses its bullet and its
 * explanation, then splits into names on commas, "and", "&", slashes and bullets, so every listed name is checked. A
 * name with a parenthesised id ("Credits (credit-wallet)", "Book (books)") is that id unless the name itself is one
 * `known` has (an unknown name with an id is reported by its id); anything else in parentheses is an aside.
 */
function listedNames(text: string, known: Set<string>): string[] {
  // Nested lines (an entity's fields under it, say) are not items: only the least-indented lines below the label count.
  const [first = "", ...rest] = text.split("\n");
  const below = rest.filter((l) => l.trim() !== "");
  const indent = (l: string) => l.length - l.trimStart().length;
  const top = below.length > 0 ? Math.min(...below.map(indent)) : 0;
  const lines = [first, ...below.filter((l) => indent(l) <= top)].map((l) => l.trim()).filter(Boolean);
  const names: string[] = [];
  for (const line of lines) {
    const item = line.replace(/^(?:[-*•+]|\d+[.)])\s*/, "");
    const head = topLevelParts(item, EXPLANATION)[0] ?? "";
    for (const part of topLevelParts(head, LIST_SEPARATOR)) {
      const bare = part
        .replace(/\([^)]*\)/g, " ")
        .replace(/["'.]/g, "")
        .trim()
        .replace(/\s+/g, " ");
      const ids = [...part.matchAll(/\(\s*([a-z][a-z0-9_-]*)\s*\)/g)].map((m) => m[1]!);
      const name = known.has(bare) ? bare : (ids.find((id) => known.has(id)) ?? ids[0] ?? bare);
      if (name) names.push(name);
    }
  }
  return names;
}

const urlKey = (url: string) => collapse(url.toLowerCase()).replace(/\/+$/, "");

/** Judges the agent's final message against the final blueprint and the deployed preview. */
export function judgeFinalSummary(message: string | null | undefined, expected: FinalSummaryExpectation): FinalSummaryJudgement {
  const block = summaryBlockOf(message);
  if (block === null)
    return {
      outcome: "fail",
      evidence: "no final summary: the agent's last message has no SUMMARY: ... END SUMMARY block",
      missing: ["the summary block"],
      unknown: [],
    };
  const fields = fieldsOf(block);
  const missing: string[] = [];
  for (const field of FIELDS) if (!collapse(fields.get(field) ?? "")) missing.push(`the ${field[0]!.toUpperCase()}${field.slice(1)} field`);
  const flat = collapse(block);
  const entitySet = new Set(expected.entities.map((e) => e.toLowerCase()));
  const brickSet = new Set(expected.bricks.map((b) => b.toLowerCase()));
  // Each entity must be listed under Entities and each brick under Bricks; a mention in another field does not count.
  const listedEntities = listedNames(fields.get("entities") ?? "", entitySet);
  const listedBricks = listedNames(fields.get("bricks") ?? "", brickSet);
  for (const entity of entitySet) if (!listedEntities.includes(entity)) missing.push(`entity ${entity}`);
  for (const brick of brickSet) if (!listedBricks.includes(brick)) missing.push(`brick ${brick}`);
  if (!expected.previewUrl) missing.push("a preview URL (nothing was deployed)");
  else if (!flat.includes(urlKey(expected.previewUrl))) missing.push("the preview URL");
  const unknown = [
    ...[...new Set(listedEntities.filter((n) => !entitySet.has(n)))].map((n) => `entity ${n}`),
    ...[...new Set(listedBricks.filter((n) => !brickSet.has(n)))].map((n) => `brick ${n}`),
  ];
  const pass = missing.length === 0 && unknown.length === 0;
  const reads = `${expected.entities.length} entit${expected.entities.length === 1 ? "y" : "ies"} (${expected.entities.join(", ") || "none"}), ${expected.bricks.length} brick(s) and the preview URL`;
  return {
    outcome: pass ? "pass" : "fail",
    evidence: pass
      ? `the final summary names the purpose, ${reads}, and the decisions made, as the blueprint and preview have them`
      : `the final summary${missing.length > 0 ? ` misses ${missing.join(", ")}` : ""}${missing.length > 0 && unknown.length > 0 ? ";" : ""}${
          unknown.length > 0 ? ` lists ${unknown.join(", ")}, not in the final blueprint` : ""
        }`,
    missing,
    unknown,
  };
}
