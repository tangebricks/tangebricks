// Story 14.54: the timed jobs of an app. In an app that Studio deployed before that story they never ran, so the first version
// that runs them can add credits and send mail in an app people have used for months. That starts only when a person said yes
// to the list. An environment's state has `timedJobs` once its jobs run with a person's knowledge.
import { emittedJobs, hasSilentJobs } from "@tangebricks/assembler/schedules";
import type { PersistedDeployedState } from "./deployed-state.ts";
import { StudioDeployRefusal } from "./refusal.ts";

export interface TimedJob {
  id: string;
  /** What it does to real people and money, as the person who confirms reads it. */
  does: string;
}
export interface TimedJobsPlan {
  jobs: TimedJob[];
  /** `jobs` have not run in this environment before: the request must name them all in `confirmTimedJobs`. */
  confirm: boolean;
  /** Every job of the build, when only some of them are new here. */
  inBuild?: string[];
}

const DOES: Record<string, string> = {
  "subscription-plans/plan-credits":
    "Adds this period's credits, once, to workspaces on a free plan that has credits, and credits still owed for paid orders, however old. Periods that were missed are not made up for.",
  "subscription-plans/dunning-emails":
    "Emails the people who manage billing in a workspace whose renewal payment failed, and ends those plans once their extra days are over. Deletes payment notices older than 7 days that belong to no known subscription and no open checkout.",
  "subscription-plans/subscription-starts":
    "Asks your payment provider about subscription checkouts whose result never arrived. Links the completed ones, which can turn on the plan and add its credits, and closes the others. It charges nobody.",
  "cron-alarms/due-schedules":
    "Calls the web address or starts the workflow of each schedule saved in the app, at its next time. Times that were missed before now are not made up for.",
};
const CLEAN_UP: TimedJob = {
  id: "app/run-retention",
  does: "Deletes old workflow runs with their steps: by default those that ended more than 14 days ago, and those that never ended and have had no new step for 90 days.",
};

/** The jobs of a build, by what its files say. */
export function timedJobsOf(files: Record<string, string> | null | undefined): TimedJob[] {
  const jobs = emittedJobs(files?.["src/index.ts"]).map(({ brickId, id }) => {
    const job = `${brickId}/${id}`;
    return { id: job, does: DOES[job] ?? `Runs the timed job "${id}" of ${brickId}.` };
  });
  return jobs.length > 0 ? [...jobs, CLEAN_UP] : [];
}

interface Known {
  state: PersistedDeployedState;
  deployedRev: number | null | undefined;
  /** Of the account the deploy goes to, when what is on record is of another one. */
  databaseExists?: boolean | undefined;
  databaseNotRead?: true | undefined;
}

/** Nothing was ever deployed there, as far as Studio knows. The deploy looks at the account once more (refuseWokenDatabase). */
function isNew({ state, deployedRev, databaseExists, databaseNotRead }: Known): boolean {
  if (databaseNotRead) return false;
  if (databaseExists !== undefined) return !databaseExists;
  return deployedRev == null && !state.versionId && !state.deployedAt && !state.databaseId;
}

/** What a deploy's plan says of the jobs; nothing when the build has none. */
export function timedJobsPlan(files: Record<string, string> | null | undefined, known: Known): { timedJobs?: TimedJobsPlan } {
  const jobs = timedJobsOf(files);
  if (jobs.length === 0) return {};
  return { timedJobs: isNew(known) ? { jobs, confirm: false } : asking(jobs, known.state.timedJobs) };
}

/** Asks about the jobs that do not run here yet: a brick or a setting can bring more long after the first yes. */
function asking(jobs: TimedJob[], running: readonly string[] | undefined): TimedJobsPlan {
  const fresh = jobs.filter((j) => !running?.includes(j.id));
  if (fresh.length === 0) return { jobs, confirm: false };
  return { jobs: fresh, confirm: true, ...(fresh.length < jobs.length ? { inBuild: jobs.map((j) => j.id) } : {}) };
}

/** What a move to several environments asks, once: the jobs that are new in any of them. */
export function timedJobsOfAll(plans: ReadonlyArray<{ timedJobs?: TimedJobsPlan }>): { timedJobs?: TimedJobsPlan } {
  const asked = plans.flatMap((p) => (p.timedJobs?.confirm ? [p.timedJobs] : []));
  const first = asked[0] ?? plans.find((p) => p.timedJobs)?.timedJobs;
  if (!first || asked.length === 0) return first ? { timedJobs: first } : {};
  const jobs = [...new Map(asked.flatMap((p) => p.jobs).map((j) => [j.id, j])).values()];
  return { timedJobs: { jobs, confirm: true, inBuild: [...new Set(asked.flatMap((p) => p.inBuild ?? p.jobs.map((j) => j.id)))] } };
}

/** The same for a rollback: asked about each job that the version that is live does not run. */
export function rollbackTimedJobs(files: Record<string, string>, live: PersistedDeployedState, sameAccount: boolean): { timedJobs?: TimedJobsPlan } {
  const jobs = timedJobsOf(files);
  return jobs.length === 0 ? {} : { timedJobs: asking(jobs, sameAccount ? live.timedJobs : undefined) };
}

/**
 * What the new state says: a deploy that got this far has its yes. An environment that never got one is asked when jobs come,
 * and so is one that now runs a build whose jobs are left off (an older preview that was promoted).
 */
export function recordedTimedJobs(files: Record<string, string> | null | undefined, known: Known): { timedJobs?: string[] } {
  const jobs = timedJobsOf(files);
  if (jobs.length > 0) return { timedJobs: jobs.map((j) => j.id) };
  if (hasSilentJobs(files?.["src/index.ts"] ?? "")) return {};
  return known.state.timedJobs !== undefined || isNew(known) ? { timedJobs: [] } : {};
}

const isConfirmed = ({ jobs, inBuild }: TimedJobsPlan, confirmed: readonly string[] | undefined) => {
  const said = new Set(confirmed);
  const known = new Set(inBuild ?? jobs.map((j) => j.id));
  return jobs.every((j) => said.has(j.id)) && [...said].every((id) => known.has(id));
};

function needsYes(jobs: readonly TimedJob[], confirmed: readonly string[] | undefined): StudioDeployRefusal {
  const first = confirmed?.length
    ? "The timed jobs this would start are not the ones that were confirmed."
    : "This starts timed jobs of the app that, as far as Studio knows, have not run in this environment so far.";
  return new StudioDeployRefusal(
    "TIMED_JOBS_CONFIRMATION_REQUIRED",
    `${first} Nothing was deployed. Read what each one does, then confirm all of them by id in confirmTimedJobs: ${jobs.map((j) => `${j.id}: ${j.does}`).join(" ")}`,
    422,
    { requiredTimedJobs: jobs.map((j) => j.id), timedJobs: jobs },
  );
}

/** Throws unless every job that would start was confirmed, and nothing that the build does not have. */
export function requireTimedJobsConfirmed(plan: { timedJobs?: TimedJobsPlan }, confirmed: readonly string[] | undefined): void {
  if (plan.timedJobs?.confirm && !isConfirmed(plan.timedJobs, confirmed)) throw needsYes(plan.timedJobs.jobs, confirmed);
}

/** The answer to a request that lacks the yes, before anybody is asked for an approval; null when it may go on. */
export function timedJobsRefusal(plan: { timedJobs?: TimedJobsPlan }, confirmed: readonly string[] | undefined): Response | null {
  try {
    requireTimedJobsConfirmed(plan, confirmed);
    return null;
  } catch (error) {
    if (!(error instanceof StudioDeployRefusal)) throw error;
    return Response.json({ ok: false, error: { code: error.code, message: error.message, ...error.detail }, plan }, { status: error.status });
  }
}

/** Right before the first write: an environment that is new to Studio, but whose account has the app's database, is not new. */
export function refuseWokenDatabase(
  plan: { timedJobs?: TimedJobsPlan },
  state: PersistedDeployedState,
  live: object | null,
  confirmed: readonly string[] | undefined,
): void {
  if (live && plan.timedJobs && state.timedJobs === undefined) requireTimedJobsConfirmed({ timedJobs: { ...plan.timedJobs, confirm: true } }, confirmed);
}

/** For the fingerprint and the text of an approval: the jobs that start with it, in the words its owner reads. */
export function approvedTimedJobs(plan: { timedJobs?: TimedJobsPlan }, confirmed: readonly string[] | undefined): { timedJobs?: TimedJob[] } {
  return plan.timedJobs && (plan.timedJobs.confirm || confirmed?.length) ? { timedJobs: plan.timedJobs.jobs } : {};
}
