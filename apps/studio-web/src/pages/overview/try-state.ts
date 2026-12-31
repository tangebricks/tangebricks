import type { SandboxLastDeployPayload, SandboxLastDeployStepPayload } from "../../api.ts";
import { errorCopy } from "../../copy/errors.ts";

// Story 8.11: Try your app's page logic, kept pure so it is unit tested. Where the sandbox deploy stands (from the
// sandbox entry that 8.10's frames and read keep, plus this tab's own request), what each reported step says in plain
// words, how long things took (only measured times), and what a failure says and offers. Nothing here invents a step:
// the list is the steps the server reported, in its order.

/**
 * A running deploy that has not moved for this long reads as stopped (8.10 measured ~2.4 s for a first try). It is
 * measured on this computer's clock from when this tab last saw it move, so a clock that differs from the server's
 * neither stops a deploy early nor keeps a dead one running.
 */
export const STOPPED_AFTER_MS = 120_000;

type TryPhase = "starting" | "running" | "done" | "failed" | "refused" | "stopped";

/** This tab's latest Try your app request: still open, the error it ended with, and the deploy the cache showed before. */
export interface TryRequest {
  pending: boolean;
  error: unknown;
  /** The latest deploy's id when the request was sent (null when there was none); a newer one is this request's. */
  previousDeployId: string | null;
}

interface TryStep {
  id: string;
  title: string;
  sentence: string;
  state: "running" | "done" | "failed";
  elapsedMs?: number;
}

export interface TryView {
  phase: TryPhase;
  /** The reported steps, in order. Empty while starting and when the request was refused. */
  steps: TryStep[];
  /** The deploy's measured total, once it finished. */
  durationMs: number | null;
  /** The code the failure carried (a frame's or the request's), for the copy and Details. */
  errorCode: string | null;
  /** What the server said, for a refusal whose message tells more than the copy (a usage limit). */
  message?: string;
  /** The failed step's title, when a step failed. */
  failedStep: string | null;
}

/** A step's copy. With `serverSummary`, a finished step says the server's own sentence (it says what was found). */
const COPY: Record<string, { title: string; running: string; done: string; skipped: string; serverSummary?: true }> = {
  build: {
    title: "Build your app",
    running: "Studio turns your bricks, data tables and workflows into one app.",
    done: "Your app is built.",
    skipped: "Nothing changed since the last build, so Studio used it again.",
  },
  d1_database: {
    title: "Create the database",
    running: "Studio sets up a database for your app in the sandbox.",
    done: "The database is ready.",
    skipped: "The sandbox already has its database.",
  },
  d1_migrations: {
    title: "Set up the database",
    running: "Studio applies {name} to the database.",
    done: "Applied {name}.",
    skipped: "{name} was already applied.",
  },
  queues: {
    title: "Create the queues",
    running: "Studio sets up the queues your workflows use.",
    done: "The queues are ready.",
    skipped: "The queues were already there.",
  },
  worker_bundle: {
    title: "Start your app",
    running: "Studio uploads your app and starts it in the sandbox.",
    done: "Your app is running in the sandbox.",
    skipped: "Your app was already running this version.",
  },
  worker_secrets: {
    title: "Give your app its secrets",
    running: "Studio gives {name} to the app in the sandbox.",
    done: "The app has {name}.",
    skipped: "The app already had {name}.",
  },
  workflow_graphs: {
    title: "Load your workflows",
    running: "Studio loads your workflows into the app.",
    done: "Your workflows are loaded.",
    skipped: "Your workflows were already loaded.",
  },
  data_schema: {
    title: "Add your data tables",
    running: "Studio adds your app's data tables to the sandbox database.",
    done: "Your data tables are ready.",
    skipped: "Your app declares no data tables, so there was nothing to add.",
  },
  // Story 8.12: a template's sample rows, written on the sandbox's first deploy. Whether they were added, left alone
  // (your data comes first) or refused, the server's summary says which and why.
  sample_data: {
    title: "Add sample data",
    running: "Studio adds the template's sample rows to your app's data.",
    done: "The template's sample rows are in your app.",
    skipped: "No sample rows were added.",
    serverSummary: true,
  },
};

/** A step name Studio has no copy for, read as words ("cron_triggers" becomes "Cron triggers"). */
function words(stepName: string): string {
  const text = stepName.replace(/[_-]+/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "A step";
}

/** The step's title and its one sentence for where it stands. */
export function stepCopy(step: Pick<SandboxLastDeployStepPayload, "stepName" | "resourceName" | "status" | "summary">): { title: string; sentence: string } {
  const copy = COPY[step.stepName];
  const name = step.resourceName?.trim() ? step.resourceName.trim() : "the next change";
  if (!copy) {
    const title = words(step.stepName);
    if (step.status === "running") return { title, sentence: "Studio is running this step." };
    return { title, sentence: step.summary?.trim() ? step.summary.trim() : "This step is done." };
  }
  const fill = (text: string) => text.replace("{name}", name);
  if (step.status === "running") return { title: copy.title, sentence: fill(copy.running) };
  const summary = step.summary?.trim();
  if (copy.serverSummary && summary && (step.status === "skipped" || step.status === "succeeded")) return { title: copy.title, sentence: summary };
  if (step.status === "skipped") return { title: copy.title, sentence: fill(copy.skipped) };
  if (step.status === "failed") return { title: copy.title, sentence: `${copy.title} didn't finish.` };
  return { title: copy.title, sentence: fill(copy.done) };
}

const time = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

/** The latest moment the deploy reported anything: its start, or a step's start or finish. */
function lastActivity(deploy: SandboxLastDeployPayload): number | null {
  const moments = [deploy.startedAt, ...deploy.steps.flatMap((s) => [s.startedAt, s.finishedAt])].map(time).filter((t): t is number => t !== null);
  return moments.length > 0 ? Math.max(...moments) : null;
}

function toSteps(deploy: SandboxLastDeployPayload, now: number, phase: TryPhase): TryStep[] {
  // A running step's elapsed time is on this computer's clock: its server start moved by the measured clock offset.
  const offset = deploy.offsetMs ?? 0;
  return deploy.steps.map((step) => {
    const failed = step.status === "failed" || (phase !== "running" && step.status === "running");
    const state: TryStep["state"] = failed ? "failed" : step.status === "running" ? "running" : "done";
    const copy = stepCopy({ ...step, status: failed ? "failed" : step.status });
    const started = time(step.startedAt);
    const elapsedMs =
      state === "done"
        ? (step.durationMs ?? undefined)
        : state === "running" && started !== null
          ? Math.max(0, now - (started + offset))
          : started !== null && time(deploy.failedAt) !== null
            ? Math.max(0, (time(deploy.failedAt) as number) - started)
            : undefined;
    return { id: String(step.stepOrder), title: copy.title, sentence: copy.sentence, state, ...(elapsedMs !== undefined ? { elapsedMs } : {}) };
  });
}

/** The code a caught request error carries, if any. */
function codeOf(error: unknown): string | null {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && code.length > 0 ? code : null;
}

/**
 * Where Try your app stands. `deploy` is the latest recorded sandbox deploy (from the cache the frames patch), `request`
 * this tab's latest request (null when this tab sent none), `now` the display clock. Null when there is nothing to show.
 */
export function tryView(deploy: SandboxLastDeployPayload | null, request: TryRequest | null, now: number): TryView | null {
  const ours = deploy !== null && (request === null || request.previousDeployId === null || deploy.deployId > request.previousDeployId);
  const current = ours ? deploy : null;
  if (request?.pending && (!current || current.status === "running")) {
    const steps = current ? toSteps(current, now, "running") : [];
    return { phase: current && current.steps.length > 0 ? "running" : "starting", steps, durationMs: null, errorCode: null, failedStep: null };
  }
  if (request && request.error && !request.pending && (!current || current.status === "running")) {
    // The request ended in an error before (or without) the deploy reporting its end: a refusal, or a failure whose
    // frames did not arrive. With steps reported, the running one is the one that failed.
    const code = codeOf(request.error);
    if (!current || current.steps.length === 0) {
      const message = errorCopy(code).tellsMore ? (request.error as { message?: string }).message : undefined;
      return { phase: "refused", steps: [], durationMs: null, errorCode: code, failedStep: null, ...(message ? { message } : {}) };
    }
    const steps = toSteps(current, now, "failed");
    return { phase: "failed", steps, durationMs: null, errorCode: code, failedStep: steps.find((s) => s.state === "failed")?.title ?? null };
  }
  if (!deploy) return null;
  if (deploy.status === "succeeded") {
    return { phase: "done", steps: toSteps(deploy, now, "done"), durationMs: deploy.durationMs, errorCode: null, failedStep: null };
  }
  if (deploy.status === "failed") {
    const steps = toSteps(deploy, now, "failed");
    return { phase: "failed", steps, durationMs: null, errorCode: deploy.errorCode, failedStep: steps.find((s) => s.state === "failed")?.title ?? null };
  }
  const activity = lastActivity(deploy);
  const last = deploy.seenAt ?? (activity !== null ? activity + (deploy.offsetMs ?? 0) : null);
  if (last !== null && now - last > STOPPED_AFTER_MS) {
    return { phase: "stopped", steps: toSteps(deploy, now, "stopped"), durationMs: null, errorCode: null, failedStep: null };
  }
  return { phase: "running", steps: toSteps(deploy, now, "running"), durationMs: null, errorCode: null, failedStep: null };
}

/** A measured time in words: "0.4 seconds", "2.4 seconds", "1 minute 5 seconds". */
export function measured(ms: number): string {
  if (ms < 60_000) {
    const seconds = Math.round(ms / 100) / 10;
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}${seconds > 0 ? ` ${seconds} ${seconds === 1 ? "second" : "seconds"}` : ""}`;
}

/** The section's one line under its heading, for where the try stands. Times only when measured. */
export function tryLine(view: TryView, lastTryMs: number | null): string {
  switch (view.phase) {
    case "starting":
      return lastTryMs !== null ? `Starting the sandbox. Your last try took ${measured(lastTryMs)}.` : "Starting the sandbox.";
    case "running":
      return lastTryMs !== null
        ? `Studio is deploying your app to a free sandbox, step by step. Your last try took ${measured(lastTryMs)}.`
        : "Studio is deploying your app to a free sandbox, step by step.";
    case "done":
      return view.durationMs !== null ? `Your app is running in the sandbox. Done in ${measured(view.durationMs)}.` : "Your app is running in the sandbox.";
    case "failed":
      return "Your app isn't running in the sandbox yet.";
    case "refused":
      return "Studio couldn't start the sandbox.";
    case "stopped":
      return "Studio lost track of this try: the server stopped reporting its steps before it finished.";
  }
}

/** What the Overview's live region says about the try: its line, and the step running now. Empty with nothing to say. */
export function tryAnnouncement(view: TryView | null, lastTryMs: number | null): string {
  if (!view) return "";
  const line = tryLine(view, lastTryMs);
  const running = view.steps.find((s) => s.state === "running");
  return running ? `${line} Now: ${running.title}.` : line;
}

/** Whether the try is still moving (so the display clock ticks); a stopped, finished or failed try does not. */
export function tryIsLive(view: TryView | null): boolean {
  return view?.phase === "starting" || view?.phase === "running";
}

/** What a failure says (why) and what its fix button does: open Connections for a payment key, otherwise try again. */
export function failureCopy(code: string | null, message?: string): { why: string; fix: "connections" | "retry"; fixLabel: string; details: string | null } {
  const copy = errorCopy(code);
  const sentence = message ?? copy.sentence;
  const why = copy.fix ? `${sentence} ${copy.fix}` : sentence;
  if (code === "SANDBOX_LIVE_PAYMENTS_BLOCKED") return { why, fix: "connections", fixLabel: "Open Connections", details: code };
  return { why, fix: "retry", fixLabel: "Try again", details: code };
}
