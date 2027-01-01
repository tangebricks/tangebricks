// Story 14.29: what a Studio run, rerun or Test Step gets from the project's stored connections. One place, so a run is never
// given more than Test Step: the project's own rows (its workspace's or the shared ones), never one saved for production, and
// every stored value redacted. A run also names the steps it may use a connection for: the ones the person was shown first.
import type { D1Like, D1Statement } from "@tangebricks/sdk";
import { ensureConnectionsTable } from "@tangebricks/runtime";
import { connectionKeyOf, openConnection, openConnectionForRun } from "./root-keys.ts";
import { collectSecretStringsFromValue, shareTelemetryTables } from "@tangebricks/telemetry";
import type { OAuthClientLookup } from "@tangebricks/runtime";
import type { StudioApiEnv } from "./blueprint-do.ts";
import type { HeldProject } from "./held-project.ts";
import { FOR_PRODUCTION_ONLY, livePaymentKeyIn, textsIn } from "./live-payment-check.ts";
import { fillKeyAddresses } from "./key-addresses.ts";
import { projectOAuthClients } from "./oauth-clients.ts";

const MAX_CONNECTION_STEPS = 1_000;

/**
 * The steps a run request lets use a stored connection (`connectionSteps`). None named: none may, and such a step says so. A
 * list that is not step ids is null, and the run is refused before anything runs.
 */
export function connectionStepsOf(body: Record<string, unknown>): ReadonlySet<string> | null {
  const named = body.connectionSteps;
  if (named === undefined || named === null) return new Set();
  if (!Array.isArray(named) || named.length > MAX_CONNECTION_STEPS) return null;
  return named.every((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 160) ? new Set(named) : null;
}

/** The steps the graph has among those a run may use a connection for, for its audit row. */
export const stepsInGraph = (steps: ReadonlySet<string>, graph: { nodes?: ReadonlyArray<{ id: string }> }): string[] =>
  (graph.nodes ?? []).map((n) => n.id).filter((id) => steps.has(id));

interface ListedWorkflow {
  nodes?: ReadonlyArray<{ id: string; type: string; data?: unknown }>;
  edges?: ReadonlyArray<{ source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }>;
}

/** What a run does with a workflow, as one text: its steps with their settings, and its wires, whatever their order. */
function whatRuns(workflow: ListedWorkflow): string {
  const sorted = (value: unknown) =>
    JSON.stringify(value, (_key, v: unknown) =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
    );
  const nodes = (workflow.nodes ?? []).map((n) => sorted([n.id, n.type, n.data ?? {}])).sort();
  const edges = (workflow.edges ?? []).map((e) => sorted([e.source, e.target, e.sourceHandle ?? "", e.targetHandle ?? ""])).sort();
  return JSON.stringify([nodes, edges]);
}

/**
 * The page sends the workflow whose steps it listed (`listedWorkflow`: nodes and edges). When the one that would run is
 * different, nothing runs: null when it is the same, or when the caller names none. It covers the workflow's steps and wires;
 * what they refer to (an app's definition, a connection) is read when the run starts, as Test Step reads it.
 */
export function changedSinceListed(body: Record<string, unknown>, workflow: ListedWorkflow): Response | null {
  const listed = body.listedWorkflow;
  if (listed === undefined || listed === null) return null;
  let same = false;
  try {
    same = whatRuns(listed as ListedWorkflow) === whatRuns(workflow);
  } catch {
    // Not a workflow: not the one that would run.
  }
  if (same) return null;
  return Response.json(
    {
      error: {
        code: "WORKFLOW_CHANGED_SINCE_LISTED",
        message: "The workflow is not the one whose steps were listed any more. Nothing was run. Load it again and look at the steps first.",
      },
    },
    { status: 409 },
  );
}

export const invalidConnectionSteps = () =>
  Response.json({ error: { code: "INVALID_REQUEST", message: "connectionSteps must be a list of step ids. Nothing was run." } }, { status: 400 });

/**
 * Connections saved before environments were checked can say "Production" with their run row still kept under preview. Their
 * saved environment wins: the row goes under production, where a run outside production does not use it.
 */
export async function correctProductionConnections(db: D1Like, project: string): Promise<void> {
  const scopeIn = (table: string) => `(SELECT s.env_scope FROM ${table} s WHERE s.project_id = px_connections.project_id AND s.ref = px_connections.ref)`;
  await db
    .prepare(
      `UPDATE px_connections SET env_name = 'production'
       WHERE project_id = ? AND env_name <> 'production'
         AND lower(trim(COALESCE(${scopeIn("studio_secret_vault")}, ${scopeIn("studio_connections_metadata")}, env_name), char(9, 10, 11, 12, 13, 32, 160))) = 'production'`,
    )
    .bind(project)
    .run();
}

/** Fields that describe a connection and are no secret: redacting them would blank ordinary words in a run's data. */
const DESCRIBING = new Set(["app", "authType", "provider", "workspaceId", "scopes"]);

const base64Of = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

/**
 * Names of fields that hold a short secret (a PIN, a pass); telemetry knows the `password`, `secret` and `token` ones. Not
 * `code` or `key`: a currency's code or a sort key is an ordinary word of a run.
 */
const SHORT_SECRET = /^(pin|otp|pass|pwd|passwd|passcode|passphrase|.*[-_](pin|otp|pass|pwd|passcode)|.*(Pin|Otp|Pass|Pwd|Passcode))$/;
/** A value that is no plain word: only these are looked for in capitals and in small letters too. */
const NOT_A_WORD = /\d|[a-z][A-Z]/;
/**
 * Whether a field's name is a secret value, or holds one of 8 characters or more that is no plain word: redaction hides values
 * and leaves names. A stored word such as "customer" inside the name `customer_id` is no secret there.
 */
export function secretInFieldName(value: unknown, secrets: ReadonlySet<string>): boolean {
  const telling = [...secrets].filter((secret) => secret.length >= 8);
  const within = telling.filter((secret) => NOT_A_WORD.test(secret));
  const walk = (current: unknown): boolean =>
    typeof current === "object" &&
    current !== null &&
    Object.entries(current).some(
      ([name, inner]) => (!Array.isArray(current) && (telling.includes(name) || within.some((s) => name.includes(s)))) || walk(inner),
    );
  return walk(value);
}

/** Above this many fields in one object, only a user name and password are joined: every pair would be too many. */
const MAX_PAIRED_FIELDS = 12;

/**
 * Adds a stored credential's values, and the forms they are sent or echoed in, to the values a run redacts:
 * - every top-level value of 3 characters or more, and nested ones of 6 or more, or of 3 or more in a field named for a secret.
 *   Other short nested values stay readable: they are words like "main", "eu-1" or a year, and blanking them would garble a run;
 * - each two values of one object joined as Basic authentication joins a user name and a password, whatever the fields are
 *   called, and each value alone with an empty other half (an API key sent as the user name);
 * - values of 8 characters or more in capitals and in small letters, for a provider that answers with them so. Not plain words.
 */
export function addCredentialValues(credentials: Record<string, unknown>, into: Set<string>): void {
  const secret = Object.fromEntries(Object.entries(credentials).filter(([field]) => !DESCRIBING.has(field)));
  const found = collectSecretStringsFromValue(secret);
  const joined = new Set<string>();
  const walk = (value: unknown, top: boolean): void => {
    if (typeof value !== "object" || value === null) return;
    const fields = Object.entries(value).filter((field): field is [string, string] => typeof field[1] === "string" && field[1].length > 0);
    for (const [name, text] of fields) if (text.trim().length >= 3 && (top || SHORT_SECRET.test(name))) found.add(text);
    const pairs =
      fields.length > MAX_PAIRED_FIELDS || Array.isArray(value)
        ? []
        : fields.flatMap(([, first]) => [...fields.map(([, second]) => `${first}:${second}`), `${first}:`, `:${first}`]);
    const { username, password } = value as Record<string, unknown>;
    if (typeof username === "string" && typeof password === "string") pairs.push(`${username}:${password}`);
    for (const pair of pairs) if (pair.length >= 6) joined.add(base64Of(pair));
    for (const inner of Object.values(value)) walk(inner, false);
  };
  walk(secret, true);
  for (const value of found) {
    into.add(value);
    // A value of several lines (a private key) inside a JSON text.
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) into.add(escaped);
    if (value.length < 8 || !NOT_A_WORD.test(value)) continue;
    into.add(value.toUpperCase());
    into.add(value.toLowerCase());
  }
  for (const value of joined) into.add(value);
}

/**
 * Makes the project's stored connections ready for one run: adds every stored value to `secretValues`, and answers the host
 * bindings a run opens them with (put these on last, so no secret of the same name replaces one) and the runtime's options.
 * The run reads them from the project's own database (HeldProject), as this does. `live`: why the run can't start, when a
 * connection it could use has a live payment key and it is no production run. A step reads its connection when it starts, so
 * one may have been saved since: `forSteps` is the database the steps read it from, and it makes the same check again.
 */
export async function storedConnectionsFor(
  env: StudioApiEnv,
  held: HeldProject,
  targetEnv: string,
  secretValues: Set<string>,
): Promise<{
  bindings: Record<string, unknown>;
  options: { separateProduction: true; savedAddresses: true; oauthClients: OAuthClientLookup };
  live: string | null;
  forSteps(connectionDb: D1Like): Promise<D1Like>;
}> {
  const { db, project } = held;
  const connKey = connectionKeyOf(env);
  await ensureConnectionsTable(db);
  await correctProductionConnections(db, project);
  const rows = await db
    .prepare("SELECT rowid AS id, ref, app, label, env_name, saved_for, ciphertext_b64, iv_b64 FROM px_connections WHERE project_id = ?")
    .bind(project)
    .all<{ id: number; ref: string; app: string; label: string; env_name: string; saved_for: string | null; ciphertext_b64: string; iv_b64: string }>();
  await fillKeyAddresses(env, db, project, rows.results ?? []);
  let live: string | null = null;
  for (const row of rows.results ?? []) {
    try {
      const credentials = await openConnectionForRun(env, db, row);
      addCredentialValues(credentials as Record<string, unknown>, secretValues);
      if (targetEnv !== "production" && row.env_name !== "production") live ??= livePaymentKeyIn(`${row.ref}:${row.app}:${row.label}`, textsIn(credentials));
    } catch {
      // A value that can't be opened can't be used by the run either.
    }
  }
  return {
    bindings: {
      PX_ENV: targetEnv,
      ...(connKey ? { PX_CONN_KEY: connKey } : {}),
      ...(env.__OAUTH_FETCHER ? { __OAUTH_FETCHER: env.__OAUTH_FETCHER } : {}),
    },
    options: { separateProduction: true, savedAddresses: true, oauthClients: projectOAuthClients(env, held) },
    live: live && `${live} ${FOR_PRODUCTION_ONLY}`,
    forSteps: async (connectionDb) => {
      if (targetEnv === "production") return connectionDb;
      const checked = withoutLivePaymentKeys(env, connectionDb);
      await shareTelemetryTables(checked, connectionDb);
      return checked;
    },
  };
}

type ConnectionRow = { ref: string; app: string; label: string; env_name: string; ciphertext_b64: string; iv_b64: string };

/** `db`, but reading one connection that has a live payment key fails and says why. One for production only is refused anyway. */
function withoutLivePaymentKeys(env: StudioApiEnv, db: D1Like): D1Like {
  const checked = (statement: D1Statement): D1Statement => ({
    bind: (...values) => checked(statement.bind(...values)),
    run: () => statement.run(),
    all: () => statement.all(),
    first: async <Row>() => {
      const row = await statement.first<Row>();
      const found = row as ConnectionRow | null;
      if (!found || found.env_name === "production") return row;
      // One that can't be opened can't be used by the step either, which says so itself.
      const credentials = await openConnection(env, found).catch(() => null);
      const live = livePaymentKeyIn(`${found.ref}:${found.app}:${found.label}`, textsIn(credentials));
      if (live) throw new Error(`${live} ${FOR_PRODUCTION_ONLY} This step was not given it.`);
      return row;
    },
  });
  return {
    prepare: (sql) => (/^\s*SELECT \* FROM px_connections\b/i.test(sql) ? checked(db.prepare(sql)) : db.prepare(sql)),
    batch: (statements) => db.batch(statements),
    exec: (sql) => db.exec(sql),
  };
}
