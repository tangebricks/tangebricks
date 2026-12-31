import { useEffect, useRef, useState } from "react";
import type { TimedJobPayload, TimedJobsPlanPayload } from "../api.ts";
import { TIMED_JOBS_COPY as COPY } from "../copy/timed-jobs.ts";
import { Checkbox } from "../ui/checkbox.tsx";
import { SheetSection } from "../ui/sheet.tsx";

// Story 14.54: an app's timed jobs that have not run in an environment so far start only when a person said yes to the
// list. The plan of a deploy, a promotion or a rollback names them; where it can't know (an account that has the app's
// database already, a sandbox's move), the server refuses with the list, and the sheet asks then and sends the same again.

/** The jobs a refusal asks about; null when it was refused for something else. */
export function refusedTimedJobs(refusal: { code?: string | undefined; timedJobs?: TimedJobPayload[] | undefined } | null | undefined) {
  return refusal?.code === "TIMED_JOBS_CONFIRMATION_REQUIRED" && refusal.timedJobs?.length ? refusal.timedJobs : null;
}

const keyOf = (ids: readonly string[]) => [...ids].sort().join("|");

export interface TimedJobsQuestion {
  /** The jobs to say yes to; null when nothing is asked. */
  jobs: TimedJobPayload[] | null;
  confirmed: boolean;
  /** What stops the action until the box is ticked, or null. */
  reason: string | null;
  /** For the request: the yes as the box shows it now. */
  part: { confirmTimedJobs?: string[] };
  /** The last answer asked: the list takes the focus. */
  asked: TimedJobPayload[] | null;
  setConfirmed: (on: boolean) => void;
  /** The yes that a request sent from elsewhere carried, so the box says what was sent. */
  seed: (ids: readonly string[] | undefined) => void;
}

/** The question and its answer. A yes is for exactly these jobs: with another list the box is empty again. */
export function useTimedJobs(planned: TimedJobsPlanPayload | undefined, asked: TimedJobPayload[] | null): TimedJobsQuestion {
  const [remembered, setRemembered] = useState<TimedJobPayload[] | null>(null);
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  // Kept while the request runs again, and when it then fails for another reason.
  useEffect(() => {
    if (asked) setRemembered(asked);
  }, [asked]);
  const jobs = asked ?? (planned?.confirm ? planned.jobs : remembered);
  const key = jobs ? keyOf(jobs.map((j) => j.id)) : null;
  const confirmed = key !== null && confirmedFor === key;
  return {
    jobs,
    confirmed,
    reason: jobs && !confirmed ? COPY.reason : null,
    part: jobs && confirmed ? { confirmTimedJobs: jobs.map((j) => j.id) } : {},
    asked,
    setConfirmed: (on) => setConfirmedFor(on ? key : null),
    seed: (ids) => {
      if (ids?.length) setConfirmedFor(keyOf(ids));
    },
  };
}

export interface TimedJobsConfirmProps {
  question: TimedJobsQuestion;
  title: string;
  /** Where they start: an environment's name. */
  where: string;
  /** The Cron Triggers this environment uses, when the plan says so. */
  cronTriggers?: number;
  disabledReason?: string;
}

export function TimedJobsConfirm({ question, title, where, cronTriggers = 0, disabledReason }: TimedJobsConfirmProps) {
  const { jobs, asked, confirmed, setConfirmed } = question;
  const group = useRef<HTMLDivElement>(null);
  // The answer brought the list: the person who pressed the button is taken to it.
  useEffect(() => {
    if (!asked) return;
    group.current?.scrollIntoView?.({ block: "nearest" });
    group.current?.focus();
  }, [asked]);
  if (!jobs) return null;
  return (
    <SheetSection title={title}>
      <div
        ref={group}
        role="group"
        aria-label={title}
        tabIndex={-1}
        data-testid="timed-jobs-confirm"
        className="flex min-w-0 flex-col gap-3 rounded-md border border-status-warn elev-sunk px-4 py-3 outline-hidden"
      >
        <p className="type-body text-text-primary">{COPY.intro(where)}</p>
        <ul className="flex min-w-0 flex-col gap-2">
          {jobs.map((job) => (
            <li key={job.id} data-testid={`timed-job-${job.id}`}>
              <p className="type-body text-text-primary">{job.does}</p>
              <p className="type-caption break-words text-text-secondary">{job.id}</p>
            </li>
          ))}
        </ul>
        {cronTriggers > 0 ? <p className="type-caption text-text-secondary">{COPY.cronTriggers(cronTriggers)}</p> : null}
        <Checkbox
          testId="timed-jobs-confirm-checkbox"
          label={COPY.label(where)}
          checked={confirmed}
          onCheckedChange={setConfirmed}
          {...(disabledReason ? { disabledReason } : {})}
        />
      </div>
    </SheetSection>
  );
}
