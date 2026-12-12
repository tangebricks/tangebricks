import { BracketsCurlyIcon, CaretDownIcon, CaretRightIcon, CodeIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, KeyboardEvent, RefObject } from "react";
import { Button } from "./button.tsx";
import { fieldAria, useFieldControl } from "./field.tsx";
import { Input, WELL_CLASS, WELL_HEIGHT } from "./input.tsx";
import { FOCUS_RING, cn } from "./lib/utils.ts";
import { Popover } from "./popover.tsx";

// Expression field (component-specs 3, step settings): the Geist Mono pill editor. "Data from earlier steps" opens a
// popover with the upstream fields as a tree (steps that open and close, their fields under them), and an inserted field shows
// as a pill with its name, not the raw `{{…}}`. The raw toggle switches to the plain text and back without losing a
// character: a pill keeps the exact text it was made from. The upstream fields come in as props; this component never
// fetches them. While they load (`loading`), the picker is busy and does not open; the editor still takes text.

interface UpstreamField {
  /** The expression path, as written between the braces: `steps.trigger.body.email`. */
  path: string;
  /** The name the pill shows: `email`. */
  label: string;
}

export interface UpstreamStep {
  id: string;
  /** The step's name in the picker: "Webhook received". */
  label: string;
  icon?: Icon;
  fields: UpstreamField[];
}

export interface ExpressionFieldProps {
  upstream: UpstreamStep[];
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** Starts in raw text instead of pills. */
  defaultRaw?: boolean;
  /** The upstream fields are still loading: the picker is busy and does not open. */
  loading?: boolean;
  /** Labels the editor when it is not inside a Field. */
  "aria-label"?: string;
  /** Layout classes only. */
  className?: string;
}

type Segment = { kind: "text"; text: string } | { kind: "pill"; raw: string; path: string };

const TOKEN = /\{\{([^{}]*)\}\}/g;

/** Text and `{{path}}` tokens, in order. Joining every segment's text gives the input back exactly. */
export function parseExpression(value: string): Segment[] {
  const segments: Segment[] = [];
  let last = 0;
  for (const match of value.matchAll(TOKEN)) {
    if (match.index > last) segments.push({ kind: "text", text: value.slice(last, match.index) });
    segments.push({ kind: "pill", raw: match[0], path: match[1]!.trim() });
    last = match.index + match[0].length;
  }
  if (last < value.length) segments.push({ kind: "text", text: value.slice(last) });
  return segments;
}

/** The expression text of the editor's DOM: text as typed, each pill as the exact token it came from. */
function serialize(node: Node, stop?: { container: Node; offset: number }): { text: string; done: boolean } {
  let text = "";
  const children = [...node.childNodes];
  for (let i = 0; i < children.length; i++) {
    if (stop && stop.container === node && i === stop.offset) return { text, done: true };
    const child = children[i]!;
    if (child.nodeType === Node.TEXT_NODE) {
      if (stop && stop.container === child) return { text: text + (child.textContent ?? "").slice(0, stop.offset), done: true };
      text += child.textContent ?? "";
    } else if (child instanceof HTMLElement && child.dataset.raw !== undefined) {
      text += child.dataset.raw;
    } else if (child instanceof HTMLElement && child.tagName !== "BR") {
      const inner = serialize(child, stop);
      text += inner.text;
      if (inner.done) return { text, done: true };
    }
  }
  return { text, done: stop !== undefined && stop.container === node };
}

/**
 * The expression offset of a selection boundary in the editor. A boundary inside a pill moves to the pill's edge: before
 * it for the start of a range, after it for the end, so a selection touching a pill covers the whole pill.
 */
function offsetOf(editor: HTMLElement, container: Node, offset: number, end: boolean): number {
  const element = container instanceof Element ? container : container.parentElement;
  const pill = element?.closest<HTMLElement>("[data-raw]");
  if (pill && pill !== editor && editor.contains(pill) && pill.parentNode) {
    const index = [...pill.parentNode.childNodes].indexOf(pill);
    return serialize(editor, { container: pill.parentNode, offset: index + (end ? 1 : 0) }).text.length;
  }
  return serialize(editor, { container, offset }).text.length;
}

/** One row of the picker tree: a step (level 1) or one of its fields (level 2). */
type TreeRow =
  | { key: string; kind: "step"; step: UpstreamStep; posinset: number; setsize: number }
  | { key: string; kind: "field"; step: UpstreamStep; field: UpstreamField; posinset: number; setsize: number; parent: string };

const TREE_ROW_CLASS = cn(
  "flex h-control-height cursor-default items-center gap-2 rounded-xs px-2 type-body text-text-secondary select-none",
  "hover:bg-surface-4 hover:text-text-primary focus-visible:bg-surface-4 focus-visible:text-text-primary",
  FOCUS_RING,
);

/**
 * The upstream fields as a WAI-ARIA tree: steps at level 1, their fields at level 2. One tab stop; Up and Down move
 * through the visible rows, Home and End go to the ends, Right opens a step (or moves into an open one), Left closes it
 * (or moves from a field to its step), Enter or Space on a step opens or closes it, and on a field inserts it.
 */
function UpstreamTree({
  upstream,
  onPick,
  firstRow,
}: {
  upstream: UpstreamStep[];
  onPick: (path: string) => void;
  firstRow: RefObject<HTMLDivElement | null>;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(upstream.slice(0, 1).map((s) => s.id)));
  const [active, setActive] = useState(upstream[0] ? `step:${upstream[0].id}` : "");
  const rowElements = useRef(new Map<string, HTMLDivElement>());

  const rows: TreeRow[] = [];
  upstream.forEach((step, i) => {
    const stepKey = `step:${step.id}`;
    rows.push({ key: stepKey, kind: "step", step, posinset: i + 1, setsize: upstream.length });
    if (expanded.has(step.id)) {
      step.fields.forEach((field, j) =>
        rows.push({ key: `field:${step.id}:${field.path}`, kind: "field", step, field, posinset: j + 1, setsize: step.fields.length, parent: stepKey }),
      );
    }
  });

  const move = (key: string | undefined) => {
    if (!key) return;
    setActive(key);
    rowElements.current.get(key)?.focus();
  };
  const toggle = (step: UpstreamStep, open: boolean) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(step.id);
      else next.delete(step.id);
      return next;
    });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, row: TreeRow, index: number) => {
    const open = row.kind === "step" && expanded.has(row.step.id);
    let handled = true;
    switch (event.key) {
      case "ArrowDown":
        move(rows[index + 1]?.key);
        break;
      case "ArrowUp":
        move(rows[index - 1]?.key);
        break;
      case "Home":
        move(rows[0]?.key);
        break;
      case "End":
        move(rows.at(-1)?.key);
        break;
      case "ArrowRight":
        if (row.kind === "step" && !open) toggle(row.step, true);
        else if (row.kind === "step") move(rows[index + 1]?.kind === "field" ? rows[index + 1]!.key : undefined);
        break;
      case "ArrowLeft":
        if (row.kind === "step" && open) toggle(row.step, false);
        else if (row.kind === "field") move(row.parent);
        break;
      case "Enter":
      case " ":
        if (row.kind === "step") toggle(row.step, !open);
        else onPick(row.field.path);
        break;
      default:
        handled = false;
    }
    if (handled) event.preventDefault();
  };

  if (upstream.length === 0) return <p className="type-body text-text-muted">No earlier steps yet. Add a step before this one to use its data.</p>;

  const activeKey = rows.some((r) => r.key === active) ? active : rows[0]!.key;
  return (
    <div role="tree" aria-label="Upstream fields" data-slot="upstream-tree" className="-mx-2 flex max-h-inspector-min flex-col gap-px overflow-y-auto p-0.5">
      {rows.map((row, index) => {
        const StepIcon = row.step.icon;
        const isActive = row.key === activeKey;
        const ref = (el: HTMLDivElement | null) => {
          if (el) rowElements.current.set(row.key, el);
          else rowElements.current.delete(row.key);
          if (isActive) firstRow.current = el;
        };
        if (row.kind === "step") {
          const open = expanded.has(row.step.id);
          const Caret = open ? CaretDownIcon : CaretRightIcon;
          return (
            <div
              key={row.key}
              ref={ref}
              role="treeitem"
              aria-level={1}
              aria-posinset={row.posinset}
              aria-setsize={row.setsize}
              aria-expanded={open}
              aria-selected={false}
              tabIndex={isActive ? 0 : -1}
              onKeyDown={(event) => onKeyDown(event, row, index)}
              onClick={() => {
                setActive(row.key);
                toggle(row.step, !open);
              }}
              className={cn(TREE_ROW_CLASS, "type-label")}
            >
              <Caret size={12} aria-hidden="true" className="shrink-0 text-text-muted" />
              {StepIcon ? <StepIcon size={16} aria-hidden="true" className="shrink-0" /> : null}
              <span className="min-w-0 truncate">{row.step.label}</span>
            </div>
          );
        }
        return (
          <div
            key={row.key}
            ref={ref}
            role="treeitem"
            aria-level={2}
            aria-posinset={row.posinset}
            aria-setsize={row.setsize}
            aria-selected={false}
            tabIndex={isActive ? 0 : -1}
            title={row.field.path}
            onKeyDown={(event) => onKeyDown(event, row, index)}
            onClick={() => onPick(row.field.path)}
            className={cn(TREE_ROW_CLASS, "pl-8")}
          >
            <span className="min-w-0 truncate">{row.field.label}</span>
          </div>
        );
      })}
    </div>
  );
}

export function ExpressionField({
  upstream,
  value,
  defaultValue = "",
  onValueChange,
  defaultRaw = false,
  loading = false,
  className,
  ...own
}: ExpressionFieldProps) {
  const field = useFieldControl();
  const aria = fieldAria(field, {});
  const disabled = field?.disabled ?? false;
  const [text, setText] = useState(value ?? defaultValue);
  const [raw, setRaw] = useState(defaultRaw);
  // The editor's DOM is the browser's while you type. It is rebuilt from `text` only when the text changes from
  // outside the editor (an insert, the raw view, a new `value`), which bumps the version.
  const [version, setVersion] = useState(0);
  const [rendered, setRendered] = useState(text);
  const rebuild = (next: string) => {
    setRendered(next);
    setVersion((v) => v + 1);
  };
  const emitted = useRef(text);
  const editor = useRef<HTMLDivElement>(null);
  // The last selection in the editor, as expression offsets: where an insert or a paste goes, and what it replaces.
  const caret = useRef<{ start: number; end: number } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const firstRow = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (value !== undefined && value !== emitted.current) {
      emitted.current = value;
      setText(value);
      rebuild(value);
    }
  }, [value]);

  const labels = useMemo(() => {
    const map = new Map<string, { label: string; icon?: Icon }>();
    for (const step of upstream) for (const f of step.fields) map.set(f.path, { label: f.label, icon: step.icon });
    return map;
  }, [upstream]);

  const commit = (next: string, rebuildEditor: boolean) => {
    emitted.current = next;
    setText(next);
    if (rebuildEditor) rebuild(next);
    onValueChange?.(next);
  };

  const rememberCaret = () => {
    const el = editor.current;
    const selection = el ? el.ownerDocument.getSelection() : null;
    if (!el || !selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return;
    caret.current = {
      start: offsetOf(el, range.startContainer, range.startOffset, false),
      end: offsetOf(el, range.endContainer, range.endOffset, true),
    };
  };

  /** Puts `inserted` in place of the last selection (or at the caret, or at the end) and rebuilds the pills. */
  const replaceSelection = (inserted: string) => {
    const start = Math.min(caret.current?.start ?? text.length, text.length);
    const end = Math.max(start, Math.min(caret.current?.end ?? start, text.length));
    caret.current = { start: start + inserted.length, end: start + inserted.length };
    commit(text.slice(0, start) + inserted + text.slice(end), true);
  };

  const insert = (path: string) => {
    setPickerOpen(false);
    if (raw) caret.current = null;
    replaceSelection(`{{${path}}}`);
  };

  // Pills are rendered from the text of the last rebuild; React leaves the browser's edits alone in between.
  const content = useMemo(
    () =>
      parseExpression(rendered).map((segment, i) => {
        if (segment.kind === "text") return segment.text;
        const known = labels.get(segment.path);
        const PillIcon = known?.icon;
        return (
          <span
            key={i}
            contentEditable={false}
            data-raw={segment.raw}
            data-slot="expression-pill"
            title={segment.path}
            className="mx-0.5 inline-flex items-center gap-1 rounded-sm bg-surface-4 px-1.5 align-baseline type-mono text-text-primary ring-1 ring-border-3"
          >
            {PillIcon ? <PillIcon size={12} aria-hidden="true" className="shrink-0 text-text-secondary" /> : null}
            {known?.label ?? (segment.path.split(".").pop() || segment.path)}
          </span>
        );
      }),
    [rendered, labels],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter") event.preventDefault(); // one line
  };
  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    // Plain text only, so pasted markup never becomes part of the expression.
    // It replaces the selection, pills included.
    event.preventDefault();
    rememberCaret();
    replaceSelection(event.clipboardData.getData("text/plain").replace(/[\r\n]+/g, " "));
  };

  const reason = field?.disabledReason ?? "";
  const picker = (
    <Popover
      title="Data from earlier steps"
      description="Right opens a step, Enter inserts a field."
      open={pickerOpen && !disabled && !loading}
      onOpenChange={(next) => setPickerOpen(next && !disabled && !loading)}
      initialFocus={firstRow}
      trigger={
        disabled ? (
          <Button size="dense" icon={BracketsCurlyIcon} disabled disabledReason={reason}>
            Data from earlier steps
          </Button>
        ) : (
          <Button size="dense" icon={BracketsCurlyIcon} loading={loading}>
            Data from earlier steps
          </Button>
        )
      }
    >
      <UpstreamTree upstream={upstream} onPick={insert} firstRow={firstRow} />
    </Popover>
  );

  return (
    <div data-slot="expression-field" className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      {raw ? (
        <Input
          mono
          aria-label={own["aria-label"]}
          aria-busy={loading || undefined}
          value={text}
          onChange={(event) => commit(event.target.value, false)}
          spellCheck={false}
        />
      ) : (
        <div
          key={version}
          ref={editor}
          id={aria.id}
          role="textbox"
          aria-multiline="false"
          aria-label={own["aria-label"]}
          aria-labelledby={own["aria-label"] ? undefined : field?.labelId}
          aria-describedby={aria["aria-describedby"]}
          aria-invalid={aria["aria-invalid"]}
          aria-disabled={disabled || undefined}
          aria-busy={loading || undefined}
          contentEditable={!disabled}
          suppressContentEditableWarning
          spellCheck={false}
          tabIndex={disabled ? -1 : 0}
          data-slot="expression-editor"
          onInput={(event) => commit(serialize(event.currentTarget).text, false)}
          onKeyDown={onKeyDown}
          onKeyUp={rememberCaret}
          onMouseUp={rememberCaret}
          onBlur={rememberCaret}
          onPaste={onPaste}
          className={cn(WELL_CLASS, WELL_HEIGHT.default, "block cursor-text overflow-x-auto overflow-y-hidden py-1.5 whitespace-pre type-mono")}
        >
          {content}
        </div>
      )}
      <div className="flex items-center gap-2">
        {picker}
        <Button
          size="dense"
          variant="ghost"
          icon={CodeIcon}
          aria-pressed={raw}
          disabled={disabled}
          disabledReason={reason}
          onClick={() => {
            if (raw) rebuild(text);
            setRaw(!raw);
          }}
        >
          {raw ? "Show as pills" : "Edit as text"}
        </Button>
      </div>
    </div>
  );
}
