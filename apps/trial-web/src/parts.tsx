import type { Step } from "./api.ts";
import { STEP_IDS, STEP_TEXT } from "./copy.ts";
import { Line, Out } from "./ui.tsx";

const DOCS = "https://github.com/tangebricks/tangebricks/blob/main/docs";
export const EMAIL_GUIDE = `${DOCS}/email.md`;

const seconds = (step: Step): string | null =>
  step.startedAt && step.finishedAt ? `${((Date.parse(step.finishedAt) - Date.parse(step.startedAt)) / 1000).toFixed(1)} s` : null;
const STATUS = { waiting: "waiting", running: "in progress", done: "done" } as const;

/** The backend's steps as it reports them. With no steps, what will happen. */
export function Steps({ steps }: { steps?: Step[] }) {
  return (
    <ol className="steps">
      {(steps ?? STEP_IDS.map((id): Step => ({ id, status: "waiting" }))).map((step, index) => (
        <li key={step.id} data-status={steps ? step.status : "plan"}>
          <span className="mark" aria-hidden="true">
            {step.status === "waiting" ? index + 1 : <Mark status={step.status} />}
          </span>
          <span className="step-text">{STEP_TEXT[step.id] ?? step.id}</span>
          {steps && <span className="step-state">{step.status === "running" ? "working" : step.status === "failed" ? "did not work" : seconds(step)}</span>}
          {steps && step.status !== "failed" && <span className="sr-only">: {STATUS[step.status]}</span>}
        </li>
      ))}
    </ol>
  );
}

function Mark({ status }: { status: Step["status"] }) {
  if (status === "running") return <span className="spinner" />;
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.75">
      <path d={status === "done" ? "M2 6.5 4.8 9 10 3.2" : "M3 3l6 6M9 3 3 9"} />
    </svg>
  );
}

export function CannotDo({ ai }: { ai?: boolean }) {
  return (
    <section className="aside-section cannot">
      <h2>What a trial cannot do</h2>
      <ul className="plain">
        <li>Send email. Your sign-in codes appear on this page instead.</li>
        <li>Run scheduled jobs.</li>
        <li>Store uploaded files.</li>
        <li>{ai === false ? "Give AI replies. Cloudflare did not allow them in this trial." : "Guarantee AI replies. They may stop at any time."}</li>
      </ul>
    </section>
  );
}

/** `tried`: there was a trial, whose contents do not come along. */
export function Locally({ title, tried }: { title?: string; tried?: boolean }) {
  return (
    <section className="aside-section">
      <h2>{title ?? (tried ? "Continue on your computer" : "Make one on your computer")}</h2>
      <p>
        Make this kind of app as a project you can change. You need <Out href="https://nodejs.org">Node.js</Out> 22.12 or later and a terminal (on Windows,
        Command Prompt).
        {tried && " It starts empty, without what you typed in the trial."}
      </p>
      <Line text="npm create @tangebricks@latest my-app" what="the command that makes an app" />
      <p>
        Then run <code>npm run dev</code> in its folder. The <Out href={`${DOCS}/quick-start.md`}>quick start</Out> explains the rest.
      </p>
    </section>
  );
}
