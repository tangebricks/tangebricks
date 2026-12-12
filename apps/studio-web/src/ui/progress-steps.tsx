import { CheckCircleIcon, CircleDashedIcon, CopyIcon, WrenchIcon, XCircleIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "./button.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { ExternalLink } from "./link.tsx";
import { StatusDot, Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";

// Progress steps (component-specs 21: "Try your app", deploys): a vertical list of steps, each waiting, running, done or
// failed, with one sentence in plain words on what is happening and the elapsed time in tabular numbers. A failed step
// says what happened (its sentence), why, and offers a fix action. On success the app's URL shows with a sample
// request to copy. No spinner (spinners are for buttons): a running step's dot pulses, and stops under reduced motion.

type StepState = "waiting" | "running" | "done" | "failed";

interface StepBase {
  id: string;
  /** The step's name ("Build your app"). */
  title: string;
  /** One sentence on what is happening, in plain words. On a failed step: what happened. */
  sentence: string;
  /** Time spent on the step so far, in ms. */
  elapsedMs?: number;
}

/** A step; a failed one must say why and offer a fix. */
export type ProgressStep = StepBase &
  (
    | { state: "waiting" | "running" | "done" }
    | {
        state: "failed";
        /** Why it failed ("The Stripe key was rejected."). */
        why: string;
        /** The action that fixes it ("Update the Stripe key"). */
        fix: { label: string; onClick: () => void; disabledReason?: string | null };
        /** The raw code, collapsed under "Details" (AD-10: never shown on its own). */
        details?: string;
      }
  );

export interface ProgressStepsProps {
  /** What the steps are for, for screen readers ("Deploy to preview"). */
  label: string;
  steps: ProgressStep[];
  /**
   * Shown on success: the app's URL and a request to try it with. `lead` replaces "Your app is live at" before the URL;
   * `extra` follows the copy button (such as a way to run the request).
   */
  result?: { url: string; sampleRequest: string; lead?: string; extra?: ReactNode };
  /** Layout classes only. */
  className?: string;
}

const WORD: Record<StepState, { word: string; status: Status }> = {
  waiting: { word: "Waiting", status: "neutral" },
  running: { word: "Running", status: "info" },
  done: { word: "Done", status: "ok" },
  failed: { word: "Failed", status: "danger" },
};

/** Elapsed time as m:ss, or h:mm:ss from an hour. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

function StepIcon({ state }: { state: StepState }) {
  if (state === "done") return <CheckCircleIcon size={20} aria-hidden="true" className="shrink-0 text-status-ok" />;
  if (state === "failed") return <XCircleIcon size={20} aria-hidden="true" className="shrink-0 text-status-danger" />;
  if (state === "running") {
    return (
      <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center motion-safe:animate-pulse">
        <StatusDot status="info" />
      </span>
    );
  }
  return <CircleDashedIcon size={20} aria-hidden="true" className="shrink-0 text-text-muted" />;
}

function SampleRequest({ url, sampleRequest, lead = "Your app is live at", extra }: NonNullable<ProgressStepsProps["result"]>) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const reset = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (reset.current && clearTimeout(reset.current)), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sampleRequest);
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
    if (reset.current) clearTimeout(reset.current);
    reset.current = setTimeout(() => setCopied("idle"), 4000);
  };
  return (
    <div data-slot="progress-result" className="flex min-w-0 flex-col gap-3 rounded-md elev-sunk p-3">
      <p className="type-body text-text-primary">
        {lead} <ExternalLink href={url}>{url}</ExternalLink>
      </p>
      <div className="flex min-w-0 flex-col gap-2">
        <p className="type-caption text-text-secondary">Try it with this request:</p>
        <pre data-slot="sample-request" className="type-mono break-all whitespace-pre-wrap text-text-primary">
          {sampleRequest}
        </pre>
      </div>
      <div className="flex items-center gap-3">
        <Button size="dense" icon={CopyIcon} onClick={() => void copy()}>
          Copy request
        </Button>
        <span role="status" className="type-caption text-text-secondary">
          {copied === "copied" ? "Copied." : copied === "failed" ? "Select the request and press Ctrl+C to copy it." : ""}
        </span>
      </div>
      {extra}
    </div>
  );
}

export function ProgressSteps({ label, steps, result, className }: ProgressStepsProps) {
  const allDone = steps.length > 0 && steps.every((step) => step.state === "done");
  return (
    <div data-slot="progress-steps" className={cn("flex min-w-0 flex-col gap-4", className)}>
      <ol aria-label={label} className="flex min-w-0 flex-col gap-4">
        {steps.map((step) => {
          const { word, status } = WORD[step.state];
          return (
            <li key={step.id} data-state={step.state} aria-current={step.state === "running" ? "step" : undefined} className="flex min-w-0 gap-3">
              <StepIcon state={step.state} />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 items-center gap-3">
                  <span className={cn("min-w-0 truncate type-label", step.state === "waiting" ? "text-text-secondary" : "text-text-primary")}>
                    {step.title}
                  </span>
                  <Tag status={status}>{word}</Tag>
                  {step.elapsedMs !== undefined && step.state !== "waiting" ? (
                    <span data-slot="elapsed" className="ml-auto shrink-0 type-mono text-text-secondary tabular-nums">
                      <span className="sr-only">Elapsed </span>
                      {formatElapsed(step.elapsedMs)}
                    </span>
                  ) : null}
                </div>
                <p className="type-body text-text-secondary">{step.sentence}</p>
                {step.state === "failed" ? (
                  <div data-slot="progress-failure" className="mt-1 flex min-w-0 flex-col items-start gap-2">
                    <p className="type-body text-text-primary">{step.why}</p>
                    <Button
                      size="dense"
                      icon={WrenchIcon}
                      onClick={step.fix.onClick}
                      disabled={Boolean(step.fix.disabledReason)}
                      disabledReason={step.fix.disabledReason ?? ""}
                    >
                      {step.fix.label}
                    </Button>
                    {step.details ? (
                      <details data-slot="progress-details" className="min-w-0 type-caption text-text-secondary">
                        <summary className={cn("w-fit cursor-pointer rounded-xs select-none hover:text-text-primary", HOVER_MOTION, FOCUS_RING)}>
                          Details
                        </summary>
                        <code className="mt-2 block rounded elev-sunk px-2 py-1 type-mono break-all text-text-secondary">{step.details}</code>
                      </details>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {result && allDone ? <SampleRequest {...result} /> : null}
    </div>
  );
}
