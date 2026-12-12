import { ArrowRightIcon, LinkBreakIcon } from "@phosphor-icons/react";
import { useEffect, useId, useRef } from "react";
import type { KeyboardEvent } from "react";
import { CONNECT_COPY } from "../../copy/canvas.ts";
import { Button } from "../button.tsx";
import { Dialog } from "../dialog.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "../lib/utils.ts";
import { RadioGroup } from "../radio-group.tsx";

// 'Connect to…' (EXPERIENCE.md Interaction Primitives: "Wiring has the 'Connect to…' dialog", WCAG 2.5.7; component-specs
// 17: "c" on a step opens it; story 9.10). The keyboard's way to wire steps, a dialog over the canvas: the step's output
// (a choice when it has several, such as an If's yes and no), then the steps that output can feed. A step that can't take
// the wire stays in the list, disabled, with the reason under its name. The wires already leaving the output are listed
// with Remove, the keyboard's way to remove a wire. The arrow keys move through the steps that can take it (the first is
// focused when it opens); Enter connects; Esc or Close closes it. Props only: the canvas works out the targets.

export interface ConnectTarget {
  /** The step's id; with `port`, the option's test id. */
  stepId: string;
  port: string;
  name: string;
  /** The input's name, when the step has more than one. */
  portLabel?: string;
  /** Why the wire can't go there; the option is disabled and says so. */
  reason?: string;
}

interface ConnectWire {
  edgeId: string;
  /** The step the wire goes to. */
  to: string;
}

export interface ConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The step the wire starts from. */
  stepName: string;
  /** The step's outputs; a choice shows when there are several. */
  outputs: Array<{ id: string; label: string }>;
  output: string;
  onOutputChange: (output: string) => void;
  targets: ConnectTarget[];
  wires: ConnectWire[];
  onConnect: (stepId: string, port: string) => void;
  /** Absent when wires can't be removed here (a viewer, a locked canvas). */
  onRemoveWire?: (edgeId: string) => void;
  /** What the last connect or Remove did, said inside the dialog: a confirmation (status) or a problem (alert). */
  notice?: ConnectNotice | null;
}

export interface ConnectNotice {
  tone: "status" | "alert";
  text: string;
}

export function ConnectDialog({
  open,
  onOpenChange,
  stepName,
  outputs,
  output,
  onOutputChange,
  targets,
  wires,
  onConnect,
  onRemoveWire,
  notice = null,
}: ConnectDialogProps) {
  const firstEnabled = useRef<HTMLButtonElement | null>(null);
  const close = useRef<HTMLButtonElement | null>(null);
  const firstIndex = targets.findIndex((t) => !t.reason);
  const ids = useId();
  // A removed wire's Remove button goes with it: focus moves on to the first step that can take the wire, else Close.
  const popup = useRef<HTMLDivElement | null>(null);
  const wireCount = useRef(wires.length);
  useEffect(() => {
    const fewer = wires.length < wireCount.current;
    wireCount.current = wires.length;
    if (!fewer) return;
    const active = document.activeElement;
    if (active && active !== document.body && popup.current?.contains(active)) return;
    (firstEnabled.current ?? close.current)?.focus();
  }, [wires.length]);
  const targetsHeading = `${ids}-targets`;
  const wiresHeading = `${ids}-wires`;

  const moveFocus = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const enabled = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-connect-compatible=true]"));
    if (enabled.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? enabled.length - 1
          : e.key === "ArrowDown"
            ? (at + 1) % enabled.length
            : (at - 1 + enabled.length) % enabled.length;
    enabled[next]?.focus();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={CONNECT_COPY.title(stepName)}
      description={CONNECT_COPY.body}
      initialFocus={firstIndex === -1 ? close : firstEnabled}
      footer={
        <Button ref={close} variant="secondary" data-testid="keyboard-connect-to-close" onClick={() => onOpenChange(false)}>
          {CONNECT_COPY.close}
        </Button>
      }
    >
      <div ref={popup} data-testid="keyboard-connect-to-menu" className="flex min-w-0 flex-col gap-4">
        {/* Always in the page, so a confirmation is read out when it lands; a problem is an alert. */}
        <p role="status" data-testid="connect-status" className={cn("type-body text-status-ok", notice?.tone === "status" ? "" : "sr-only")}>
          {notice?.tone === "status" ? notice.text : ""}
        </p>
        {notice?.tone === "alert" ? (
          <p role="alert" data-testid="connect-alert" className="type-body text-status-danger">
            {notice.text}
          </p>
        ) : null}
        {outputs.length > 1 ? (
          <RadioGroup
            label={CONNECT_COPY.outputs}
            orientation="horizontal"
            value={output}
            onValueChange={onOutputChange}
            options={outputs.map((o) => ({ value: o.id, label: o.label }))}
          />
        ) : null}
        <section aria-labelledby={targetsHeading} className="flex min-w-0 flex-col gap-2">
          <h3 id={targetsHeading} className="type-label text-text-primary">
            {CONNECT_COPY.targets}
          </h3>
          {targets.length === 0 ? (
            <p className="type-body text-text-secondary">{CONNECT_COPY.noTargets}</p>
          ) : (
            <ul
              aria-labelledby={targetsHeading}
              onKeyDown={moveFocus}
              className="flex max-h-inspector-min min-w-0 flex-col gap-1 overflow-y-auto rounded-md elev-sunk p-1"
            >
              {targets.map((target, index) => {
                const ok = !target.reason;
                const key = `${target.stepId}-${target.port}`;
                const reasonId = `${ids}-reason-${key}`;
                return (
                  <li key={key} className="flex min-w-0">
                    <button
                      type="button"
                      ref={index === firstIndex ? firstEnabled : undefined}
                      disabled={!ok}
                      aria-disabled={!ok}
                      aria-describedby={ok ? undefined : reasonId}
                      data-connect-compatible={ok ? "true" : "false"}
                      data-testid={`connect-to-option-${target.stepId}-${target.port}`}
                      onClick={ok ? () => onConnect(target.stepId, target.port) : undefined}
                      className={cn(
                        "flex w-full min-w-0 items-start gap-2 rounded px-2 py-1.5 text-left",
                        FOCUS_RING,
                        HOVER_MOTION,
                        ok ? "text-text-primary hover:bg-surface-3" : "cursor-not-allowed text-text-muted",
                      )}
                    >
                      <ArrowRightIcon size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-text-secondary" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate type-body">{CONNECT_COPY.target(target.name, target.portLabel)}</span>
                        {ok ? null : (
                          <span id={reasonId} data-testid={`connect-to-incompatible-reason-${key}`} className="type-caption text-text-secondary">
                            {target.reason}
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
        <section aria-labelledby={wiresHeading} className="flex min-w-0 flex-col gap-2">
          <h3 id={wiresHeading} className="type-label text-text-primary">
            {CONNECT_COPY.wires}
          </h3>
          {wires.length === 0 ? (
            <p className="type-body text-text-secondary">{CONNECT_COPY.noWires}</p>
          ) : (
            <ul aria-labelledby={wiresHeading} className="flex min-w-0 flex-col gap-1">
              {wires.map((wire) => (
                <li key={wire.edgeId} data-testid={`connect-wire-${wire.edgeId}`} className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate type-body text-text-primary">{wire.to}</span>
                  {onRemoveWire ? (
                    <Button
                      variant="ghost"
                      size="dense"
                      icon={LinkBreakIcon}
                      aria-label={CONNECT_COPY.removeWire(wire.to)}
                      data-testid={`connect-wire-remove-${wire.edgeId}`}
                      onClick={() => onRemoveWire(wire.edgeId)}
                    >
                      {CONNECT_COPY.remove}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Dialog>
  );
}
