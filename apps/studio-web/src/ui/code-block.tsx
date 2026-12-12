import { FOCUS_RING, cn } from "./lib/utils.ts";

// Code block (component-specs 16, minimal): Geist Mono in a sunk well that scrolls past 320px, for JSON, SQL and other
// long values. Diff mode shows a line diff of a before and an after value: each line starts with + (added), − (removed)
// or a space, so the change reads without colour; the tint only repeats it. The well is a tab stop, so it scrolls from
// the keyboard too.

type DiffLineKind = "same" | "added" | "removed";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

/** A line diff of two texts (longest common subsequence), in reading order: removed lines before the added ones. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push({ kind: "removed", text: a[i++]! });
    } else {
      out.push({ kind: "added", text: b[j++]! });
    }
  }
  while (i < a.length) out.push({ kind: "removed", text: a[i++]! });
  while (j < b.length) out.push({ kind: "added", text: b[j++]! });
  return out;
}

const MARKER: Record<DiffLineKind, string> = { same: " ", added: "+", removed: "−" };
const SPOKEN: Record<DiffLineKind, string | null> = { same: null, added: "Added", removed: "Removed" };
// Class names are written out in full so Tailwind finds them.
const LINE: Record<DiffLineKind, string> = {
  same: "text-text-secondary",
  added: "bg-status-ok/8 text-text-primary",
  removed: "bg-status-danger/8 text-text-primary",
};

export type CodeBlockProps = {
  /** Names the block for screen readers ("Schema of invoices, before and after"). */
  label: string;
  /** Layout classes only. */
  className?: string;
} & ({ mode?: "plain"; code: string } | { mode: "diff"; before: string; after: string });

export function CodeBlock(props: CodeBlockProps) {
  const lines: DiffLine[] = props.mode === "diff" ? diffLines(props.before, props.after) : props.code.split("\n").map((text) => ({ kind: "same", text }));
  return (
    <div
      role="region"
      aria-label={props.label}
      tabIndex={0}
      data-slot="code-block"
      data-mode={props.mode ?? "plain"}
      className={cn("max-h-code-block-height min-w-0 overflow-auto rounded elev-sunk py-2", FOCUS_RING, props.className)}
    >
      <pre className="min-w-fit type-mono">
        {/* Each line is a span shown as a block (a pre holds phrasing content only). */}
        {lines.map((line, index) => (
          <span key={index} data-line={line.kind} className={cn("flex px-3", props.mode === "diff" && LINE[line.kind])}>
            {props.mode === "diff" ? (
              <span aria-hidden="true" className="w-4 shrink-0 select-none">
                {MARKER[line.kind]}
              </span>
            ) : null}
            {SPOKEN[line.kind] && props.mode === "diff" ? <span className="sr-only">{SPOKEN[line.kind]}: </span> : null}
            <span className="whitespace-pre">{line.text === "" ? " " : line.text}</span>
          </span>
        ))}
      </pre>
    </div>
  );
}
