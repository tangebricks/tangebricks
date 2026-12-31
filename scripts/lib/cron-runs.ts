// How Cloudflare says a Worker's Cron Trigger runs went. Its analytics have a row for each run (outcome and CPU time), and
// the queries of a D1 database by the minute. A tail also shows a run, and shows it within seconds.
import type { TailEvent } from "./auth-profile-drill.ts";

/** What a Worker on Workers Free gets for one run (https://developers.cloudflare.com/workers/platform/limits/). */
const FREE_CPU_MS = 10;
/** And from D1 (https://developers.cloudflare.com/d1/platform/limits/). */
const FREE_QUERIES = 50;

export interface CronRun {
  /** The minute it was for. */
  at: string;
  status: string;
  cpuMs: number;
  /** Queries of the app's database in that minute; null when Cloudflare has no row for it. Another reader's are in it too. */
  queries: number | null;
}

type Tail = TailEvent & { cpuTime?: number; event?: { cron?: string; scheduledTime?: number } };
const cronEvents = (events: TailEvent[]) => (events as Tail[]).filter((e) => typeof e.event?.cron === "string");

/** The cron runs a tail saw. */
export function tailedRuns(events: TailEvent[]) {
  return cronEvents(events).map((e) => ({
    at: `${new Date(e.event!.scheduledTime ?? 0).toISOString().slice(0, 19)}Z`,
    outcome: String(e.outcome ?? ""),
    cpuMs: typeof e.cpuTime === "number" ? e.cpuTime : null,
    errors: (e.exceptions ?? []).map((x) => String(x.message ?? "").slice(0, 200)),
  }));
}

/** The requests to `path` that a tail saw, with the answer. */
export const tailedRequests = (events: TailEvent[], path: string) =>
  events.flatMap(({ event, outcome }) => {
    const url = event?.request?.url;
    return url && new URL(url).pathname === path ? [{ method: event.request!.method, path, status: event.response?.status ?? null, outcome }] : [];
  });

const minute = (iso: string) => `${new Date(iso).toISOString().slice(0, 16)}Z`;

/**
 * Reads the analytics (they lag by a minute or more). It only reads: the queries are fixed here. For a new Worker they say
 * "__unknown__" instead of its name. A trigger fires at the same second of each minute, so `second`, which the tail shows,
 * tells whose such a run is. Runs of a Worker with another name are left out.
 */
export async function analyticsRuns(p: {
  fetch: (request: Request) => Promise<Response>;
  token: string;
  accountId: string;
  script: string;
  /** The second of the minute at which this Worker's trigger fires; undefined when it is not known. */
  second: number | undefined;
  databaseId: string;
  since: string;
}): Promise<CronRun[]> {
  const query = `query ($account: string!, $database: string!, $since: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    runs: workersInvocationsScheduled(limit: 500, filter: { datetime_geq: $since }) { scriptName status cpuTimeUs scheduledDatetime }
    database: d1AnalyticsAdaptiveGroups(limit: 200, filter: { databaseId: $database, datetimeMinute_geq: $since }) { sum { readQueries writeQueries } dimensions { datetimeMinute } }
  } }
}`;
  const answer = await p.fetch(
    new Request("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${p.token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { account: p.accountId, database: p.databaseId, since: p.since } }),
    }),
  );
  const body = (await answer.json().catch(() => null)) as {
    data?: {
      viewer?: {
        accounts?: Array<{
          runs: Array<{ scriptName: string; status: string; cpuTimeUs: number; scheduledDatetime: string }>;
          database: Array<{ sum: { readQueries: number; writeQueries: number }; dimensions: { datetimeMinute: string } }>;
        }>;
      };
    } | null;
    errors?: Array<{ message?: string }> | null;
  } | null;
  const found = body?.data?.viewer?.accounts?.[0];
  if (!found) throw new Error(`Cloudflare's analytics answered ${answer.status}: ${body?.errors?.[0]?.message ?? "no data"}`);
  const queries = new Map(found.database.map((d) => [minute(d.dimensions.datetimeMinute), d.sum.readQueries + d.sum.writeQueries]));
  const ofThis = (run: { scriptName: string; scheduledDatetime: string }) =>
    run.scriptName === p.script || (run.scriptName === "__unknown__" && new Date(run.scheduledDatetime).getUTCSeconds() === p.second);
  const runs = found.runs.filter(ofThis).sort((a, b) => a.scheduledDatetime.localeCompare(b.scheduledDatetime));
  return runs.map((run) => {
    const at = minute(run.scheduledDatetime);
    return { at, status: run.status, cpuMs: run.cpuTimeUs / 1000, queries: queries.get(at) ?? null };
  });
}

/** The runs in a few numbers. */
export function summary(runs: CronRun[]) {
  const cpu = runs.map((r) => r.cpuMs).sort((a, b) => a - b);
  const queries = runs.flatMap((r) => (r.queries === null ? [] : [r.queries]));
  const outcomes: Record<string, number> = {};
  for (const { status } of runs) outcomes[status] = (outcomes[status] ?? 0) + 1;
  return {
    runs: runs.length,
    outcomes,
    cpuMs: cpu.length > 0 ? { min: cpu[0]!, median: cpu[Math.floor(cpu.length / 2)]!, max: cpu.at(-1)! } : null,
    overFreeCpu: runs.filter((r) => r.cpuMs > FREE_CPU_MS).length,
    queriesInAMinute: queries.length > 0 ? { min: Math.min(...queries), max: Math.max(...queries) } : null,
    minutesOverFreeQueries: queries.filter((n) => n > FREE_QUERIES).length,
  };
}
