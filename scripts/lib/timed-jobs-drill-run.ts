// `--blueprint timed-jobs`: the timed jobs of deployed apps, run by Cloudflare's own Cron Trigger (story 14.54).
//
// One project. Preview is a new app: its jobs start with its first deploy and nobody is asked. Production is an app from before
// the story: it gets preview's build with the line `scheduled.skipsMissedSlots = true;` taken out, in Studio's own database, so
// the deploy leaves its jobs off, and its rows are made months old. Then Studio deploys the current build to it.
//
// Cron takes minutes, so the drill is two commands. The first deploys, watches for a few minutes and leaves everything there,
// with Studio's own database in the state folder. `--resume` goes on from there and removes everything. A step that fails
// removes everything too, and `--teardown` does it by hand.
//
// A schedule calls the app's own address, and must reach it (story 14.15: the app has `global_fetch_strictly_public`). No email leaves (the sign-in code is read from the app's outbox), no payment, no model.
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectSecrets } from "../../apps/studio-api/src/project-signing.ts";
import type { StudioDeployOptions } from "../../apps/studio-api/src/index.ts";
import { SKIPS_MISSED_SLOTS } from "../../packages/assembler/src/schedules.ts";
import {
  STUDIO_TEST_NAME_POLICY,
  createRedactor,
  findSecrets,
  findUnledgered,
  openLedger,
  studioTestProject,
} from "../../packages/deploy/src/provisioner/index.ts";
import type { LedgerStore } from "../../packages/deploy/src/provisioner/index.ts";
import { KEY_HEADER } from "../../packages/deploy/src/worker/gate.ts";
import { nodeTailSocket, openWorkerTail, signInByEmailCode } from "./auth-profile-drill.ts";
import type { TailSocket, WorkerTail } from "./auth-profile-drill.ts";
import { createCookieClient } from "./cookie-client.ts";
import { analyticsRuns, summary, tailedRequests, tailedRuns } from "./cron-runs.ts";
import type { CronRun } from "./cron-runs.ts";
import { interruptibleRun } from "./interruptible-run.ts";
import { LiveProofRefusal, connectStudioOwner, openGuardedStudio, resourceKey, teardownAndVerify } from "./live-studio.ts";
import type { CallLine, TeardownRecord } from "./live-studio.ts";
import { redactWorkersDevText } from "./redact-subdomain.ts";
import { failedAnswer } from "./upgrade-drill-run.ts";
import { writeLiveEvidence } from "./write-live-evidence.ts";

export const TIMED_JOBS_RESULT_FILE = "studio-timed-jobs-result.json";
const TIMED_JOBS_CALLS_FILE = "studio-timed-jobs-calls.json";
/** The app answers it without a session, so a slot that reached the app is told apart from one that did not. */
export const TARGET_PATH = "/api/auth/sign-out";
const JOBS = ["subscription-plans/plan-credits", "cron-alarms/due-schedules", "app/run-retention"];
const HOW_IT_WAS_MADE_OLD =
  "In Studio's own database the line `scheduled.skipsMissedSlots = true;` was removed from the build that preview runs (builds.files_json and bundle_code), and that build was promoted: Production had no deploy before, so nothing was asked and Studio recorded no timed jobs. The Worker's wrapper is today's, which leaves such jobs off. A Worker from before the story had a wrapper without a scheduled handler, which comes to the same.";

type EnvName = "preview" | "production";
type Row = Record<string, unknown>;

export interface TimedJobsDeps {
  stateDir: string;
  resume: boolean;
  credentials: { token: string; accountId: string };
  rootSecret: string;
  cloudflareFetch: (request: Request) => Promise<Response>;
  workerFetch: (request: Request) => Promise<Response>;
  bundle: NonNullable<StudioDeployOptions["bundle"]>;
  kits?: StudioDeployOptions["kits"];
  ledgerStore: LedgerStore;
  foreignResources: ReadonlyArray<{ kind: string; name: string }>;
  randomHex: (bytes: number) => string;
  root: string;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  connectTail?: (url: string) => TailSocket;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  /** How long the first command may take before it stops watching. */
  watchUntilMs?: number;
}

/** What the first command leaves for the second, besides Studio's database. No secret value is in it. */
interface Saved {
  commandStartedAt: string;
  orgId: string;
  session: string;
  apps: Record<EnvName, App>;
  steps: Record<string, unknown>;
  calls: CallLine[];
}
interface App {
  workspace: string;
  schedule: string;
  /** From here on nothing but the app's own cron reads or writes its database. */
  readySince: string;
  /** production: the time of the slot it is overdue with. */
  overdue?: string;
}
export interface TimedJobsResult {
  commandStartedAt: string;
  finishedAt: string;
  completed: boolean;
  /** The first command is done, and the second has to follow. */
  paused: boolean;
  stoppedBecause: string | null;
  project: string;
  prefix: string;
  steps: Record<string, unknown>;
  teardown: TeardownRecord | null;
}

const MINUTE = 60_000;
const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;
const monthsAgo = (months: number, from: number) => {
  const at = new Date(from);
  at.setUTCDate(1); // a day every month has
  at.setUTCMonth(at.getUTCMonth() - months);
  return at.toISOString();
};

export async function runTimedJobsDrill(deps: TimedJobsDeps): Promise<TimedJobsResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollTimeoutMs = deps.pollTimeoutMs ?? 120_000;
  const pollIntervalMs = deps.pollIntervalMs ?? 3_000;
  const { token, accountId } = deps.credentials;
  const began = Date.now();
  const folder = join(deps.stateDir, "timed-jobs");
  const savedFile = join(folder, "saved.json");
  const saved = deps.resume && existsSync(savedFile) ? (JSON.parse(readFileSync(savedFile, "utf8")) as Saved) : null;
  if (deps.resume && !saved) throw new LiveProofRefusal("--resume: the state folder has no first step to go on from; nothing was sent");

  const ledger = openLedger(
    deps.ledgerStore,
    () => deps.randomHex(4),
    () => new Date(),
    STUDIO_TEST_NAME_POLICY,
    accountId,
  );
  const live = ledger.entries().filter((e) => e.status !== "removed");
  if (!saved && live.length > 0)
    throw new LiveProofRefusal(`the ledger lists ${live.length} resource(s) not yet removed: run with --resume or --teardown first`);
  if (saved && live.length === 0) throw new LiveProofRefusal("--resume: what the first step made is gone; start again without it");
  const project = studioTestProject(ledger.suffix);
  const ownPrefix = `px-${project}-`;

  const secrets: Record<string, string> = { token, accountId, rootSecret: deps.rootSecret, ...(saved ? { session: saved.session } : {}) };
  const hide = (text: string) => createRedactor(Object.values(secrets))(text);
  const say = (line: string) => (deps.log ?? console.log)(redactWorkersDevText(hide(line)));
  const must = (what: string, ok: boolean, detail: unknown) => {
    if (!ok) throw new LiveProofRefusal(`${what} failed: ${hide(JSON.stringify(detail)).slice(0, 1500)}`);
  };

  let phase = "preflight";
  const calls: CallLine[] = saved?.calls ?? [];
  const guarded = openGuardedStudio({
    credentials: deps.credentials,
    cloudflareFetch: deps.cloudflareFetch,
    workerFetch: deps.workerFetch,
    bundle: deps.bundle,
    ...(deps.kits ? { kits: deps.kits } : {}),
    rootSecret: deps.rootSecret,
    ownPrefix,
    ledger,
    calls,
    phase: () => phase,
    sleep,
    alsoHide: Object.values(secrets),
  });
  const { rest } = guarded;
  const steps: Record<string, unknown> = saved?.steps ?? {};
  const result: TimedJobsResult = {
    commandStartedAt: saved?.commandStartedAt ?? new Date(began).toISOString(),
    finishedAt: "",
    completed: false,
    paused: false,
    stoppedBecause: null,
    project,
    prefix: ownPrefix,
    steps,
    teardown: null,
  };

  const foreign = new Set(deps.foreignResources.map(resourceKey));
  if (deps.foreignResources.some((r) => r.name.startsWith(ownPrefix))) throw new LiveProofRefusal("a --foreign-ledger resource carries this run's own prefix");
  const unledgered = (await findUnledgered(rest, ledger, STUDIO_TEST_NAME_POLICY)).filter((u) => !foreign.has(resourceKey(u)));
  if (unledgered.length > 0)
    throw new LiveProofRefusal(
      `the account holds px-tangebricks-test-* resources this ledger does not list (${unledgered.map(resourceKey).join(", ")}); nothing was created`,
    );

  if (!saved) {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
  }
  // Studio's own keys come from its root secret, so none of them is in the folder with its database.
  const { studio, call } = guarded.boot({
    files: {
      studioDbPath: join(folder, "studio.sqlite"),
      projectDbPath: (name) => join(folder, `project-${name.replace(/[^\w-]/g, "_")}.sqlite`),
      key: (name) => createHmac("sha256", deps.rootSecret).update(`timed-jobs:${ledger.suffix}:${name}`).digest("hex"),
    },
  });
  const db = studio.env.STUDIO_DB;
  const tails: WorkerTail[] = [];
  const databaseId = new Map<EnvName, string>();
  /** Statements on an environment's own database, over Cloudflare's API. */
  const sql = async (envName: EnvName, ...statements: string[]): Promise<Row[][]> => {
    const name = `${ownPrefix}${envName}-db`;
    if (!databaseId.has(envName)) {
      const found = (await rest.listDatabases(name)).find((d) => d.name === name);
      if (!found) throw new LiveProofRefusal(`the database ${name} was not found`);
      databaseId.set(envName, found.uuid);
    }
    return (
      await rest.queryDatabase(
        databaseId.get(envName)!,
        statements.map((text) => ({ sql: text })),
      )
    ).map((r) => r.results ?? []);
  };
  const tail = async (envName: EnvName) => {
    const opened = await openWorkerTail({
      cloudflareFetch: guarded.guardedFetch,
      accountId,
      token,
      scriptName: `${ownPrefix}${envName}`,
      connect: deps.connectTail ?? nodeTailSocket,
    });
    tails.push(opened);
    return opened;
  };
  /** What the app's own tables say its jobs did. */
  const observed = async (envName: EnvName, app: App) => {
    const [clock, schedule, history, ledgerRows] = await sql(
      envName,
      "SELECT last_run_at, payload_json FROM px_schedules WHERE id = 'px:clock'",
      `SELECT next_run_at FROM cron_schedules WHERE id = ${quoted(app.schedule)}`,
      `SELECT scheduled_time, actual_start_time, status, response_summary FROM cron_history WHERE schedule_id = ${quoted(app.schedule)} ORDER BY scheduled_time`,
      `SELECT idempotency_key, amount_milli, created_at FROM credit_ledger WHERE workspace_id = ${quoted(app.workspace)} ORDER BY created_at, idempotency_key`,
    );
    const slots = history!.map((h) => String(h.scheduled_time));
    return {
      clock: clock![0]
        ? { at: String(clock![0].last_run_at), firesFrom: (JSON.parse(String(clock![0].payload_json)) as { firesFrom?: unknown }).firesFrom }
        : null,
      nextSlot: String(schedule![0]?.next_run_at),
      slots,
      slotsTwice: slots.length - new Set(slots).size,
      answers: [...new Set(history!.map((h) => `${String(h.status)}: ${String(h.response_summary).replace(/ \(id: .*\)$/, "")}`))],
      grants: ledgerRows!.map((g) => ({ key: String(g.idempotency_key), milli: Number(g.amount_milli) })),
    };
  };
  type Observed = Awaited<ReturnType<typeof observed>>;
  /** The app answered the calls of its own schedule. A lookup that failed once is not what this is about. */
  const reachedItself = (o: Observed) => o.answers.some((a) => a.startsWith("success: Called URL")) && !o.answers.some((a) => a.startsWith("failure: HTTP"));
  /** What the app answered to them, as the tail of its Worker shows it: the history keeps only that it was an answer of 2xx. */
  const answersOf = (t: WorkerTail) => tailedRequests(t.events, TARGET_PATH);
  const grantsOf = (o: Observed, period: number) => o.grants.filter((g) => g.key === `plan-credits:free:${period}`).length;
  /** Each slot once, and no minute left out between the first and the last. */
  const slotsInOrder = (o: Observed, stepMinutes: number) =>
    o.slotsTwice === 0 && o.slots.every((slot, i) => i === 0 || Date.parse(slot) - Date.parse(o.slots[i - 1]!) === stepMinutes * MINUTE);

  try {
    const session = { token: saved?.session ?? "", orgId: saved?.orgId ?? "" };
    const post = (path: string, body: unknown = {}) => call("POST", `/api/projects/${project}${path}`, body, session.token, session.orgId);
    const deploy = (envName: EnvName, body: object = {}) => post(`/environments/${envName}/${envName === "preview" ? "deploy" : "promote"}`, body);
    const planned = async (envName: EnvName) =>
      (await post(`/environments/${envName}/plan`)).body.timedJobs as { confirm?: boolean; jobs?: Array<{ id: string }> } | undefined;
    const recordedJobs = async (envName: EnvName) =>
      (
        await db
          .prepare("SELECT json_extract(deployed_state_json, '$.timedJobs') AS jobs FROM project_environments WHERE project_id = ? AND env_name = ?")
          .bind(project, envName)
          .first<{ jobs: string | null }>()
      )?.jobs ?? null;
    const deployed = (what: string, answer: Awaited<ReturnType<typeof deploy>>) => {
      must(what, answer.status === 200 && answer.body.ok === true, { status: answer.status, error: answer.body.error });
      return new URL(String((answer.body.deployment as { url?: string } | undefined)?.url)).origin;
    };

    if (!saved) {
      // ---- the first command
      phase = "connect";
      const owner = await connectStudioOwner({
        call,
        suffix: ledger.suffix,
        project,
        token,
        accountId,
        randomHex: deps.randomHex,
        name: "Tangebricks Timed Jobs",
        must,
      });
      Object.assign(session, { token: owner.session, orgId: owner.orgId });
      secrets.session = owner.session;
      const signing = (await projectSecrets(studio.env, project, owner.orgId))!;
      Object.assign(secrets, { accessKeyPreview: await signing.accessKey("preview"), accessKeyProduction: await signing.accessKey("production") });
      Object.assign(secrets, { controlPlaneSecret: signing.controlPlane, webhookSecret: signing.webhook });

      phase = "blueprint";
      const bricks: Array<[string, object]> = [
        ["multi-workspace", {}],
        ["core-auth", {}],
        ["omnichannel-outbound", {}],
        ["credit-wallet", {}],
        ["subscription-plans", { planCredits: "free:100" }],
        ["cron-alarms", {}],
      ];
      const ops = [
        ...bricks.map(([brickId, config], i) => ({ opId: `op_brick_${i}`, type: "enable_brick", brickId, config })),
        { opId: "op_identity", type: "set_identity", identity: "core-auth" },
      ];
      const applied = await post("/ops", { summary: "Live drill of timed jobs (story 14.54)", ops });
      must("the app's blueprint", applied.status === 200, { status: applied.status, error: applied.body.error });

      /** A person with a workspace on the free plan (its first credits come with this read) and a schedule. */
      const use = async (envName: EnvName, origin: string, cron: string) => {
        const client = createCookieClient(deps.workerFetch, origin);
        const accessKey = await signing.accessKey(envName);
        const signed = await signInByEmailCode({
          workerFetch: deps.workerFetch,
          origin,
          accessKey,
          keyHeader: KEY_HEADER,
          sleep,
          pollTimeoutMs,
          pollIntervalMs,
          client,
          email: `drill-${deps.randomHex(4)}@tangebricks.test`,
          name: "Timed Jobs Drill",
        });
        for (const [name, value] of client.jar) secrets[`cookie_${envName}_${name}`] = value;
        must(`signing up on ${envName}`, signed.signIn.status === 200, { ...failedAnswer(signed.signIn), ...signed.diagnostics });
        const made = await client.request("POST", "/api/workspaces", { name: "Drill" });
        const workspace = String((made.json.workspace as { id?: string } | undefined)?.id ?? made.json.id ?? "");
        must(`a workspace on ${envName}`, made.status === 201 && workspace !== "", failedAnswer(made));
        const inWorkspace = { "x-workspace-id": workspace };
        const plan = await client.request("GET", "/api/subscriptions/current", undefined, inWorkspace);
        must(`the free plan on ${envName}`, plan.status === 200, failedAnswer(plan));
        const saved = await client.request(
          "POST",
          "/api/schedules",
          { cronExpression: cron, targetUrl: `${origin}${TARGET_PATH}`, catchUp: "all" },
          inWorkspace,
        );
        const schedule = String((saved.json.schedule as { id?: string } | undefined)?.id ?? "");
        must(`a schedule on ${envName}`, saved.status === 201 && schedule !== "", failedAnswer(saved));
        return { workspace, schedule };
      };

      phase = "fresh-deploy";
      const freshPlan = await planned("preview");
      must(
        "a new app's plan lists its timed jobs and asks nothing",
        freshPlan?.confirm === false && JOBS.every((id) => freshPlan.jobs?.some((j) => j.id === id)),
        freshPlan,
      );
      const previewOrigin = deployed("the first deploy to preview, with no confirmation", await deploy("preview"));
      const previewTail = await tail("preview");
      const preview: App = { ...(await use("preview", previewOrigin, "* * * * *")), readySince: "" };
      // Its plan began before the first of last month, so credits of a period it did not have yet are due.
      const [, period] = await sql(
        "preview",
        `UPDATE sub_subscriptions SET created_at = ${quoted(monthsAgo(1, began))} WHERE workspace_id = ${quoted(preview.workspace)}`,
        "SELECT credits_granted_period FROM sub_subscriptions",
      );
      must("the plan's first credits came when it was read", Number(period![0]?.credits_granted_period) === 0, period);
      preview.readySince = new Date().toISOString();
      say("1t. preview: a new app, deployed with nothing asked; its schedule is due each minute, its plan has credits due");

      phase = "older-build";
      const [row] = (
        await db
          .prepare(
            "SELECT b.build_hash, b.files_json, b.bundle_code FROM builds b JOIN project_environments e ON e.build_hash = b.build_hash AND e.project_id = b.project_id WHERE b.project_id = ? AND e.env_name = 'preview'",
          )
          .bind(project)
          .all<{ build_hash: string; files_json: string; bundle_code: string }>()
      ).results;
      must("the build has the mark", row!.files_json.includes(SKIPS_MISSED_SLOTS), {});
      await db
        .prepare("UPDATE builds SET files_json = ?, bundle_code = ? WHERE project_id = ? AND build_hash = ?")
        .bind(row!.files_json.replaceAll(SKIPS_MISSED_SLOTS, ""), row!.bundle_code.replaceAll(SKIPS_MISSED_SLOTS, ""), project, row!.build_hash)
        .run();
      const productionOrigin = deployed("production gets the build from before the story", await deploy("production"));
      must("Studio has no timed jobs on record for production", (await recordedJobs("production")) === null, {});
      const productionTail = await tail("production");
      const overdue = monthsAgo(5, began).replace(/T.*/, "T09:00:00.000Z");
      const production: App = { ...(await use("production", productionOrigin, "*/2 * * * *")), readySince: "", overdue };
      await sql(
        "production",
        `UPDATE sub_subscriptions SET created_at = ${quoted(monthsAgo(5, began))} WHERE workspace_id = ${quoted(production.workspace)}`,
        `UPDATE cron_schedules SET next_run_at = ${quoted(overdue)} WHERE id = ${quoted(production.schedule)}`,
        `UPDATE px_schedules SET next_run_at = ${quoted(overdue)} WHERE id = ${quoted(production.schedule)}`,
      );
      production.readySince = new Date().toISOString();
      steps.olderBuild = { how: HOW_IT_WAS_MADE_OLD, overdueSince: overdue, askedAnything: false, timedJobsOnRecord: null };
      say(`2t. production: a build whose jobs are left off, a schedule overdue since ${overdue.slice(0, 10)}, a plan of five months ago`);

      phase = "watch";
      const until = began + (deps.watchUntilMs ?? 7 * MINUTE);
      const enough = () => tailedRuns(previewTail.events).length >= 4 && Date.now() - Date.parse(production.readySince) >= 3.5 * MINUTE;
      while (Date.now() < until && !enough()) await sleep(Math.min(15_000, MINUTE));
      steps.firstWatch = {
        preview: { ...(await observed("preview", preview)), tail: tailedRuns(previewTail.events) },
        production: { ...(await observed("production", production)), tail: tailedRuns(productionTail.events) },
        until: new Date().toISOString(),
      };
      say(
        `3t. watched until now: ${tailedRuns(previewTail.events).length} cron runs of preview and ${tailedRuns(productionTail.events).length} of production in the tail`,
      );

      const next: Saved = {
        commandStartedAt: result.commandStartedAt,
        orgId: session.orgId,
        session: session.token,
        apps: { preview, production },
        steps,
        calls,
      };
      const text = JSON.stringify(next, null, 1);
      // The session is Studio's own, for a database that is deleted with this file.
      const hits = findSecrets(text, Object.fromEntries(Object.entries(secrets).filter(([name]) => name !== "session")));
      must("the saved step holds no secret", hits.length === 0, hits);
      writeFileSync(savedFile, text);
      result.paused = true;
      result.completed = true;
    } else {
      // ---- the second command
      const { preview, production } = saved.apps;
      phase = "tails";
      const [previewTail, productionTail] = await Promise.all([tail("preview"), tail("production")]);
      // Cloudflare's own word that the trigger fires on production while its jobs are left off.
      for (const from = Date.now(); Date.now() - from < 2.5 * MINUTE && tailedRuns(productionTail.events).length === 0;) await sleep(15_000);
      phase = "fresh-check";
      let fresh = await observed("preview", preview);
      for (const from = Date.now(); Date.now() - from < 4 * MINUTE && fresh.slots.length < 3; fresh = await observed("preview", preview)) await sleep(30_000);
      const minutes = Math.floor((Date.now() - Date.parse(preview.readySince)) / MINUTE);
      steps.freshApp = { askedAnything: false, minutes, ...fresh };
      must(
        "real cron runs happened on preview, each slot ran once and none was left out",
        fresh.clock !== null && fresh.slots.length >= 3 && slotsInOrder(fresh, 1),
        fresh,
      );
      must("the schedule's calls reached the app at its own address", reachedItself(fresh), fresh.answers);
      must(
        "the plan's credits of this period were added exactly once",
        grantsOf(fresh, 0) === 1 && grantsOf(fresh, 1) === 1 && fresh.grants.length === 2,
        fresh.grants,
      );
      say(`4t. preview after ${minutes} minutes: ${fresh.slots.length} slots, each once; this period's credits once; ${fresh.answers.join(" | ")}`);
      // The app marks its clock once an hour. An hour is made to pass for it.
      const hourAgo = new Date(Date.now() - 61 * MINUTE).toISOString();
      await sql("preview", `UPDATE px_schedules SET last_run_at = ${quoted(hourAgo)} WHERE id = 'px:clock'`);

      phase = "silent-check";
      const silent = await observed("production", production);
      const silentMinutes = Math.floor((Date.now() - Date.parse(production.readySince)) / MINUTE);
      steps.whileOld = { minutes: silentMinutes, ...silent };
      must(
        `nothing ran in ${silentMinutes} minutes on production`,
        silentMinutes >= 3 && silent.clock === null && silent.slots.length === 0 && silent.nextSlot === production.overdue && silent.grants.length === 1,
        silent,
      );
      Object.assign(steps.whileOld as object, { tail: tailedRuns(productionTail.events) });
      say(`5t. production after ${silentMinutes} minutes with the older build: nothing ran`);

      phase = "current-build";
      const grace = { opId: "op_grace", type: "configure_brick", brickId: "subscription-plans", config: { planCredits: "free:100", pastDueGraceDays: 4 } };
      const changed = await post("/ops", { summary: "Any change that makes a new build", ops: [grace] });
      must("a change of the app", changed.status === 200, { status: changed.status, error: changed.body.error });
      deployed("the next deploy to preview, whose jobs run already, asks nothing", await deploy("preview"));

      phase = "refused";
      const refused = await deploy("production");
      const error = refused.body.error as { code?: string; requiredTimedJobs?: string[] } | undefined;
      const writes = calls.filter((c) => c.phase === "refused" && c.write).length;
      steps.refused = { status: refused.status, code: error?.code, requiredTimedJobs: error?.requiredTimedJobs, writes };
      must(
        "production is refused until its timed jobs are confirmed, and nothing is uploaded",
        refused.status === 422 &&
          error?.code === "TIMED_JOBS_CONFIRMATION_REQUIRED" &&
          writes === 0 &&
          JOBS.every((id) => error.requiredTimedJobs?.includes(id)),
        steps.refused,
      );
      say(`6t. production: refused with ${error!.code}, ${writes} writes; asked for ${error!.requiredTimedJobs!.join(", ")}`);

      phase = "confirmed";
      const confirmedAt = new Date().toISOString();
      deployed("production deploys once the jobs are confirmed", await deploy("production", { confirmTimedJobs: error!.requiredTimedJobs }));
      const uploadedAt = Date.now();
      const runs = () => tailedRuns(productionTail.events).filter((r) => r.outcome !== "exception" && Date.parse(r.at) > uploadedAt - MINUTE).length;
      const until = Date.now() + 6 * MINUTE;
      phase = "after-upgrade";
      while (Date.now() < until && runs() < 4) await sleep(15_000);
      const after = await observed("production", production);
      const runs5 = grantsOf(after, 5);
      steps.upgraded = { confirmedAt, ...after, tail: tailedRuns(productionTail.events), targetCalls: answersOf(productionTail) };
      must("the jobs of production run now", after.clock !== null, after);
      const wokeAt = Date.parse(after.clock!.at) - 2 * MINUTE;
      must(
        "the overdue slot was not made up for",
        after.slots.every((slot) => Date.parse(slot) >= wokeAt),
        after,
      );
      must("the next slots ran, each once", after.slots.length >= 1 && slotsInOrder(after, 2), after);
      must(
        "one period of plan credits was added, and none for the months before",
        runs5 === 1 && grantsOf(after, 0) === 1 && after.grants.length === 2,
        after.grants,
      );
      must("the schedule's calls reached production at its own address", reachedItself(after), after.answers);
      say(`7t. production after the upgrade: ${after.slots.length} slots from ${after.slots[0]} on, none made up for; one period of credits`);

      const later = await observed("preview", preview);
      steps.freshAppLater = { ...later, tail: tailedRuns(previewTail.events), targetCalls: answersOf(previewTail) };
      must(
        "preview's clock moved, and still each slot once and one grant",
        Date.parse(later.clock!.at) > Date.parse(hourAgo) && slotsInOrder(later, 1) && later.grants.length === 2,
        later,
      );

      phase = "analytics";
      /** At which second of the minute a trigger fires, when the two don't share it. */
      const seconds = [previewTail, productionTail].map((t) => tailedRuns(t.events).map((e) => new Date(e.at).getUTCSeconds())[0]);
      const read = (envName: EnvName, since: string) =>
        analyticsRuns({
          fetch: deps.cloudflareFetch,
          token,
          accountId,
          script: `${ownPrefix}${envName}`,
          second: seconds[0] === seconds[1] ? undefined : seconds[envName === "preview" ? 0 : 1],
          databaseId: databaseId.get(envName)!,
          since,
        });
      try {
        const both = () => Promise.all([read("preview", preview.readySince), read("production", production.readySince)]);
        let [ofPreview, ofProduction] = await both();
        for (
          const from = Date.now();
          Date.now() - from < 1.5 * MINUTE && ofPreview.length + ofProduction.length === 0;
          [ofPreview, ofProduction] = await both()
        )
          await sleep(15_000);
        /** Whether a schedule was run in that minute: such a run makes a call, a quiet one only looks. */
        const withSlot = (runs: CronRun[], o: Observed) => runs.map((r) => ({ ...r, slot: o.slots.some((slot) => slot.slice(0, 16) === r.at.slice(0, 16)) }));
        const cpu = (runs: ReturnType<typeof withSlot>) => ({
          withASlot: summary(runs.filter((r) => r.slot)).cpuMs,
          quiet: summary(runs.filter((r) => !r.slot)).cpuMs,
        });
        const older = (r: CronRun) => Date.parse(r.at) < Date.parse(confirmedAt) - MINUTE;
        steps.atCloudflare = {
          note: "Queries are all of the database in that minute. The drill's own are in the minutes when it read or wrote it.",
          preview: { ...summary(ofPreview), each: ofPreview },
          productionBefore: { ...summary(ofProduction.filter(older)), each: ofProduction.filter(older) },
          productionAfter: {
            ...summary(ofProduction.filter((r) => !older(r))),
            each: withSlot(
              ofProduction.filter((r) => !older(r)),
              after,
            ),
          },
          cpuMs: cpu([
            ...withSlot(ofPreview, later),
            ...withSlot(
              ofProduction.filter((r) => !older(r)),
              after,
            ),
          ]),
        };
        say(`8t. at Cloudflare: preview ${JSON.stringify(summary(ofPreview))}`);
      } catch (cause) {
        steps.atCloudflare = { notRead: hide(cause instanceof Error ? cause.message : String(cause)) };
      }
      result.completed = true;
    }
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message.slice(0, 200)})` : "";
    result.stoppedBecause = redactWorkersDevText(hide(`${error instanceof Error ? error.message : String(error)}${cause} in phase ${phase}`));
    say(`stopped: ${result.stoppedBecause}`);
  } finally {
    if (result.stoppedBecause) steps.tailWhenStopped = tails.map((t) => tailedRuns(t.events));
    await Promise.all(tails.map((t) => t.close()));
    if (!result.paused) {
      phase = "teardown";
      try {
        result.teardown = await teardownAndVerify(rest, ledger, foreign);
        const { removed, alreadyGone, leftBehind } = result.teardown;
        if (leftBehind.length > 0) {
          result.completed = false;
          result.stoppedBecause ??= `teardown left ${leftBehind.length} resource(s) behind`;
        }
        say(`teardown: ${removed.length} removed, ${alreadyGone.length} already gone, ${leftBehind.length} left behind`);
      } catch (error) {
        result.completed = false;
        result.stoppedBecause = `${result.stoppedBecause ?? ""} teardown failed: ${hide(error instanceof Error ? error.message : String(error))} (run again with --teardown)`;
        say(result.stoppedBecause);
      }
    }
    studio.close();
  }
  result.finishedAt = new Date().toISOString();
  if (result.paused) return result;
  rmSync(folder, { recursive: true, force: true });
  writeLiveEvidence({
    result,
    extra: { blueprint: "timed-jobs" },
    calls,
    resultFile: TIMED_JOBS_RESULT_FILE,
    callsFile: TIMED_JOBS_CALLS_FILE,
    secrets,
    root: deps.root,
    say,
  });
  return result;
}

/** The command: Ctrl+C removes everything too. */
export async function runTimedJobsCommand(p: TimedJobsDeps & { onSignals: (teardown: () => Promise<unknown>) => () => void }): Promise<number> {
  const run = interruptibleRun({ credentials: p.credentials, cloudflareFetch: p.cloudflareFetch, ledgerStore: p.ledgerStore });
  const stopListening = p.onSignals(() => run.interrupt(console.error));
  try {
    const result = await runTimedJobsDrill({ ...p, cloudflareFetch: run.cloudflareFetch, ledgerStore: run.ledgerStore });
    if (result.paused)
      console.log(
        "timed jobs drill: the first step is done and the apps are still deployed. A new Cron Trigger can take 15 minutes to begin (https://developers.cloudflare.com/workers/configuration/cron-triggers/): go on with --resume in ten.",
      );
    else console.log(result.completed ? "timed jobs drill: PASSED" : `timed jobs drill: FAILED (${result.stoppedBecause})`);
    return result.completed ? 0 : 1;
  } finally {
    await run.endOfInterruptedRun();
    stopListening();
  }
}
