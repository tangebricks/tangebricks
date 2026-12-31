import type { DurableObject as CfDurableObject } from "cloudflare:workers";
import { splitStatements } from "@tangebricks/sdk";
import type { D1Like, D1Result, D1Statement } from "@tangebricks/sdk";
import {
  SANDBOX_TTL_MS,
  SandboxDispatchPlatform,
  TEST_STORE_IDLE_MS,
  TEST_STORE_MAX_BYTES,
  TEST_STORE_MAX_ROWS,
  SandboxGuardrailError,
  assertSandboxIdIsBare,
  extractSandboxIdFromRequest,
} from "../../../packages/deploy/src/sandbox-dispatcher.ts";
import type {
  GuardedSandboxD1,
  SandboxDatabaseBindings,
  SandboxDatabaseRecord,
  SandboxPlatform,
  SandboxPlatformState,
  SandboxPutWorkerInput,
  SandboxStorageStats,
  SandboxUsage,
  SandboxWorkerRecord,
} from "../../../packages/deploy/src/sandbox-dispatcher.ts";
import { applyProjectDataSchema, projectDataSchemaHash } from "./project-data-schema.ts";
import { DEPLOY_ALIVE_MS, shownSandbox } from "./sandbox-end.ts";
import { SANDBOX_HOST_SUFFIX } from "../../../packages/deploy/src/sandbox-host.ts";
import { isProjectDeleted } from "./stored-data.ts";
import { orgStoppedSql } from "./suspension-sql.ts";

// Story 8.15: the hosted sandbox lives in a Durable Object, one per project sandbox, so every request of every Studio
// isolate reaches the same sandbox. The DO runs the unchanged SandboxDispatchPlatform (guardrails included: daily quota,
// storage cap, TTL, outbound rate, SSRF and the live-payment block); its records are kept in the DO's storage and its
// D1 stand-in is the DO's own SQLite database. Studio talks to it through DurableSandboxPlatform, which offers the same
// SandboxPlatform interface as the in-memory platform the unit tests use.

const DurableObjectBase = (await import("cloudflare:workers")
  .then((m) => m.DurableObject)
  .catch(
    () =>
      class {
        ctx: DurableObjectState;
        env: unknown;
        constructor(ctx: DurableObjectState, env: unknown) {
          this.ctx = ctx;
          this.env = env;
        }
      },
  )) as typeof CfDurableObject;

/** After a sandbox's 7-day expiry it answers SANDBOX_EXPIRED for one more day; then its DO deletes everything it holds. */
export const SANDBOX_EXPIRED_GRACE_MS = 24 * 60 * 60 * 1000;
const STATE_CHUNK_CHARS = 400_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When the DO deletes a sandbox made or deployed to now: its 7-day TTL plus a day's grace, on the DO's own real clock. A
 * caller's clock (pinned, or far in the future) never moves it (review 8.15, finding 1).
 */
function sandboxExpiryAlarmAt(realNowMs: number): number {
  return realNowMs + SANDBOX_TTL_MS + SANDBOX_EXPIRED_GRACE_MS;
}

/** The end of the next UTC day: when a torn-down sandbox's leftover request count can no longer be read. */
function endOfNextUtcDay(realNowMs: number): number {
  return (Math.floor(realNowMs / DAY_MS) + 2) * DAY_MS;
}
const PAGE_SIZE = 4096;

/** The DO name of a project's sandbox: one Durable Object per project sandbox (a project normally has exactly one). */
export function sandboxDurableObjectName(project: string, sandboxId: string): string {
  return `${project}/${sandboxId}`;
}

/**
 * Story 11.25: the kinds of a project's own data store. `preview` is the active preview sandbox's database; `test` is the
 * project's test store, where test runs write: the same Durable Object class, named `<project>/test`, created on the
 * first test run with no Worker, no seed and no studio_sandboxes row, deleted after TEST_STORE_IDLE_MS without a test run.
 */
export type ProjectDataStoreKind = "test" | "preview";

/** The sandbox id of a project's test store (reserved: no preview sandbox may take it). Its DO name is `<project>/test`. */
export const TEST_STORE_SANDBOX_ID = "test";

/** What a test store's DO keeps about itself (beside its database), under TEST_STORE_META_KEY. */
interface TestStoreMeta {
  project: string;
  schemaHash: string;
  createdAt: number;
  lastUsedAt: number;
}

/** A project's test store as Studio sees it (story 11.25): never its rows, only whether it is there and until when. */
export type TestStoreStatus = { exists: false } | { exists: true; createdAt: string; lastUsedAt: string; expiresAt: string };

const KIND_KEY = "kind";
/** Story 14.42: names this object's data while it lasts. A purge or an expiry ends it, and what comes next gets another. */
const LIFE_KEY = "life";
/** Story 16.7: `{ project }` while the project's organization is suspended: the sandbox keeps everything and answers nobody. */
const STOPPED_KEY = "stopped";
/** A stopped sandbox that is visited looks again whether it still is, at most this often. */
const STOPPED_LOOK_MS = 60_000;
const TEST_STORE_META_KEY = "testStore";
const TEST_STORE_CAP_MESSAGE = `Test data is full (${TEST_STORE_MAX_ROWS.toLocaleString("en-US")} rows / ${TEST_STORE_MAX_BYTES / (1024 * 1024)} MB). It is cleared after 3 days without a test run.`;

function testStoreStatusOf(meta: TestStoreMeta | undefined): TestStoreStatus {
  if (!meta) return { exists: false };
  return {
    exists: true,
    createdAt: new Date(meta.createdAt).toISOString(),
    lastUsedAt: new Date(meta.lastUsedAt).toISOString(),
    expiresAt: new Date(meta.lastUsedAt + TEST_STORE_IDLE_MS).toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The sandbox's D1 stand-in: the Durable Object's SQLite, behind the D1Like shape the platform and Studio use.

interface SqlCursorLike {
  toArray(): Record<string, unknown>[];
}

interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursorLike;
  readonly databaseSize?: number;
}

/** `ctx.storage.transactionSync`: runs the closure in one SQLite transaction, rolled back if it throws. */
type TransactionSync = <T>(closure: () => T) => T;

type SqlMode = "first" | "all" | "run";

function sqlBinding(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

function isOnlyComments(statement: string): boolean {
  return (
    statement
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--[^\r\n]*/g, " ")
      .trim() === ""
  );
}

/**
 * A D1Like over a Durable Object's SQL storage. A statement without bindings may hold several statements (migrations
 * do); `PRAGMA page_count`/`page_size` are answered from the storage's size, which is what the storage cap measures.
 * Each run and each batch is one transaction (review 8.15, finding 2): a migration or a batch that fails part way leaves
 * nothing behind, as on D1.
 */
function createSqlStorageD1(sql: SqlStorageLike, transactionSync: TransactionSync): D1Like {
  function execute(query: string, params: unknown[], mode: SqlMode): D1Result {
    return transactionSync(() => executeIn(query, params, mode));
  }
  function executeIn(query: string, params: unknown[], mode: SqlMode): D1Result {
    const trimmed = query.trim();
    if (/^PRAGMA\s+page_count\b/i.test(trimmed)) {
      return { results: [{ page_count: Math.ceil(Number(sql.databaseSize ?? 0) / PAGE_SIZE) }], success: true, meta: { changes: 0 } };
    }
    if (/^PRAGMA\s+page_size\b/i.test(trimmed)) {
      return { results: [{ page_size: PAGE_SIZE }], success: true, meta: { changes: 0 } };
    }
    const statements = params.length === 0 ? splitStatements(query).filter((s) => !isOnlyComments(s)) : [query];
    let rows: Record<string, unknown>[] = [];
    for (const statement of statements) rows = sql.exec(statement, ...params.map(sqlBinding)).toArray();
    if (mode !== "run") return { results: rows.map((r) => ({ ...r })), success: true, meta: { changes: 0 } };
    const counts = sql.exec("SELECT changes() AS changes, last_insert_rowid() AS last_row_id").toArray()[0] ?? {};
    return {
      results: rows.map((r) => ({ ...r })),
      success: true,
      meta: { changes: Number(counts.changes ?? 0), last_row_id: Number(counts.last_row_id ?? 0) },
    };
  }
  const known = new WeakMap<D1Statement, { query: string; params: unknown[] }>();
  const statement = (query: string, params: unknown[] = []): D1Statement => {
    const stmt: D1Statement = {
      bind: (...values: unknown[]) => statement(query, values),
      async first<Row = Record<string, unknown>>() {
        return (execute(query, params, "first").results[0] as Row | undefined) ?? null;
      },
      async run() {
        return execute(query, params, "run");
      },
      async all<Row = Record<string, unknown>>() {
        return execute(query, params, "all") as D1Result<Row>;
      },
    };
    known.set(stmt, { query, params });
    return stmt;
  };
  return {
    prepare: (query) => statement(query),
    async batch(statements) {
      const entries = statements.map((stmt) => {
        const entry = known.get(stmt);
        if (!entry) throw new Error("batch was given a statement this database did not prepare");
        return entry;
      });
      return transactionSync(() => entries.map((entry) => executeIn(entry.query, entry.params, "run")));
    },
    async exec(query) {
      return execute(query, [], "run");
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// What crosses between Studio and the DO: plain data, and errors as data (a SandboxGuardrailError keeps its code and
// status, which RPC would not carry).

type PlainDatabase = Omit<SandboxDatabaseRecord, "d1Binding" | "rawD1">;
type PlainWorker = Omit<SandboxWorkerRecord, "customHandler">;
type SqlTarget = "raw" | "guarded";

export type SandboxDoOp =
  | { op: "getWorker"; dispatchNamespace: string; sandboxId: string }
  | { op: "getDatabase"; sandboxId: string }
  | { op: "getDatabaseHandle"; sandboxId: string }
  | { op: "getSandbox"; sandboxId: string }
  | { op: "getSandboxUsage"; sandboxId: string; atMs?: number }
  | { op: "ensureDatabase"; sandboxId: string }
  /**
   * Story 11.25: makes this DO the project's test store (created, or rebuilt when the schema changed), applies the
   * schema, and pushes the idle deletion out to TEST_STORE_IDLE_MS from now.
   */
  /** schemaSql null: Studio could not read the blueprint, so the store is used as it is and never rebuilt (or refused). */
  /** uniqueId: only for that project (PROJECT_GONE otherwise), checked with no other call in between. */
  | { op: "ensureTestStore"; sandboxId: string; project: string; schemaSql: string[] | null; uniqueId?: string }
  | { op: "testStoreStatus"; sandboxId: string }
  | { op: "applyMigration"; sandboxId: string; migration: { name: string; sql: string; sha256: string } }
  | { op: "putStoredGraph"; sandboxId: string; workspaceId: string; graphId: string; graphJson: string; graphHash?: string }
  | { op: "putScheduleRows"; sandboxId: string; schedules: Array<Record<string, unknown>> }
  | { op: "putWorker"; input: Omit<SandboxPutWorkerInput, "customHandler"> }
  | { op: "putSecret"; dispatchNamespace: string; sandboxId: string; secretName: string; secretValue: string }
  | { op: "updateWorkerHashes"; dispatchNamespace: string; sandboxId: string; hashes: { buildHash?: string; codeHash?: string; graphHash?: string } }
  | { op: "setSandboxEnd"; sandboxId: string; expiresAt: string }
  | { op: "setDatabaseGraphHash"; sandboxId: string; graphHash: string }
  /** Story 16.7: looks up whether the project's organization is suspended, and keeps the answer. Returns it. */
  | { op: "refreshStopped"; project: string }
  | { op: "destroySandbox"; dispatchNamespace: string; sandboxId: string }
  /**
   * Deletes everything the DO holds, the day's request count included (its project was deleted). With `project`, refused
   * (PROJECT_STILL_EXISTS) while that slug belongs to a project other than the fresh claim of `claimedByOrgId`; the check
   * and the wipe run with no other call in between.
   */
  | { op: "purge"; project?: string; claimedByOrgId?: string | null }
  | { op: "sql"; sandboxId: string; target: SqlTarget; query: string; params: unknown[]; mode: SqlMode }
  | { op: "sqlBatch"; sandboxId: string; target: SqlTarget; statements: Array<{ query: string; params: unknown[] }> }
  | { op: "storageStats"; sandboxId: string }
  | { op: "setSimulatedStorageStats"; sandboxId: string; stats: { totalRows?: number; totalBytes?: number } };

type Envelope = { ok: true; value: unknown } | { ok: false; error: { message: string; code?: string; status?: number; guardrail: boolean } };

/** The DO's RPC surface (a DurableObjectStub for SandboxDO). */
export interface SandboxDoRpc {
  /** `life`: only on the data that `getDatabaseHandle` answered this for; SANDBOX_NOT_FOUND when it is gone. */
  call(op: SandboxDoOp, nowMs: number, life?: string, project?: string): Promise<Envelope>;
  dispatch(request: Request, nowMs: number, dispatchNamespace?: string): Promise<Response>;
}

/**
 * A Worker record as Studio receives it (review 8.15, finding 3): without its code and with its secrets' values blanked
 * (their names stay, and `sealed:<name>`, which holds no value: the provisioner sets the ones that are missing or differ). The connection and telemetry keys stay: the
 * provisioner reports them as the deploy's bindings. The code and secret values never leave the DO.
 */
function plainWorker(record: SandboxWorkerRecord | null): PlainWorker | null {
  if (!record) return null;
  const { customHandler: _handler, code: _code, secrets, ...rest } = record;
  return {
    ...structuredClone(rest),
    code: "",
    secrets: Object.fromEntries(Object.entries(secrets).map(([name, value]) => [name, value === `sealed:${name}` ? value : ""])),
  };
}

function plainDatabase(record: SandboxDatabaseRecord | null): PlainDatabase | null {
  if (!record) return null;
  const { d1Binding: _guarded, rawD1: _raw, ...rest } = record;
  return structuredClone(rest);
}

function errorEnvelope(error: unknown): Envelope {
  if (error instanceof SandboxGuardrailError) {
    return { ok: false, error: { message: error.message, code: error.code, status: error.status, guardrail: true } };
  }
  const code = (error as { code?: unknown } | null)?.code;
  return {
    ok: false,
    error: { message: error instanceof Error ? error.message : String(error), ...(typeof code === "string" ? { code } : {}), guardrail: false },
  };
}

function unwrapEnvelope<T>(envelope: Envelope): T {
  if (envelope.ok) return envelope.value as T;
  const { error } = envelope;
  if (error.guardrail && error.code && error.status) {
    throw new SandboxGuardrailError(error.code as SandboxGuardrailError["code"], error.status as SandboxGuardrailError["status"], error.message);
  }
  const plain = new Error(error.message);
  if (error.code) (plain as Error & { code?: string }).code = error.code;
  throw plain;
}

// ---------------------------------------------------------------------------------------------------------------------
// The Durable Object.

/**
 * A sandbox's state split for storage (review 8.15, finding 4): the small records (one snapshot, written on every change)
 * and the large texts, each under its own key and written only when it changed: the Worker's code, each applied
 * migration's SQL and each stored graph.
 */
function splitSandboxState(state: SandboxPlatformState): { snapshot: SandboxPlatformState; blobs: Map<string, string> } {
  const blobs = new Map<string, string>();
  const worker = state.worker ? { ...state.worker, code: "" } : null;
  if (state.worker) blobs.set("code", state.worker.code);
  const database = state.database
    ? {
        ...state.database,
        appliedMigrations: state.database.appliedMigrations.map((m, i) => {
          blobs.set(`migration:${i}`, m.sql);
          return { ...m, sql: "" };
        }),
        graphs: Object.fromEntries(
          Object.entries(state.database.graphs).map(([key, g]) => {
            blobs.set(`graph:${key}`, g.graph);
            return [key, { ...g, graph: "" }];
          }),
        ),
      }
    : null;
  return { snapshot: { ...state, worker, database }, blobs };
}

/** Each of these, and putWorker, would make a sandbox where there is none. A test store asks by itself. */
const MAKING_OPS: ReadonlySet<SandboxDoOp["op"]> = new Set(["ensureDatabase", "applyMigration", "putStoredGraph", "putScheduleRows"]);

export class SandboxDO extends DurableObjectBase<unknown> implements SandboxDoRpc {
  private platform: SandboxDispatchPlatform;
  private readonly ready: Promise<void>;
  /** The large texts as last written to storage, by blob name: one is written again only when it changed. */
  private written = new Map<string, string>();

  /** Story 11.25: "test" once this DO is a project's test store (kept in storage, so it survives hibernation). */
  private kind: ProjectDataStoreKind = "preview";
  private life: string | undefined;
  private stopped: { project: string } | undefined;
  private lookedAt = 0;
  /** How often this object was emptied: what began before that writes nothing after it. */
  private wipes = 0;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.platform = this.freshPlatform();
    this.ready = ctx.blockConcurrencyWhile(() => this.load());
  }

  private freshPlatform(kind: ProjectDataStoreKind = "preview"): SandboxDispatchPlatform {
    // A new D1Like object per database, over the one SQL storage this DO has (memoised schema checks are per object).
    // The platform's own clock is the real one; every call passes its caller's time explicitly (review 8.15, finding 8),
    // so two interleaved calls never read each other's time.
    const storage = this.ctx.storage;
    const sql = storage.sql as unknown as SqlStorageLike;
    const made = this.wipes;
    // A request that still holds this platform after a wipe finds no database: it would write into the emptied object.
    const own: SqlStorageLike = {
      exec: (query, ...bindings) => {
        this.refuseAfterWipe(made);
        return sql.exec(query, ...bindings);
      },
      get databaseSize() {
        return Number(sql.databaseSize ?? 0);
      },
    };
    return new SandboxDispatchPlatform({
      createD1: () => createSqlStorageD1(own, (closure) => storage.transactionSync(closure)),
      // Story 11.25: a test store has its own, tighter cap.
      ...(kind === "test" ? { maxD1Rows: TEST_STORE_MAX_ROWS, maxD1Bytes: TEST_STORE_MAX_BYTES, storageCapMessage: TEST_STORE_CAP_MESSAGE } : {}),
    });
  }

  private async readChunked(prefix: string): Promise<string | undefined> {
    const count = await this.ctx.storage.get<number>(`${prefix}:count`);
    if (typeof count !== "number" || count <= 0) return undefined;
    let text = "";
    for (let i = 0; i < count; i += 1) text += (await this.ctx.storage.get<string>(`${prefix}:${i}`)) ?? "";
    return text;
  }

  private async writeChunked(prefix: string, text: string): Promise<void> {
    const previous = (await this.ctx.storage.get<number>(`${prefix}:count`)) ?? 0;
    const chunks = Math.max(1, Math.ceil(text.length / STATE_CHUNK_CHARS));
    for (let i = 0; i < chunks; i += 1) await this.ctx.storage.put(`${prefix}:${i}`, text.slice(i * STATE_CHUNK_CHARS, (i + 1) * STATE_CHUNK_CHARS));
    for (let i = chunks; i < previous; i += 1) await this.ctx.storage.delete(`${prefix}:${i}`);
    await this.ctx.storage.put(`${prefix}:count`, chunks);
  }

  private async deleteChunked(prefix: string): Promise<void> {
    const previous = (await this.ctx.storage.get<number>(`${prefix}:count`)) ?? 0;
    for (let i = 0; i < previous; i += 1) await this.ctx.storage.delete(`${prefix}:${i}`);
    await this.ctx.storage.delete(`${prefix}:count`);
  }

  private async load(): Promise<void> {
    this.life = await this.ctx.storage.get<string>(LIFE_KEY);
    this.stopped = await this.ctx.storage.get<{ project: string }>(STOPPED_KEY);
    if ((await this.ctx.storage.get<string>(KIND_KEY)) === "test") {
      this.kind = "test";
      this.platform = this.freshPlatform("test");
    }
    const json = await this.readChunked("state");
    if (json !== undefined) {
      const state = JSON.parse(json) as SandboxPlatformState;
      const blob = async (name: string): Promise<string> => {
        const text = (await this.readChunked(`blob:${name}`)) ?? "";
        this.written.set(name, text);
        return text;
      };
      if (state.worker) state.worker.code = await blob("code");
      if (state.database) {
        for (const [i, migration] of state.database.appliedMigrations.entries()) migration.sql = await blob(`migration:${i}`);
        for (const [key, graph] of Object.entries(state.database.graphs)) graph.graph = await blob(`graph:${key}`);
      }
      this.platform.importSandboxState(state);
    }
    const daily = await this.ctx.storage.get<Array<[string, number]>>("daily");
    if (Array.isArray(daily)) {
      this.platform.importSandboxState({ sandboxId: "", worker: null, database: null, versionCounter: 0, dailyRequestCounts: daily });
    }
  }

  /** Writes the sandbox's records (not its SQL data, which SQLite keeps) after a change. */
  private async persist(sandboxId: string): Promise<void> {
    const state = this.platform.exportSandboxState(sandboxId);
    if (!state) {
      await this.deleteChunked("state");
      for (const name of this.written.keys()) await this.deleteChunked(`blob:${name}`);
      this.written.clear();
      return;
    }
    const { snapshot, blobs } = splitSandboxState(state);
    for (const [name, text] of blobs) {
      if (this.written.get(name) === text) continue;
      await this.writeChunked(`blob:${name}`, text);
      this.written.set(name, text);
    }
    await this.writeChunked("state", JSON.stringify(snapshot));
  }

  /** Today's and yesterday's request counts only: older days can never be read again. */
  private async persistDailyCounts(sandboxId: string, nowMs: number): Promise<void> {
    const state = this.platform.exportSandboxState(sandboxId);
    const keep = new Set([0, 1].map((d) => `${sandboxId}:${new Date(nowMs - d * DAY_MS).toISOString().slice(0, 10)}`));
    const counts = (state?.dailyRequestCounts ?? []).filter(([key]) => keep.has(key));
    if (counts.length > 0) await this.ctx.storage.put("daily", counts);
  }

  /** The data's name, given on first use: a store made before there were any keeps its data. */
  private async lifeOfData(): Promise<string> {
    if (this.life === undefined) {
      this.life = crypto.randomUUID();
      await this.ctx.storage.put(LIFE_KEY, this.life);
    }
    return this.life;
  }

  private async wipe(): Promise<void> {
    // First: from here on a call for the old data is refused.
    this.wipes += 1;
    this.life = undefined;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.written = new Map();
    this.kind = "preview";
    this.stopped = undefined;
    this.platform = this.freshPlatform();
  }

  private refuseAfterWipe(began: number): void {
    if (began !== this.wipes) throw new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, "The data this began with is gone.");
  }

  private holds(sandboxId: string): boolean {
    return this.platform.getDatabase(sandboxId) !== null || this.platform.listActiveSandboxes().length > 0;
  }

  /**
   * Story 16.8: nothing new begins here for a project that was deleted. Only an empty object asks, so a sandbox that is there
   * costs no read. The caller goes on right after, with nothing in between.
   */
  private async refuseDeletedProject(project: string, sandboxId: string): Promise<void> {
    const db = (this.env as { STUDIO_DB?: D1Like } | undefined)?.STUDIO_DB;
    let seen: number;
    do {
      seen = this.wipes;
      if (!db || this.holds(sandboxId)) return;
      if (await isProjectDeleted(db, project)) {
        throw new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, `Project "${project}" was deleted.`);
      }
    } while (seen !== this.wipes);
  }

  /**
   * Story 16.7. The answer is read here and not sent along, and no other call runs meanwhile: of a suspension and its undo
   * right after each other, the later one always counts. Throws when it cannot be read; what was known then stays.
   */
  private async refreshStopped(project: string): Promise<boolean> {
    const db = (this.env as { STUDIO_DB?: D1Like } | undefined)?.STUDIO_DB;
    if (!db) return this.stopped !== undefined;
    const outcome = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const row = await db
          .prepare(`SELECT ${orgStoppedSql("projects.org_id")} AS stopped FROM projects WHERE project_id = ?`)
          .bind(project)
          .first<{ stopped: number }>();
        // Story 16.8: no row is a deleted project, whose sandbox stops until it is wiped. An empty object has nothing to stop.
        const stops = row ? Number(row.stopped) === 1 : this.platform.listActiveSandboxes().length > 0;
        if (stops) {
          this.stopped = { project };
          await this.ctx.storage.put(STOPPED_KEY, this.stopped);
          // Of a deploy that never gets here nothing else would delete it. A deploy that does sets its own time.
          if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(sandboxExpiryAlarmAt(Date.now()));
        } else if (this.stopped) {
          this.stopped = undefined;
          await this.ctx.storage.delete(STOPPED_KEY);
        }
        this.lookedAt = Date.now();
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, error }; // a throw in here resets the object
      }
    });
    if (!outcome.ok) throw outcome.error;
    return this.stopped !== undefined;
  }

  /** Whether a visitor is turned away. No read while it runs; a stopped one finds out by itself that it was undone. */
  private async turnedAway(): Promise<boolean> {
    if (!this.stopped) return false;
    if (Date.now() - this.lookedAt < STOPPED_LOOK_MS) return true;
    this.lookedAt = Date.now();
    return this.refreshStopped(this.stopped.project).catch(() => true);
  }

  /** A test store never deploys, holds secrets or serves requests: it only holds a test run's rows (story 11.25). */
  private refuseOnTestStore(what: string): void {
    if (this.kind === "test") throw Object.assign(new Error(`A test store cannot ${what}`), { code: "TEST_STORE_READ_ONLY_KIND" });
  }

  /**
   * Story 11.25: creates the project's test store (or rebuilds it when the blueprint's schema changed), applies the
   * schema through the one schema-apply path, and pushes the idle deletion out. One step: no other call runs between.
   */
  private async ensureTestStore(
    op: Extract<SandboxDoOp, { op: "ensureTestStore" }>,
    nowMs: number,
  ): Promise<{ created: boolean; rebuilt: boolean } & TestStoreStatus> {
    if (op.sandboxId !== TEST_STORE_SANDBOX_ID) throw new Error(`A test store's sandbox id is "${TEST_STORE_SANDBOX_ID}"`);
    const schemaSql = op.schemaSql;
    const schemaHash = schemaSql === null ? null : await projectDataSchemaHash(schemaSql);
    const outcome = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const studioDb = (this.env as { STUDIO_DB?: D1Like } | undefined)?.STUDIO_DB;
        const gone = () => Object.assign(new Error(`Project "${op.project}" is gone`), { code: "PROJECT_GONE" });
        if (op.uniqueId === undefined && studioDb && (await isProjectDeleted(studioDb, op.project))) throw gone();
        if (op.uniqueId !== undefined && studioDb) {
          const row = await studioDb.prepare("SELECT unique_id FROM projects WHERE project_id = ?").bind(op.project).first<{ unique_id: string | null }>();
          if (row?.unique_id !== op.uniqueId) throw gone();
        }
        if (this.kind !== "test" && (await this.ctx.storage.get<number>("state:count")) !== undefined) {
          // Never turns a preview sandbox into a test store: a sandbox named `test` from before the id was reserved holds this
          // object. A conflict with its code, not a server error.
          throw Object.assign(new Error(`An older sandbox of project "${op.project}" is named "${TEST_STORE_SANDBOX_ID}", the name of its test data`), {
            code: "TEST_STORE_ID_TAKEN",
          });
        }
        let meta = await this.ctx.storage.get<TestStoreMeta>(TEST_STORE_META_KEY);
        let created = false;
        let rebuilt = false;
        const realNow = Date.now();
        if (meta && schemaHash !== null && meta.schemaHash !== schemaHash) {
          // A rebuild deletes the store's rows. Whether a test run is still writing is not tracked; how long ago the last
          // one started is (a run lasts seconds), so the log says whether one may still be in flight.
          const lastUsedMsAgo = realNow - meta.lastUsedAt;
          console.log(
            JSON.stringify({
              event: "test_store.rebuild_wipe",
              project: op.project,
              previousSchemaHash: meta.schemaHash,
              schemaHash,
              lastUsedMsAgo,
              runMayBeInFlight: lastUsedMsAgo < 60_000,
            }),
          );
          const life = await this.lifeOfData();
          await this.wipe();
          // It is still this project's test store: a test run under way goes on in the rebuilt one.
          this.life = life;
          await this.ctx.storage.put(LIFE_KEY, life);
          meta = undefined;
          rebuilt = true;
        }
        if (!meta && schemaSql === null) {
          // No schema to build from (the blueprint could not be read): never an empty store made from an error.
          throw Object.assign(new Error(`Project "${op.project}" could not be read, so its test data could not be made`), {
            code: "PROJECT_STATE_UNAVAILABLE",
          });
        }
        if (!meta) {
          await this.ctx.storage.put(KIND_KEY, "test");
          this.kind = "test";
          this.platform = this.freshPlatform("test");
          const db = await this.platform.ensureDatabase(op.sandboxId, nowMs);
          try {
            await applyProjectDataSchema(db.rawD1, schemaSql ?? []);
          } catch (error) {
            // Nothing half-built is kept: the next test run starts again from an empty store.
            await this.wipe();
            throw error;
          }
          await this.persist(op.sandboxId);
          meta = { project: op.project, schemaHash: schemaHash ?? "", createdAt: realNow, lastUsedAt: realNow };
          created = !rebuilt;
          console.log(JSON.stringify({ event: rebuilt ? "test_store.rebuilt" : "test_store.created", project: op.project, schemaHash }));
        }
        meta = { ...meta, lastUsedAt: realNow };
        await this.ctx.storage.put(TEST_STORE_META_KEY, meta);
        // Rescheduled on every test run, from the DO's own clock (a caller's clock never moves it).
        await this.ctx.storage.setAlarm(realNow + TEST_STORE_IDLE_MS);
        return { ok: true as const, value: { created, rebuilt, ...testStoreStatusOf(meta) } };
      } catch (error) {
        // The callback never throws (a throw there resets the object): the error is returned and thrown below.
        return { ok: false as const, error };
      }
    });
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  private database(sandboxId: string, target: SqlTarget): D1Like & Partial<GuardedSandboxD1> {
    const db = this.platform.getDatabase(sandboxId);
    if (!db) throw new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, `Sandbox "${sandboxId}" has no database.`);
    return target === "raw" ? db.rawD1 : db.d1Binding;
  }

  async call(op: SandboxDoOp, nowMs: number, life?: string, project?: string): Promise<Envelope> {
    await this.ready;
    try {
      if (life !== undefined && life !== this.life) throw new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, "The data this began with is gone.");
      const making = op.op === "putWorker" ? op.input.sandboxId : MAKING_OPS.has(op.op) && "sandboxId" in op ? op.sandboxId : undefined;
      if (project !== undefined && making !== undefined) await this.refuseDeletedProject(project, making);
      return { ok: true, value: await this.run(op, nowMs) };
    } catch (error) {
      return errorEnvelope(error);
    }
  }

  private async run(op: SandboxDoOp, nowMs: number): Promise<unknown> {
    const p = this.platform;
    const began = this.wipes;
    switch (op.op) {
      case "getWorker":
        return plainWorker(p.getWorker(op.dispatchNamespace, op.sandboxId));
      case "getDatabase":
        return plainDatabase(p.getDatabase(op.sandboxId));
      case "getDatabaseHandle": {
        const db = p.getDatabase(op.sandboxId);
        return db ? { name: db.name, sandboxId: db.sandboxId, life: await this.lifeOfData() } : null;
      }
      case "getSandbox": {
        const found = p.getSandbox(op.sandboxId);
        return found ? { worker: plainWorker(found.worker), d1: plainDatabase(found.d1) } : null;
      }
      case "getSandboxUsage":
        return p.getSandboxUsage(op.sandboxId, op.atMs ?? nowMs);
      case "ensureTestStore":
        return this.ensureTestStore(op, nowMs);
      case "testStoreStatus":
        return testStoreStatusOf(this.kind === "test" ? await this.ctx.storage.get<TestStoreMeta>(TEST_STORE_META_KEY) : undefined);
      case "ensureDatabase": {
        const db = await p.ensureDatabase(op.sandboxId, nowMs);
        this.refuseAfterWipe(began);
        await this.persist(op.sandboxId);
        // Also when the deploy fails before its Worker is there: what it made never stays for good.
        if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(sandboxExpiryAlarmAt(Date.now()));
        return plainDatabase(db);
      }
      case "applyMigration":
        try {
          await p.applyMigration(op.sandboxId, op.migration, nowMs);
        } finally {
          // A migration that failed rolled back and is not recorded; the database it may have created first is kept.
          await this.persist(op.sandboxId);
        }
        return null;
      case "putStoredGraph": {
        const stored = await p.putStoredGraph(op.sandboxId, op.workspaceId, op.graphId, op.graphJson, op.graphHash, nowMs);
        await this.persist(op.sandboxId);
        return stored;
      }
      case "putScheduleRows": {
        const result = await p.putScheduleRows(op.sandboxId, op.schedules, nowMs);
        await this.persist(op.sandboxId);
        return result;
      }
      case "putWorker": {
        this.refuseOnTestStore("deploy a Worker");
        const isNew = p.getWorker(op.input.dispatchNamespace, op.input.sandboxId) === null;
        const record = await p.putWorker(op.input, nowMs);
        this.refuseAfterWipe(began);
        await this.persist(op.input.sandboxId);
        // A new sandbox's deletion is set from the real clock; the end of a redeploy moves it (setSandboxEnd).
        // A new sandbox also replaces a torn-down one's leftover-count cleanup.
        if (isNew || (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(sandboxExpiryAlarmAt(Date.now()));
        return plainWorker(record);
      }
      case "putSecret": {
        this.refuseOnTestStore("hold a secret");
        const record = p.putSecret(op.dispatchNamespace, op.sandboxId, op.secretName, op.secretValue, nowMs);
        await this.persist(op.sandboxId);
        return plainWorker(record);
      }
      case "updateWorkerHashes":
        p.updateWorkerHashes(op.dispatchNamespace, op.sandboxId, op.hashes);
        await this.persist(op.sandboxId);
        return null;
      case "setSandboxEnd":
        this.refuseOnTestStore("take a deploy");
        p.setSandboxEnd(op.sandboxId, op.expiresAt);
        await this.persist(op.sandboxId);
        await this.ctx.storage.setAlarm(sandboxExpiryAlarmAt(Date.now()));
        return null;
      case "setDatabaseGraphHash":
        p.setDatabaseGraphHash(op.sandboxId, op.graphHash);
        await this.persist(op.sandboxId);
        return null;
      case "refreshStopped":
        return this.refreshStopped(op.project);
      case "destroySandbox": {
        const removed = p.destroySandbox(op.dispatchNamespace, op.sandboxId);
        // The day's request count outlives a teardown, as it does in the in-memory platform, until the end of the next
        // UTC day (review 8.15, finding 9); then an alarm deletes it.
        const daily = p.exportSandboxState(op.sandboxId)?.dailyRequestCounts ?? (await this.ctx.storage.get<Array<[string, number]>>("daily")) ?? [];
        await this.wipe();
        if (daily.length > 0) {
          this.platform.importSandboxState({ sandboxId: op.sandboxId, worker: null, database: null, versionCounter: 0, dailyRequestCounts: daily });
          await this.ctx.storage.put("daily", daily);
          await this.ctx.storage.setAlarm(endOfNextUtcDay(Date.now()));
        }
        return removed;
      }
      case "purge": {
        const project = op.project;
        const db = (this.env as { STUDIO_DB?: D1Like } | undefined)?.STUDIO_DB;
        if (project === undefined || !db) {
          await this.wipe();
          return null;
        }
        // The callback never throws (a throw there resets the object): it answers whether the wipe ran.
        const wiped = await this.ctx.blockConcurrencyWhile(async () => {
          const row = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(project).first<{ org_id: string }>();
          if (row && row.org_id !== (op.claimedByOrgId ?? undefined)) return false;
          await this.wipe();
          return true;
        });
        if (!wiped) throw Object.assign(new Error(`Project "${project}" exists; its sandbox is not purged`), { code: "PROJECT_STILL_EXISTS" });
        return null;
      }
      case "sql": {
        const statement = this.database(op.sandboxId, op.target).prepare(op.query);
        const bound = op.params.length > 0 ? statement.bind(...op.params) : statement;
        if (op.mode === "first") return bound.first();
        if (op.mode === "all") return bound.all();
        return bound.run();
      }
      case "sqlBatch": {
        // One batch, one transaction: a statement that fails leaves none of the batch's rows (review 8.15, finding 2).
        const db = this.database(op.sandboxId, op.target);
        return db.batch(
          op.statements.map((s) => {
            const statement = db.prepare(s.query);
            return s.params.length > 0 ? statement.bind(...s.params) : statement;
          }),
        );
      }
      case "storageStats": {
        const db = this.database(op.sandboxId, "guarded");
        return (db as GuardedSandboxD1).getStorageStats();
      }
      case "setSimulatedStorageStats": {
        const db = this.database(op.sandboxId, "guarded");
        (db as GuardedSandboxD1).setSimulatedStorageStats(op.stats);
        return null;
      }
    }
  }

  /** A request to the sandbox app, through the platform's guardrails (expiry, daily quota) and its app routes. */
  async dispatch(request: Request, nowMs: number, dispatchNamespace?: string): Promise<Response> {
    await this.ready;
    if (this.kind === "test") {
      // A test store serves no app: it never sends or takes a request (story 11.25).
      return new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, "A test store serves no app.").toResponse();
    }
    if (await this.turnedAway()) {
      const message = "This preview is stopped by the people who run this Studio.";
      return Response.json({ error: { code: "SANDBOX_STOPPED", message } }, { status: 403 });
    }
    try {
      if (!this.askedShownEnd) {
        await this.takeShownEnd(nowMs).catch((error: unknown) => {
          console.error("a sandbox's end could not be read:", error instanceof Error ? error.message : error);
        });
      }
      return await this.platform.dispatchRequest(request, { now: nowMs, ...(dispatchNamespace ? { dispatchNamespace } : {}) });
    } catch (error) {
      if (error instanceof SandboxGuardrailError) return error.toResponse();
      throw error;
    } finally {
      // Every dispatched request counts against the day's quota, whatever it answered.
      const sandboxId = extractSandboxIdFromRequest(request);
      if (sandboxId) await this.persistDailyCounts(sandboxId, nowMs);
    }
  }

  /** Asked once while this object is awake; a finished deploy writes both ends anyway. */
  private askedShownEnd = false;

  /**
   * A sandbox last deployed to before deploys moved the end here has its later end in Studio's row only. When its own end
   * has come, it takes the one its page shows. Answers whether a deploy to it runs, which may be about to move the end.
   */
  private async takeShownEnd(nowMs: number): Promise<boolean> {
    const worker = this.platform.listActiveSandboxes()[0];
    if (!worker || nowMs < Date.parse(worker.expiresAt)) return false;
    const { end: shown, deploying } = await shownSandbox(this.env, worker);
    this.askedShownEnd = true;
    // Read again: a deploy or a teardown may have come between.
    const own = this.platform.listActiveSandboxes()[0]?.expiresAt;
    if (shown === null || own === undefined || Date.parse(shown) <= Date.parse(own)) return deploying;
    this.platform.setSandboxEnd(worker.sandboxId, shown);
    await this.persist(worker.sandboxId);
    return deploying;
  }

  /**
   * The 7-day sandbox has been expired for a day, or a torn-down sandbox's request count can no longer be read:
   * everything this object holds is deleted.
   */
  async alarm(): Promise<void> {
    await this.ready;
    if (this.kind === "test") {
      // Story 11.25: a test store is deleted after TEST_STORE_IDLE_MS without a test run. An alarm that fires early (one
      // set before the last run moved it) is set again instead.
      const meta = await this.ctx.storage.get<TestStoreMeta>(TEST_STORE_META_KEY);
      const due = meta ? meta.lastUsedAt + TEST_STORE_IDLE_MS : 0;
      if (meta && Date.now() < due) {
        await this.ctx.storage.setAlarm(due);
        return;
      }
      console.log(JSON.stringify({ event: "test_store.expired", project: meta?.project ?? null, idleMs: TEST_STORE_IDLE_MS }));
      await this.wipe();
      return;
    }
    // One step, so no deploy moves the end between the look and the deletion. The callback never throws (that would reset the
    // object).
    await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      try {
        const deploying = await this.takeShownEnd(now);
        const worker = this.platform.listActiveSandboxes()[0];
        const due = worker ? Date.parse(worker.expiresAt) + SANDBOX_EXPIRED_GRACE_MS : 0;
        if (now < due) await this.ctx.storage.setAlarm(Math.min(due, sandboxExpiryAlarmAt(now)));
        else if (deploying) await this.ctx.storage.setAlarm(now + DEPLOY_ALIVE_MS);
        else await this.wipe();
      } catch (error) {
        console.error("a sandbox's end could not be read; asked again in an hour:", error instanceof Error ? error.message : error);
        await this.ctx.storage.setAlarm(now + 60 * 60 * 1000);
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Studio's side: the SandboxPlatform that reaches each sandbox's Durable Object.

/** Studio's SandboxDO namespace, as far as this client needs it. */
export interface SandboxDoNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): unknown;
}

/** getDatabase takes a sandbox id or its database's name (`px_sbx_<id>`); sandbox ids never start with the prefix. */
function sandboxIdOf(sandboxIdOrDbName: string): string {
  return sandboxIdOrDbName.startsWith("px_sbx_") ? sandboxIdOrDbName.slice("px_sbx_".length) : sandboxIdOrDbName;
}

export class DurableSandboxPlatform implements SandboxPlatform {
  private nowFn: () => number;
  /** A call that returned nothing to wait for (setSimulatedStorageStats); the next call goes after it. */
  private pending: Promise<unknown> = Promise.resolve();
  private readonly namespace: SandboxDoNamespace;
  readonly project: string;
  /** Set on the platform of one database (getDatabaseBindings): every call is for that one, never a later one of the name. */
  private readonly life: string | undefined;

  constructor(namespace: SandboxDoNamespace, project: string, options?: { now?: () => number; life?: string }) {
    this.namespace = namespace;
    this.project = project;
    this.life = options?.life;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  setNow(now: () => number): void {
    this.nowFn = now;
  }

  now(): number {
    return this.nowFn();
  }

  private stub(sandboxId: string): SandboxDoRpc {
    assertSandboxIdIsBare(sandboxId);
    return this.namespace.get(this.namespace.idFromName(sandboxDurableObjectName(this.project, sandboxId))) as SandboxDoRpc;
  }

  private async call<T>(sandboxId: string, op: SandboxDoOp): Promise<T> {
    await this.pending;
    return unwrapEnvelope<T>(await this.stub(sandboxId).call(op, this.nowFn(), this.life, this.project));
  }

  /** The sandbox database as a D1Like: each statement runs in the sandbox's DO (`guarded` applies the storage cap). */
  private remoteD1(sandboxId: string, target: SqlTarget): GuardedSandboxD1 {
    const known = new WeakMap<D1Statement, { query: string; params: unknown[] }>();
    const statement = (query: string, params: unknown[] = []): D1Statement => {
      const stmt: D1Statement = {
        bind: (...values: unknown[]) => statement(query, values),
        first: <Row = Record<string, unknown>>() => this.call<Row | null>(sandboxId, { op: "sql", sandboxId, target, query, params, mode: "first" }),
        run: () => this.call<D1Result>(sandboxId, { op: "sql", sandboxId, target, query, params, mode: "run" }),
        all: <Row = Record<string, unknown>>() => this.call<D1Result<Row>>(sandboxId, { op: "sql", sandboxId, target, query, params, mode: "all" }),
      };
      known.set(stmt, { query, params });
      return stmt;
    };
    return {
      prepare: (query) => statement(query),
      batch: (statements) =>
        this.call<D1Result[]>(sandboxId, {
          op: "sqlBatch",
          sandboxId,
          target,
          statements: statements.map((s) => {
            const entry = known.get(s);
            if (!entry) throw new Error("batch was given a statement this database did not prepare");
            return entry;
          }),
        }),
      exec: (query) => this.call<D1Result>(sandboxId, { op: "sql", sandboxId, target, query, params: [], mode: "run" }),
      getStorageStats: () => this.call<SandboxStorageStats>(sandboxId, { op: "storageStats", sandboxId }),
      setSimulatedStorageStats: (stats) => {
        this.pending = this.call(sandboxId, { op: "setSimulatedStorageStats", sandboxId, stats }).catch(() => undefined);
      },
    };
  }

  private withDatabase(sandboxId: string, record: PlainDatabase | null): SandboxDatabaseRecord | null {
    if (!record) return null;
    return { ...record, rawD1: this.remoteD1(sandboxId, "raw"), d1Binding: this.remoteD1(sandboxId, "guarded") };
  }

  async getWorker(dispatchNamespace: string, sandboxId: string): Promise<SandboxWorkerRecord | null> {
    return this.call<SandboxWorkerRecord | null>(sandboxId, { op: "getWorker", dispatchNamespace, sandboxId });
  }

  async getDatabase(sandboxIdOrDbName: string): Promise<SandboxDatabaseRecord | null> {
    const sandboxId = sandboxIdOf(sandboxIdOrDbName);
    return this.withDatabase(sandboxId, await this.call<PlainDatabase | null>(sandboxId, { op: "getDatabase", sandboxId }));
  }

  /**
   * The light read (review 8.15, finding 3): the database's name and bindings, no records, code or secrets. The bindings are
   * for the database that is there now: once a purge deleted it they reach nothing, not the next one of the name (story 14.42).
   */
  async getDatabaseBindings(sandboxId: string): Promise<SandboxDatabaseBindings | null> {
    const handle = await this.call<{ name: string; sandboxId: string; life: string } | null>(sandboxId, { op: "getDatabaseHandle", sandboxId });
    if (!handle) return null;
    const platform = new DurableSandboxPlatform(this.namespace, this.project, { now: () => this.nowFn(), life: handle.life });
    return {
      name: handle.name,
      sandboxId: handle.sandboxId,
      rawD1: platform.remoteD1(sandboxId, "raw"),
      d1Binding: platform.remoteD1(sandboxId, "guarded"),
      platform,
    };
  }

  async getSandbox(sandboxId: string): Promise<{ worker: SandboxWorkerRecord | null; d1: SandboxDatabaseRecord | null } | null> {
    const found = await this.call<{ worker: SandboxWorkerRecord | null; d1: PlainDatabase | null } | null>(sandboxId, { op: "getSandbox", sandboxId });
    return found ? { worker: found.worker, d1: this.withDatabase(sandboxId, found.d1) } : null;
  }

  async getSandboxUsage(sandboxId: string, nowMs?: number): Promise<SandboxUsage> {
    return this.call<SandboxUsage>(sandboxId, { op: "getSandboxUsage", sandboxId, ...(nowMs !== undefined ? { atMs: nowMs } : {}) });
  }

  /** Each sandbox is its own Durable Object, so there is no list here: Studio's studio_sandboxes rows are the index. */
  listActiveSandboxes(): SandboxWorkerRecord[] {
    return [];
  }

  async ensureDatabase(sandboxId: string): Promise<SandboxDatabaseRecord> {
    return this.withDatabase(sandboxId, await this.call<PlainDatabase>(sandboxId, { op: "ensureDatabase", sandboxId }))!;
  }

  /**
   * Story 11.25: the project's test store (`<project>/test`), created or rebuilt for `schemaSql` and kept for another
   * idle period, with its database's bindings (read through getDatabaseBindings, as a preview store's are).
   */
  async ensureTestStore(
    schemaSql: string[] | null,
    uniqueId?: string,
  ): Promise<{ created: boolean; rebuilt: boolean; status: TestStoreStatus; bindings: SandboxDatabaseBindings }> {
    const sandboxId = TEST_STORE_SANDBOX_ID;
    const { created, rebuilt, ...status } = await this.call<{ created: boolean; rebuilt: boolean } & TestStoreStatus>(sandboxId, {
      op: "ensureTestStore",
      sandboxId,
      project: this.project,
      schemaSql,
      ...(uniqueId !== undefined ? { uniqueId } : {}),
    });
    const bindings = await this.getDatabaseBindings(sandboxId);
    if (!bindings) throw new Error(`The test store of project "${this.project}" has no database`);
    return { created, rebuilt, status, bindings };
  }

  /** Story 11.25: whether the project's test store is there, and until when. */
  async testStoreStatus(): Promise<TestStoreStatus> {
    return this.call<TestStoreStatus>(TEST_STORE_SANDBOX_ID, { op: "testStoreStatus", sandboxId: TEST_STORE_SANDBOX_ID });
  }

  async applyMigration(sandboxId: string, migration: { name: string; sql: string; sha256: string }): Promise<void> {
    await this.call(sandboxId, { op: "applyMigration", sandboxId, migration });
  }

  async putStoredGraph(
    sandboxId: string,
    workspaceId: string,
    graphId: string,
    graphJson: string,
    graphHash?: string,
  ): Promise<{ graphId: string; updatedAt: string }> {
    return this.call(sandboxId, { op: "putStoredGraph", sandboxId, workspaceId, graphId, graphJson, ...(graphHash !== undefined ? { graphHash } : {}) });
  }

  async putScheduleRows(sandboxId: string, schedules: Array<Record<string, unknown>>): Promise<{ count: number; updatedAt: string }> {
    return this.call(sandboxId, { op: "putScheduleRows", sandboxId, schedules });
  }

  async putWorker(input: SandboxPutWorkerInput): Promise<SandboxWorkerRecord> {
    // A custom handler is an in-process test hook; a sandbox in a Durable Object runs the platform's own app routes.
    const { customHandler: _handler, ...plain } = input;
    return this.call<SandboxWorkerRecord>(input.sandboxId, { op: "putWorker", input: plain });
  }

  async putSecret(dispatchNamespace: string, sandboxId: string, secretName: string, secretValue: string): Promise<SandboxWorkerRecord> {
    return this.call<SandboxWorkerRecord>(sandboxId, { op: "putSecret", dispatchNamespace, sandboxId, secretName, secretValue });
  }

  async updateWorkerHashes(dispatchNamespace: string, sandboxId: string, hashes: { buildHash?: string; codeHash?: string; graphHash?: string }): Promise<void> {
    await this.call(sandboxId, { op: "updateWorkerHashes", dispatchNamespace, sandboxId, hashes });
  }

  async setSandboxEnd(sandboxId: string, expiresAt: string): Promise<void> {
    await this.call(sandboxId, { op: "setSandboxEnd", sandboxId, expiresAt });
  }

  async setDatabaseGraphHash(sandboxId: string, graphHash: string): Promise<void> {
    await this.call(sandboxId, { op: "setDatabaseGraphHash", sandboxId, graphHash });
  }

  /** Story 16.7: makes the sandbox look again whether its organization is suspended; true when it does not answer now. */
  async refreshStopped(sandboxId: string): Promise<boolean> {
    return this.call<boolean>(sandboxId, { op: "refreshStopped", project: this.project });
  }

  async destroySandbox(dispatchNamespace: string, sandboxId: string): Promise<{ removedWorker: boolean; removedDatabase: boolean }> {
    return this.call(sandboxId, { op: "destroySandbox", dispatchNamespace, sandboxId });
  }

  async dispatchRequest(request: Request, options?: number | { dispatchNamespace?: string; now?: number }): Promise<Response> {
    const sandboxId = extractSandboxIdFromRequest(request);
    if (!sandboxId) {
      return new Response(
        JSON.stringify({
          error: {
            code: "SANDBOX_NOT_FOUND",
            message: `Could not resolve sandboxId from hostname (<sandboxId>${SANDBOX_HOST_SUFFIX}) or x-px-sandbox-id header.`,
          },
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    }
    const opts = typeof options === "object" && options !== null ? options : undefined;
    const nowMs = typeof options === "number" ? options : typeof opts?.now === "number" ? opts.now : this.nowFn();
    return this.stub(sandboxId).dispatch(request, nowMs, opts?.dispatchNamespace);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Which platform Studio uses.

export class StudioSandboxConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioSandboxConfigError";
  }
}

export interface StudioSandboxEnv {
  SANDBOX_DO?: SandboxDoNamespace;
  /** "memory": the in-memory platform of one isolate (tests and local harnesses only; refused outside test/development). */
  PX_SANDBOX_PLATFORM?: string;
  PX_ENVIRONMENT?: string;
}

/**
 * The hosted sandbox platform for a project: its Durable Objects (SANDBOX_DO), or, only with PX_SANDBOX_PLATFORM=memory
 * and PX_ENVIRONMENT test or development, the given in-memory platform. Anything else is a configuration error: Studio
 * never falls back to per-isolate memory, where requests on another isolate would not find the sandbox.
 */
export function selectSandboxPlatform(env: StudioSandboxEnv, project: string, memory: () => SandboxDispatchPlatform): SandboxPlatform {
  const requested = (env.PX_SANDBOX_PLATFORM ?? "").trim().toLowerCase();
  if (requested === "memory") {
    const environment = (env.PX_ENVIRONMENT ?? "").trim().toLowerCase();
    if (environment !== "test" && environment !== "development") {
      throw new StudioSandboxConfigError(
        `PX_SANDBOX_PLATFORM=memory is refused unless PX_ENVIRONMENT is "test" or "development" (it is ${environment ? `"${environment}"` : "unset"})`,
      );
    }
    return memory();
  }
  if (requested !== "" && requested !== "durable-object") {
    throw new StudioSandboxConfigError(`PX_SANDBOX_PLATFORM must be "durable-object" or "memory", not "${requested}"`);
  }
  if (!env.SANDBOX_DO) {
    throw new StudioSandboxConfigError("the SANDBOX_DO Durable Object binding is missing: the hosted sandbox needs it");
  }
  return new DurableSandboxPlatform(env.SANDBOX_DO, project);
}
