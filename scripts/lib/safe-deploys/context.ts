// What the steps of the safe-deploys drill share: Studio's routes, the app as its user sees it, and the real tables.
import type { StudioApiEnv } from "../../../apps/studio-api/src/index.ts";
import { projectSecrets } from "../../../apps/studio-api/src/project-signing.ts";
import { COLUMNS_QUERY } from "../../../packages/assembler/src/readyz-entities.ts";
import { KEY_HEADER } from "../../../packages/deploy/src/worker/gate.ts";
import { signInByEmailCode } from "../auth-profile-drill.ts";
import { createCookieClient } from "../cookie-client.ts";
import type { CallLine, StudioCall } from "../live-studio.ts";
import { failedAnswer } from "../upgrade-drill-run.ts";
import type { AppFetch } from "./app-fetch.ts";
import type { D1Usage } from "./d1-usage.ts";

export type EnvName = "preview" | "production";
export type Row = Record<string, unknown>;
type Answer = Awaited<ReturnType<StudioCall>>;

export interface SafeDeploysParams {
  call: StudioCall;
  /** Studio's own settings: the step that replaces its keys changes them, as an operator would. */
  studioEnv: StudioApiEnv;
  session: string;
  orgId: string;
  project: string;
  steps: Record<string, unknown>;
  secrets: Record<string, string>;
  say: (line: string) => void;
  must: (what: string, ok: boolean, detail: unknown) => void;
  setPhase: (phase: string) => void;
  calls: CallLine[];
  app: AppFetch;
  d1: D1Usage;
  randomHex: (bytes: number) => string;
  sleep: (ms: number) => Promise<void>;
  pollTimeoutMs: number;
  pollIntervalMs: number;
  /** One SELECT on an environment's real database, over Cloudflare's API. */
  select: (envName: EnvName, sql: string) => Promise<Row[]>;
  readGeneratedSecret: () => Promise<string | null>;
}

export interface Field {
  name: string;
  type: string;
  required?: boolean;
  relation?: string;
  values?: string[];
  currencies?: string[];
  maxLength?: number;
  max?: number;
}
export const TABLE = "ent_notes";
export const TITLE: Field = { name: "title", type: "text", required: true };
export const AMOUNT: Field = { name: "amount", type: "number" };
export const TOTAL: Field = { name: "total", type: "number" };
/** One of each type whose column carries a check of its own, and a plain text. */
export const ADDED: Field[] = [
  { name: "body", type: "text" },
  { name: "due", type: "date" },
  { name: "story", type: "longtext" },
  { name: "client", type: "relation", relation: "clients" },
];

/** Every rule here gets wider in the drill (rule-steps.ts), on tables that have rows by then. */
const ORDERS: Field[] = [
  { name: "ref", type: "text", required: true },
  { name: "state", type: "enum", values: ["open"] },
  { name: "code", type: "text", maxLength: 5 },
  { name: "fee", type: "money", currencies: ["INR"] },
];
/** The table with many rows. */
export const VISITS: Field[] = [TITLE, { name: "state", type: "enum", values: ["open"] }];

export function safeDeploysOps(): Array<Record<string, unknown>> {
  return [
    ...["multi-workspace", "core-auth", "omnichannel-outbound", "dynamic-entities"].map((brickId, i) => ({
      opId: `op_brick_${i}`,
      type: "enable_brick",
      brickId,
      config: {},
    })),
    { opId: "op_identity", type: "set_identity", identity: "core-auth" },
    { opId: "op_clients", type: "add_entity", entity: { name: "clients", workspaceScoped: true, fields: [{ name: "name", type: "text", required: true }] } },
    { opId: "op_orders", type: "add_entity", entity: { name: "orders", workspaceScoped: true, fields: ORDERS } },
    { opId: "op_visits", type: "add_entity", entity: { name: "visits", workspaceScoped: true, fields: VISITS } },
    { opId: "op_notes", type: "add_entity", entity: { name: "notes", workspaceScoped: true, fields: [TITLE, AMOUNT] } },
  ];
}

const errorCode = (answer: Answer): string | null => (answer.body.error as { code?: string } | undefined)?.code ?? null;
const requiredNames = (answer: Answer): string[] => (answer.body.error as { requiredMigrationNames?: string[] } | undefined)?.requiredMigrationNames ?? [];

/** A person signed in to the app in one environment, with a workspace of their own. */
export interface AppUser {
  notes: (fields: Row) => Promise<string>;
  save: (entity: string, fields: Row) => Promise<string>;
  /** One try, for what the app may refuse. */
  attempt: (entity: string, fields: Row) => Promise<number>;
  clients: (name: string) => Promise<string>;
  /** The notes as the app gives them. */
  list: () => Promise<Row[]>;
  /** Whether the session still opens the app. */
  signedIn: () => Promise<boolean>;
}

export function createDrill(p: SafeDeploysParams) {
  const { must } = p;
  let phase = "";
  let opCount = 0;
  const setPhase = (next: string) => {
    phase = next;
    p.setPhase(next);
  };
  const post = (path: string, body: unknown) => p.call("POST", `/api/projects/${p.project}${path}`, body, p.session, p.orgId);
  const environment = (envName: EnvName, rest: string, body: unknown = {}) => post(`/environments/${envName}/${rest}`, body);
  /** Writes to Cloudflare in the phase that runs now. */
  const writes = () => p.calls.filter((c) => c.phase === phase && c.write);
  const restores = () => p.calls.filter((c) => c.phase === phase && /\/time_travel\/restore/.test(c.path)).length;
  const until = async (done: () => Promise<boolean>): Promise<boolean> => {
    for (const started = Date.now(); ; await p.sleep(p.pollIntervalMs)) {
      if (await done()) return true;
      if (Date.now() - started >= p.pollTimeoutMs) return false;
    }
  };
  const originOf = new Map<EnvName, string>();
  const accessKey = async (envName: EnvName) => (await projectSecrets(p.studioEnv, p.project, p.orgId))!.accessKey(envName);

  const change = async (what: string, ops: Array<Record<string, unknown>>) => {
    const answer = await post("/ops", { summary: what, ops: ops.map((op) => ({ opId: `op_drill_${(opCount += 1)}`, ...op })) });
    must(what, answer.status === 200, { status: answer.status, error: answer.body.error });
  };
  const setFields = (what: string, name: string, fields: Field[]) => change(what, [{ type: "update_entity", entity: { name, workspaceScoped: true, fields } }]);
  const setNotes = (what: string, ...fields: Field[]) => setFields(what, "notes", fields);

  const deploy = (envName: EnvName, body: object = {}) => environment(envName, envName === "preview" ? "deploy" : "promote", body);
  /** A deploy that has to work; gives its id, to roll back to. */
  const deployed = async (what: string, envName: EnvName, body: object = {}) => {
    const answer = await deploy(envName, body);
    must(what, answer.status === 200 && answer.body.ok === true, { status: answer.status, error: answer.body.error });
    await isReady(envName, what);
    return { id: String(answer.body.deployId), action: String(answer.body.action), body: answer.body };
  };
  /** A request that has to be refused, with nothing written to Cloudflare. */
  const refused = (what: string, answer: Answer, code: string, status: number) => {
    const seen = { status: answer.status, code: errorCode(answer), names: requiredNames(answer), writes: writes().length };
    must(what, seen.status === status && seen.code === code && seen.writes === 0, { ...seen, error: answer.body.error });
    return seen;
  };
  /** A deploy that deletes data: refused until each migration is confirmed by name, and nothing is written before. */
  const asksThenDeploys = async (what: string, envName: EnvName, names: RegExp, name: string) => {
    setPhase(`${name}-asks`);
    const asked = refused(`${what} asks first`, await deploy(envName), "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED", 422);
    must(`${what} names what it deletes`, asked.names.length === 1 && names.test(asked.names[0]!), asked);
    setPhase(name);
    const done = await deployed(what, envName, { confirmDestructive: true, confirmedMigrationNames: asked.names });
    return { asked, id: done.id };
  };

  const rows = (envName: EnvName, table = TABLE) => p.select(envName, `SELECT * FROM ${table} ORDER BY created_at, id`);
  const columns = async (envName: EnvName): Promise<string[]> => {
    const [table] = await p.select(envName, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${TABLE}'`);
    return [...String(table?.sql ?? "").matchAll(/(?:^|[(,])\s*"(\w+)"\s+(?:TEXT|REAL|INTEGER)\b/gm)].map((m) => m[1]!);
  };
  const noteIn = async (envName: EnvName, title: string): Promise<Row | null> => (await rows(envName)).find((r) => r.title === title) ?? null;
  /** The rows that were there have the values they had, in every column that is still there. */
  const kept = (what: string, before: Row[], after: Row[], except: string[] = []) => {
    const lost = before.filter((old) => {
      const now = after.find((r) => r.id === old.id);
      return !now || Object.keys(old).some((c) => !except.includes(c) && now[c] !== old[c]);
    });
    must(`${what}: the rows keep their values`, before.length > 0 && lost.length === 0, { before: before.length, after: after.length, lost: lost.length });
    return before.length;
  };

  const signUp = async (envName: EnvName): Promise<AppUser> => {
    const origin = originOf.get(envName)!;
    const client = createCookieClient(p.app.fetch, origin);
    const key = await accessKey(envName);
    const signed = await signInByEmailCode({
      workerFetch: p.app.fetch,
      origin,
      accessKey: key,
      keyHeader: KEY_HEADER,
      sleep: p.sleep,
      pollTimeoutMs: p.pollTimeoutMs,
      pollIntervalMs: p.pollIntervalMs,
      client,
      email: `drill-${p.randomHex(4)}@tangebricks.test`,
      name: "Safe Deploys Drill",
    });
    if (signed.code) p.secrets[`drill_code_${envName}`] = signed.code;
    if (typeof signed.signIn.json.token === "string" && signed.signIn.json.token) p.secrets[`drill_token_${envName}`] = signed.signIn.json.token;
    for (const [name, value] of client.jar) p.secrets[`drill_cookie_${envName}_${name}`] = value;
    must(`signing up in the app on ${envName}`, signed.signIn.status === 200, { ...failedAnswer(signed.signIn), ...signed.diagnostics });
    const made = await client.request("POST", "/api/workspaces", { name: "Drill" });
    const workspaceId = String((made.json.workspace as { id?: string } | undefined)?.id ?? made.json.id ?? "");
    must(`making a workspace on ${envName}`, made.status === 201 && workspaceId !== "", failedAnswer(made));
    const inWorkspace = { "x-workspace-id": workspaceId };
    const create = async (entity: string, fields: Row): Promise<string> => {
      let answer = await client.request("POST", `/api/${entity}`, fields, inWorkspace);
      // Right after a deploy the older version may still answer for a moment: it refuses a field it does not know, and writes nothing.
      await until(async () => {
        if (answer.status === 400 || answer.status === 404) answer = await client.request("POST", `/api/${entity}`, fields, inWorkspace);
        return answer.status !== 400 && answer.status !== 404;
      });
      const id = (answer.json.item as { id?: string } | undefined)?.id;
      must(`the app on ${envName} saves a row of ${entity}`, answer.status === 201 && typeof id === "string", failedAnswer(answer));
      return id!;
    };
    return {
      notes: (fields) => create("notes", fields),
      save: create,
      attempt: async (entity, fields) => (await client.request("POST", `/api/${entity}`, fields, inWorkspace)).status,
      clients: (name) => create("clients", { name }),
      list: async () => ((await client.request("GET", "/api/notes", undefined, inWorkspace)).json.items as Row[] | undefined) ?? [],
      signedIn: async () => (await client.request("GET", "/api/auth/me")).status === 200,
    };
  };

  const noteOrigin = (envName: EnvName, url: unknown) => {
    must(`${envName} has an address`, typeof url === "string" && url.startsWith("https://"), {});
    originOf.set(envName, new URL(String(url)).origin);
  };
  /** What the app's readiness page answers to a request with this access key. */
  const ready = (envName: EnvName, key: string): Promise<{ status: number; checks?: unknown }> =>
    p.app
      .fetch(new Request(`${originOf.get(envName)}/readyz`, { redirect: "manual", headers: { [KEY_HEADER]: key } }))
      .then(async (r) => ({ status: r.status, checks: ((await r.json().catch(() => ({}))) as { checks?: unknown }).checks }))
      .catch(() => ({ status: 0 }));
  let readyChecks = 0;
  /** /readyz has to answer 200 after every deploy and rollback. It hides why a query failed, so then the drill sends that query itself. */
  const isReady = async (envName: EnvName, after: string) => {
    const key = await accessKey(envName);
    let answer: Awaited<ReturnType<typeof ready>> = { status: 0 };
    if (await until(async () => (answer = await ready(envName, key)).status === 200)) return void (readyChecks += 1);
    const query = await p.select(envName, COLUMNS_QUERY).then(
      (found) => `gives ${found.length} columns`,
      (error: unknown) => `fails: ${error instanceof Error ? error.message : String(error)}`,
    );
    must(`/readyz answers 200 on ${envName} after ${after}`, false, { ...answer, columnsQuery: query });
  };
  /** Deploys both environments again with nothing changed: no write may leave. */
  const nothingToDo = async (what: string, name: string) => {
    setPhase(name);
    const answers = await Promise.all([deploy("preview"), deploy("production")]);
    const seen = answers.map((a) => ({ status: a.status, action: a.body.action, calls: a.body.mutatingCallCount, error: a.body.error }));
    must(`${what}: nothing is written`, seen.every((a) => a.status === 200 && a.action === "noop" && a.calls === 0) && writes().length === 0, {
      seen,
      writes: writes(),
    });
    return { preview: "noop", production: "noop", writes: 0 };
  };

  return {
    p,
    must,
    say: p.say,
    setPhase,
    post,
    environment,
    writes,
    restores,
    until,
    accessKey,
    change,
    setNotes,
    deploy,
    deployed,
    refused,
    asksThenDeploys,
    rows,
    columns,
    noteIn,
    kept,
    signUp,
    noteOrigin,
    ready,
    isReady,
    readyChecks: () => readyChecks,
    setFields,
    nothingToDo,
  };
}
export type Drill = ReturnType<typeof createDrill>;
