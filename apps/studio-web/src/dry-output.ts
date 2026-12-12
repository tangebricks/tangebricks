// Story 9.7: the runtime's `isDryRunOutput` rule, for the client. A brick step tested without sending returns an output
// that says `sent: false` and `mode: "dry"` (on the value or its `out`). Such an output was never sent: it is never real
// data, so it is never pinned, never offered as a step's input and never sent as an earlier step's output.

function isDry(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { sent?: unknown }).sent === false && (value as { mode?: unknown }).mode === "dry";
}

export function isDryOutput(value: unknown): boolean {
  return isDry(value) || (typeof value === "object" && value !== null && isDry((value as { out?: unknown }).out));
}
