import type { Icon } from "@phosphor-icons/react";
import { PushPinIcon, RobotIcon, UserIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { CSSProperties, HTMLAttributes, KeyboardEvent, ReactNode } from "react";
import { STEP_CARD_COPY } from "../../copy/canvas.ts";
import { FOCUS_RING, HOVER_MOTION, cn } from "../lib/utils.ts";
import { StatusDot, Tag } from "../tag.tsx";
import type { Status } from "../tag.tsx";
import { AddStepButton } from "./step-picker.tsx";

// Step card (component-specs 17; DESIGN.md Components, Step card; story 9.1). A canvas step: the kind line, the icon
// tile and the name (renamed in place on double-click or F2), a one-line settings summary in a sunk mono well, and a
// status dot with its word on the right. The input port is on top and the outputs are at the bottom; branch outputs carry
// their label (yes, no, a case name). The selected step is the one brand moment: lit (a platinum ring and halo, a lit
// tile, platinum ports) over a faint pool of light. Review mode adds an added, changed or removed marker and the author.
//
// The card draws no React Flow parts itself: `renderPort` draws each port (the canvas passes React Flow handles; the
// gallery uses the plain dot). It reads nothing from the store; the canvas passes the face, the state and the callbacks.

/** A step's last run, as the canvas shows it: the run's status per step. */
export type StepRunStatus = "queued" | "running" | "succeeded" | "failed" | "skipped";

/**
 * Story 9.7: what a test run did with the step beyond its status. not_sent: a brick step checked and described, never
 * sent. sent_for_real: a step that reached outside Studio during the test (an HTTP call, an app operation). not_run: a
 * step after one that was not sent.
 */
export type StepRunMark = "not_sent" | "sent_for_real" | "not_run";

const MARK: Record<StepRunMark, { status: Status; word: string }> = {
  not_sent: { status: "neutral", word: STEP_CARD_COPY.mark.not_sent },
  sent_for_real: { status: "warn", word: STEP_CARD_COPY.mark.sent_for_real },
  not_run: { status: "neutral", word: STEP_CARD_COPY.mark.not_run },
};

/** A review marker (compare on canvas, an Inbox preview). */
export type StepReviewMark = "added" | "changed" | "removed";

export interface StepCardOutput {
  /** The port id (React Flow's source handle id). */
  id: string;
  /** The branch label under the port ("yes", "no", a case name). Absent for a plain single output. */
  label?: string;
}

/** A port as the card places it: the canvas draws a handle there, the gallery a dot. */
export interface StepCardPort {
  side: "input" | "output";
  id: string;
  /** Where the port sits along the edge (left), with its classes; pass both through. */
  style: CSSProperties;
  className: string;
}

export interface StepCardProps {
  /** The step's id: the card's test ids hang off it. */
  stepId: string;
  /** The kind line: Trigger, Logic, Data, a brick's name, an app's name. */
  kind: string;
  icon: Icon;
  name: string;
  /** One line of settings, shown in mono (the first meaningful values). */
  summary?: string;
  /** The input port ids (a trigger has none). */
  inputs: string[];
  outputs: StepCardOutput[];
  /** The last run's result for this step (a test run, a replayed run): its first error line, its measured time. */
  run?: { status: StepRunStatus; detail?: string; durationMs?: number; mark?: StepRunMark };
  /** What needs fixing before the step can run (a readiness need, a validation issue). Shown when there is no run. */
  issue?: string;
  review?: StepReviewMark | null;
  /** Who last changed the step (after a recent change, or recorded on the step). */
  author?: { label: string; agent: boolean };
  /** Pinned test output stands in for this step's output. */
  pinned?: boolean;
  /** A recent change is pointed out (the author chip shows). */
  highlighted?: boolean;
  /** The selected step: lit. */
  selected?: boolean;
  /** Part of a multi-selection (copy), not the selected step. */
  multiSelected?: boolean;
  /** Reduced motion: a running step's dot does not pulse. */
  reducedMotion?: boolean;
  /** Present when the name may change: called with the new, trimmed, changed name. */
  onRename?: (name: string) => void;
  /**
   * Story 9.6: a '+' under each output opens the step picker for that output. Absent when steps can't be added (a
   * viewer, a replay, compare). `always` shows it without hover or focus (the last step); `openPort` is the output whose
   * picker is open.
   */
  addStep?: {
    label: (output: StepCardOutput) => string;
    always: boolean;
    openPort?: string | null;
    onOpen: (portId: string, button: HTMLButtonElement) => void;
  };
  /** Draws a port; defaults to a plain dot. */
  renderPort?: (port: StepCardPort) => ReactNode;
  /** The card's own handlers and labels (click, keys, aria-label); the card adds its rename keys first. */
  rootProps?: HTMLAttributes<HTMLDivElement>;
}

const RUN: Record<StepRunStatus, { status: Status; word: string }> = {
  queued: { status: "neutral", word: STEP_CARD_COPY.run.queued },
  running: { status: "info", word: STEP_CARD_COPY.run.running },
  succeeded: { status: "ok", word: STEP_CARD_COPY.run.succeeded },
  failed: { status: "danger", word: STEP_CARD_COPY.run.failed },
  skipped: { status: "neutral", word: STEP_CARD_COPY.run.skipped },
};

const REVIEW: Record<StepReviewMark, { status: Status; word: string }> = {
  added: { status: "ok", word: STEP_CARD_COPY.review.added },
  changed: { status: "warn", word: STEP_CARD_COPY.review.changed },
  removed: { status: "danger", word: STEP_CARD_COPY.review.removed },
};

/** Where port `index` of `count` sits along the card's edge, as a percentage of its width. */
function portOffset(index: number, count: number): string {
  return `${Math.round(((index + 1) / (count + 1)) * 1000) / 10}%`;
}

const PORT_CLASS = "size-3 rounded-full bg-surface-1 ring-1 ring-border-4";
const PORT_LIT_CLASS = "size-3 rounded-full bg-surface-3 ring-1 ring-platinum";

function DefaultPort({ port }: { port: StepCardPort }) {
  return (
    <span
      aria-hidden="true"
      style={port.style}
      className={cn("absolute -translate-x-1/2", port.side === "input" ? "-top-1.5" : "-bottom-1.5", port.className)}
    />
  );
}

/** The inline name field: Enter or leaving it saves a changed name, Esc cancels. */
function NameField({ name, onDone }: { name: string; onDone: (next: string | null) => void }) {
  const [value, setValue] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (next: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(next);
  };
  return (
    <input
      ref={ref}
      aria-label={STEP_CARD_COPY.nameField}
      maxLength={120}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          finish(value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(null);
        }
      }}
      onBlur={() => finish(value)}
      className={cn("nodrag h-control-height-dense w-full min-w-0 rounded elev-sunk px-2 type-label text-text-primary", FOCUS_RING)}
    />
  );
}

export function StepCard({
  stepId,
  kind,
  icon: IconComponent,
  name,
  summary,
  inputs,
  outputs,
  run,
  issue,
  review = null,
  author,
  pinned = false,
  highlighted = false,
  selected = false,
  multiSelected = false,
  reducedMotion = false,
  onRename,
  addStep,
  renderPort,
  rootProps,
}: StepCardProps) {
  const [editing, setEditing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const canRename = Boolean(onRename) && review !== "removed";
  useEffect(() => {
    if (!canRename) setEditing(false);
  }, [canRename]);

  const status = run ? RUN[run.status] : issue ? { status: "warn" as Status, word: STEP_CARD_COPY.issue } : null;
  const port = (p: StepCardPort) => (renderPort ? renderPort(p) : <DefaultPort key={`${p.side}-${p.id}`} port={p} />);
  const portClass = selected ? PORT_LIT_CLASS : PORT_CLASS;

  const finishRename = (next: string | null) => {
    setEditing(false);
    const trimmed = next?.trim() ?? "";
    if (trimmed && trimmed !== name) onRename?.(trimmed);
    // Back on the card, so the keyboard keeps its place.
    requestAnimationFrame(() => rootRef.current?.focus());
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && e.key === "F2" && canRename) {
      e.preventDefault();
      e.stopPropagation();
      setEditing(true);
      return;
    }
    rootProps?.onKeyDown?.(e);
  };

  return (
    <div
      {...rootProps}
      ref={rootRef}
      tabIndex={0}
      role="group"
      aria-roledescription="step"
      data-testid={`canvas-node-${stepId}`}
      data-node-id={stepId}
      data-selected={selected ? "true" : "false"}
      data-multi-selected={multiSelected ? "true" : "false"}
      data-highlighted={highlighted ? "true" : "false"}
      data-review={review ?? undefined}
      onKeyDown={onKeyDown}
      onDoubleClick={(e) => {
        rootProps?.onDoubleClick?.(e);
        if (canRename && (e.target as HTMLElement).closest("[data-slot='step-name']")) setEditing(true);
      }}
      className={cn(
        "group/step relative w-60 rounded-md px-3 pt-2.5 pb-3 select-none",
        selected ? "elev-lit" : "elev-2",
        !selected && multiSelected && "ring-2 ring-border-4",
        !selected && !multiSelected && "hover:brightness-125",
        HOVER_MOTION,
        FOCUS_RING,
      )}
    >
      {selected ? <span aria-hidden="true" data-slot="light-pool" className="pointer-events-none absolute -inset-x-36 -inset-y-24 -z-10 light-pool" /> : null}
      {inputs.map((id, index) => port({ side: "input", id, style: { left: portOffset(index, inputs.length) }, className: portClass }))}

      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate type-micro text-text-muted">{kind}</span>
        {review ? (
          <span data-testid={`diff-badge-${review}-${stepId}`} className="inline-flex shrink-0 items-center gap-1.5 type-micro text-text-secondary">
            <StatusDot status={REVIEW[review].status} />
            {REVIEW[review].word}
          </span>
        ) : null}
        {pinned ? (
          <span data-testid={`node-pinned-badge-${stepId}`} className="inline-flex shrink-0 items-center gap-1 type-micro text-text-secondary">
            <PushPinIcon size={12} aria-hidden="true" />
            {STEP_CARD_COPY.pinned}
          </span>
        ) : null}
      </div>

      <div className="mt-2 flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded ring-1",
            selected ? "bg-surface-4 text-text-primary ring-border-4" : "raised text-text-secondary ring-border-2",
          )}
        >
          <IconComponent size={14} />
        </span>
        {editing ? (
          <NameField name={name} onDone={finishRename} />
        ) : (
          <span
            data-slot="step-name"
            title={canRename ? STEP_CARD_COPY.renameHint(name) : name}
            className={cn("min-w-0 flex-1 truncate type-label text-text-primary", review === "removed" && "line-through")}
          >
            {name}
          </span>
        )}
        {status && !editing ? (
          <span
            data-testid={`node-telemetry-badge-${stepId}`}
            data-status={run ? run.status : "issue"}
            data-reduced-motion={reducedMotion ? "true" : "false"}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 type-micro text-text-secondary",
              run?.status === "running" && !reducedMotion && "motion-safe:animate-pulse",
            )}
          >
            <StatusDot status={status.status} />
            {status.word}
            {run?.status === "succeeded" && run.durationMs !== undefined ? (
              <span className="type-mono text-text-muted tabular-nums">{STEP_CARD_COPY.duration(run.durationMs)}</span>
            ) : null}
          </span>
        ) : null}
      </div>

      {summary ? <div className="mt-2 truncate rounded-xs elev-sunk px-2 py-1 type-mono text-text-secondary">{summary}</div> : null}

      {run?.mark ? (
        <div data-testid={`node-test-mark-${stepId}`} data-mark={run.mark} className="mt-1.5 flex min-w-0">
          <Tag status={MARK[run.mark].status}>{MARK[run.mark].word}</Tag>
        </div>
      ) : null}

      {run?.status === "failed" && run.detail ? (
        <div data-testid={`node-telemetry-error-${stepId}`} title={run.detail} className="mt-1.5 truncate type-micro text-status-danger">
          {run.detail}
        </div>
      ) : !run && issue ? (
        <div data-testid={`inline-issue-badge-${stepId}`} title={issue} className="mt-1.5 line-clamp-2 type-micro text-status-warn">
          {issue}
        </div>
      ) : null}

      {author ? (
        <div data-testid={`node-author-badge-${stepId}`} className="mt-1.5 flex min-w-0 items-center gap-1 type-micro text-text-secondary">
          {author.agent ? (
            <RobotIcon size={12} aria-hidden="true" className="shrink-0 text-status-info" />
          ) : (
            <UserIcon size={12} aria-hidden="true" className="shrink-0" />
          )}
          <span className="truncate">{author.label}</span>
        </div>
      ) : null}

      {outputs.map((output, index) => port({ side: "output", id: output.id, style: { left: portOffset(index, outputs.length) }, className: portClass }))}
      {outputs.map((output, index) =>
        output.label ? (
          <span
            key={`label-${output.id}`}
            data-testid={`step-output-label-${stepId}-${output.id}`}
            style={{ left: portOffset(index, outputs.length) }}
            className="pointer-events-none absolute top-full mt-2.5 -translate-x-1/2 rounded-full bg-surface-1 px-1.5 type-micro whitespace-nowrap text-text-secondary ring-1 ring-border-2"
          >
            {output.label}
          </span>
        ) : null,
      )}
      {addStep
        ? outputs.map((output, index) => (
            <AddStepButton
              key={`add-${output.id}`}
              label={addStep.label(output)}
              always={addStep.always}
              open={addStep.openPort === output.id}
              onOpen={(button) => addStep.onOpen(output.id, button)}
              testId={`step-add-${stepId}-${output.id}`}
              style={{ left: portOffset(index, outputs.length) }}
              className={cn("absolute top-full -translate-x-1/2", output.label ? "mt-9" : "mt-3")}
            />
          ))
        : null}
    </div>
  );
}
