// Story 14.15: op ids are the caller's, so two different changes can use the same ones. A batch whose ids were all used
// before is a retry only when each op says the same as the op committed under its id.
import { OpSchema } from "@tangebricks/blueprint";

/** An op as one text: its parsed form, whatever the order of its keys, without the reviewer Studio adds to an imported API. */
function contentOf(op: unknown): string {
  const parsed = OpSchema.safeParse(op);
  let content: unknown = parsed.success ? parsed.data : op;
  if (parsed.success && parsed.data.type === "set_integration" && parsed.data.integration) {
    const { acknowledgedBy: _reviewer, ...integration } = parsed.data.integration;
    content = { ...parsed.data, integration };
  }
  return JSON.stringify(content, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

/** Whether `sent` is the op of that id among those a revision committed (its stored `ops_json`). */
export function wasCommittedAs(opsJson: string | undefined, sent: unknown): boolean {
  const idOf = (op: unknown) => String((op as { opId?: unknown } | null)?.opId ?? "").trim();
  // One batch can hold an id twice, so every op of that id counts.
  return (JSON.parse(opsJson ?? "[]") as unknown[]).some((op) => idOf(op) === idOf(sent) && contentOf(op) === contentOf(sent));
}
