import { applyMigration } from "@tangebricks/sdk";
import { checkControlPlaneSignature, ensureTelemetryTables } from "@tangebricks/telemetry";
import type { D1Like, D1Result, D1Statement } from "@tangebricks/sdk";
import { APP_WORKSPACE, GRAPH_MIGRATIONS, GRAPH_TABLE, TELEMETRY_MIGRATION } from "./worker/graph-run.ts";
import { migrationKey } from "./migration-key.ts";
import { SANDBOX_HOST_SUFFIX } from "./sandbox-host.ts";
import { addsToStorage } from "./storage-writes.ts";

export const SANDBOX_DAILY_REQUEST_LIMIT = 10_000;
export const SANDBOX_DAILY_REQUEST_QUOTA = SANDBOX_DAILY_REQUEST_LIMIT;
export const SANDBOX_D1_MAX_ROWS = 10_000;
export const SANDBOX_D1_ROW_CAP = SANDBOX_D1_MAX_ROWS;
export const SANDBOX_D1_MAX_BYTES = 25 * 1024 * 1024; // 25 MB
export const SANDBOX_D1_BYTES_CAP = SANDBOX_D1_MAX_BYTES;
/**
 * Story 11.25: a project's test store (the `test` kind of the sandbox Durable Object, where test runs write) has a
 * tighter cap than a preview sandbox, and is deleted after this long without a test run.
 */
export const TEST_STORE_MAX_ROWS = 5_000;
export const TEST_STORE_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
export const TEST_STORE_IDLE_MS = 72 * 60 * 60 * 1000; // 72 h
export const SANDBOX_TTL_DAYS = 7;
export const SANDBOX_TTL_MS = SANDBOX_TTL_DAYS * 24 * 60 * 60 * 1000; // 7 days
export const SANDBOX_OUTBOUND_RPM_LIMIT = 60;
export const SANDBOX_OUTBOUND_RATE_LIMIT_PER_MIN = SANDBOX_OUTBOUND_RPM_LIMIT;
export const DEFAULT_SANDBOX_DISPATCH_NAMESPACE = "px-sandbox-preview";

export type SandboxGuardrailCode =
  | "SANDBOX_QUOTA_EXCEEDED"
  | "SANDBOX_STORAGE_CAP_EXCEEDED"
  | "SANDBOX_EXPIRED"
  | "SANDBOX_OUTBOUND_RATE_LIMITED"
  | "SANDBOX_LIVE_PAYMENTS_BLOCKED"
  | "SANDBOX_SSRF_BLOCKED"
  | "SANDBOX_NOT_FOUND";
export type SandboxErrorCode = SandboxGuardrailCode;

export class SandboxGuardrailError extends Error {
  readonly code: SandboxGuardrailCode;
  readonly status: 403 | 404 | 410 | 429;

  constructor(code: SandboxGuardrailCode, status: 403 | 404 | 410 | 429, message: string) {
    super(message);
    this.name = "SandboxGuardrailError";
    this.code = code;
    this.status = status;
  }

  toResponse(): Response {
    return new Response(
      JSON.stringify({
        error: {
          code: this.code,
          message: this.message,
          upgradeCta: "Move to my Cloudflare account",
          dailyLimit: SANDBOX_DAILY_REQUEST_LIMIT,
          maxRows: SANDBOX_D1_MAX_ROWS,
          maxBytes: SANDBOX_D1_MAX_BYTES,
        },
      }),
      {
        status: this.status,
        headers: { "content-type": "application/json" },
      },
    );
  }
}

const LIVE_PAYMENT_KEY_PATTERNS: readonly RegExp[] = [
  /\bsk_live_[A-Za-z0-9_]+\b/i,
  /\brk_live_[A-Za-z0-9_]+\b/i,
  /\bpk_live_[A-Za-z0-9_]+\b/i,
  /\bwhsec_live_[A-Za-z0-9_]+\b/i,
  /\bcfsk_ma_prod_[A-Za-z0-9_]+\b/i,
  /\bcf_live_[A-Za-z0-9_]+\b/i,
  /\blive_cashfree_[A-Za-z0-9_]+\b/i,
];

const LIVE_PAYMENT_HOSTS: readonly string[] = ["api.cashfree.com", "payout.cashfree.com", "checkout.stripe.com"];

/** Controls and format characters nobody sees, such as a zero-width space. Spaces and line breaks are looked at apart. */
const UNSEEN = /(?![\t\n\v\f\r])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** What the `Basic` values in a text say when they are decoded. */
function basicCredentials(text: string): string[] {
  return [...text.matchAll(/\bBasic\s+([A-Za-z0-9+/_-]+)/gi)].map(([, encoded]) => {
    try {
      return atob(encoded!.replace(/-/g, "+").replace(/_/g, "/"));
    } catch {
      return "";
    }
  });
}

/** The forms a payment key in this value can be read in: as written, without unseen characters, without spaces, decoded. */
function readingsOf(value: string): string[] {
  const visible = value.replace(UNSEEN, "").normalize("NFKC").trim();
  const withoutScheme = visible.replace(/^(?:Authorization:\s*)?(?:(?:Bearer|Basic|Token)\s+)+/i, "");
  return [value.trim(), visible, withoutScheme.replace(/\s+/g, ""), ...basicCredentials(visible)];
}

export function isLivePaymentCredential(secretNameOrRef: string, secretValue: string): { blocked: boolean; reason?: string } {
  const readings = readingsOf(secretValue);
  for (const pattern of LIVE_PAYMENT_KEY_PATTERNS) {
    if (readings.some((reading) => pattern.test(reading))) {
      return {
        blocked: true,
        reason: `Live payment credential detected in "${secretNameOrRef}". Hosted sandboxes only permit test/sandbox credentials (e.g. sk_test_*). Move to your Cloudflare account (BYOC) to use live payment keys.`,
      };
    }
  }
  const lowerName = secretNameOrRef.toLowerCase();
  if (
    (lowerName.includes("stripe") || lowerName.includes("cashfree") || lowerName.includes("payment")) &&
    readings.some((reading) => /^["'`]*live_|[\s:=]live_(?=[A-Za-z]*\d)[A-Za-z0-9]{6,}|_prod_/i.test(reading))
  ) {
    return {
      blocked: true,
      reason: `Live payment credential detected in "${secretNameOrRef}". Hosted sandboxes only permit test/sandbox credentials.`,
    };
  }
  return { blocked: false };
}

export function assertNoLivePaymentCredential(secretNameOrRef: string, secretValue: string): void {
  const check = isLivePaymentCredential(secretNameOrRef, secretValue);
  if (check.blocked) {
    throw new SandboxGuardrailError(
      "SANDBOX_LIVE_PAYMENTS_BLOCKED",
      403,
      check.reason ?? "Live payment credentials (sk_live_*, Cashfree production keys) are blocked in hosted sandboxes.",
    );
  }
}

export function inspectOutboundPaymentAndSsrf(
  inputUrl: string | URL,
  init?: RequestInit,
): { blocked: false } | { blocked: true; error: SandboxGuardrailError } {
  let parsed: URL;
  try {
    parsed = typeof inputUrl === "string" ? new URL(inputUrl) : inputUrl;
  } catch {
    return {
      blocked: true,
      error: new SandboxGuardrailError("SANDBOX_SSRF_BLOCKED", 403, `Invalid outbound URL "${String(inputUrl)}" in sandbox environment.`),
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "169.254.169.254" ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    host.endsWith(".internal") ||
    host.endsWith(".local")
  ) {
    return {
      blocked: true,
      error: new SandboxGuardrailError(
        "SANDBOX_SSRF_BLOCKED",
        403,
        `Outbound request to private/loopback/metadata host "${host}" is blocked in hosted sandbox.`,
      ),
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      blocked: true,
      error: new SandboxGuardrailError("SANDBOX_SSRF_BLOCKED", 403, `Outbound request in hosted sandbox must use https: (received "${parsed.protocol}").`),
    };
  }

  // Inspect headers and body for live payment credentials
  const headerEntries: Array<[string, string]> = [];
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => headerEntries.push([k, v]));
    } else if (Array.isArray(init.headers)) {
      for (const pair of init.headers) {
        if (Array.isArray(pair) && pair.length >= 2) {
          headerEntries.push([String(pair[0]), String(pair[1])]);
        }
      }
    } else {
      for (const [k, v] of Object.entries(init.headers)) {
        if (v !== undefined) headerEntries.push([k, String(v)]);
      }
    }
  }

  let hasTestCredential = false;
  for (const [k, v] of headerEntries) {
    const check = isLivePaymentCredential(k, v);
    if (check.blocked) {
      return {
        blocked: true,
        error: new SandboxGuardrailError(
          "SANDBOX_LIVE_PAYMENTS_BLOCKED",
          403,
          check.reason ?? "Outbound request carrying live payment credentials (sk_live_*) is blocked in hosted sandbox.",
        ),
      };
    }
    if (/\b(?:sk_test_|rk_test_|pk_test_|cfsk_ma_test_)/i.test(v)) {
      hasTestCredential = true;
    }
  }

  if (typeof init?.body === "string") {
    const bodyCheck = isLivePaymentCredential("request_body", init.body);
    if (bodyCheck.blocked) {
      return {
        blocked: true,
        error: new SandboxGuardrailError(
          "SANDBOX_LIVE_PAYMENTS_BLOCKED",
          403,
          bodyCheck.reason ?? "Outbound request body containing live payment credentials is blocked in hosted sandbox.",
        ),
      };
    }
  }

  if (LIVE_PAYMENT_HOSTS.includes(host)) {
    return {
      blocked: true,
      error: new SandboxGuardrailError(
        "SANDBOX_LIVE_PAYMENTS_BLOCKED",
        403,
        `Outbound request to live payment gateway host "${host}" is blocked in hosted sandbox. Use sandbox/test endpoints or move to your Cloudflare account (BYOC).`,
      ),
    };
  }

  if (
    host === "api.stripe.com" &&
    (parsed.pathname.startsWith("/v1/charges") ||
      parsed.pathname.startsWith("/v1/payment_intents") ||
      parsed.pathname.startsWith("/v1/checkout/sessions") ||
      parsed.pathname.startsWith("/v1/Transfers")) &&
    !hasTestCredential
  ) {
    return {
      blocked: true,
      error: new SandboxGuardrailError(
        "SANDBOX_LIVE_PAYMENTS_BLOCKED",
        403,
        `Outbound request to Stripe charge endpoint "${parsed.pathname}" requires an explicit sk_test_* key in hosted sandbox.`,
      ),
    };
  }

  return { blocked: false };
}

export interface SandboxStorageCapOptions {
  maxRows?: number;
  maxBytes?: number;
  /** The refusal's message (the default names a preview sandbox's limits and the move to the user's own account). */
  capMessage?: string;
  initialRows?: number;
  initialBytes?: number;
}

export interface SandboxStorageStats {
  totalRows: number;
  totalBytes: number;
  maxRows: number;
  maxBytes: number;
}

export interface GuardedSandboxD1 extends D1Like {
  getStorageStats(): Promise<SandboxStorageStats>;
  setSimulatedStorageStats(stats: { totalRows?: number; totalBytes?: number }): void;
}

export function wrapSandboxD1WithStorageCap(underlyingDb: D1Like, options: SandboxStorageCapOptions = {}): GuardedSandboxD1 {
  const maxRows = options.maxRows ?? SANDBOX_D1_MAX_ROWS;
  const maxBytes = options.maxBytes ?? SANDBOX_D1_MAX_BYTES;
  let simulatedRows: number | null = options.initialRows ?? null;
  let simulatedBytes: number | null = options.initialBytes ?? null;

  async function measureStorageStats(): Promise<SandboxStorageStats> {
    let totalBytes = simulatedBytes ?? 0;
    let totalRows = simulatedRows ?? 0;

    if (simulatedBytes === null) {
      try {
        const pageCountRow = await underlyingDb.prepare("PRAGMA page_count").first<{ page_count?: number }>();
        const pageSizeRow = await underlyingDb.prepare("PRAGMA page_size").first<{ page_size?: number }>();
        const pageCount = Number(pageCountRow?.page_count ?? 0);
        const pageSize = Number(pageSizeRow?.page_size ?? 4096);
        if (pageCount > 0 && pageSize > 0) {
          totalBytes = pageCount * pageSize;
        }
      } catch {
        // Fallback if underlying D1 mock does not support PRAGMA
      }
    }

    if (simulatedRows === null) {
      try {
        const tablesRes = await underlyingDb
          // `_` is a LIKE wildcard: escaped, so only the real sqlite_ and _cf_ tables are left out (not, say, xcfy_items).
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")
          .all<{ name: string }>();
        let sum = 0;
        for (const tbl of tablesRes.results ?? []) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tbl.name)) continue;
          const cntRow = await underlyingDb.prepare(`SELECT COUNT(*) AS cnt FROM "${tbl.name}"`).first<{ cnt?: number }>();
          sum += Number(cntRow?.cnt ?? 0);
        }
        totalRows = sum;
      } catch {
        // Fallback if underlying D1 mock does not expose sqlite_master
      }
    }

    return {
      totalRows,
      totalBytes,
      maxRows,
      maxBytes,
    };
  }

  async function assertWithinStorageCap(sql: string): Promise<void> {
    if (!addsToStorage(sql)) {
      return;
    }
    const stats = await measureStorageStats();
    if (stats.totalRows >= maxRows || stats.totalBytes >= maxBytes) {
      throw new SandboxGuardrailError(
        "SANDBOX_STORAGE_CAP_EXCEEDED",
        403,
        options.capMessage ?? "Sandbox D1 storage cap (10,000 rows / 25 MB) reached. Move to your Cloudflare account to continue.",
      );
    }
  }

  const underlyingOf = new WeakMap<D1Statement, { stmt: D1Statement; sql: string }>();

  function wrapStatement(stmt: D1Statement, sql: string): D1Statement {
    const wrapped: D1Statement = {
      bind(...values: unknown[]): D1Statement {
        return wrapStatement(stmt.bind(...values), sql);
      },
      async first<T = unknown>(): Promise<T | null> {
        await assertWithinStorageCap(sql);
        return stmt.first<T>();
      },
      async run(): Promise<D1Result> {
        await assertWithinStorageCap(sql);
        return stmt.run();
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        await assertWithinStorageCap(sql);
        return stmt.all<T>();
      },
    };
    underlyingOf.set(wrapped, { stmt, sql });
    return wrapped;
  }

  return {
    prepare(sql: string): D1Statement {
      return wrapStatement(underlyingDb.prepare(sql), sql);
    },
    exec: async (sql: string) => {
      await assertWithinStorageCap(sql);
      return underlyingDb.prepare(sql).run();
    },
    async batch<T = unknown>(statements: D1Statement[]): Promise<D1Result<T>[]> {
      // Story 8.15: the cap is checked for every write first, then the batch runs as one underlying batch, so a database
      // that runs a batch in one transaction (the sandbox's Durable Object) keeps all of it or none of it.
      const underlying = statements.map((s) => underlyingOf.get(s));
      if (underlying.every((u) => u !== undefined)) {
        // Nothing is written between the checks, so one of them says it for all.
        const write = underlying.find((u) => addsToStorage(u!.sql));
        if (write) await assertWithinStorageCap(write.sql);
        return (await underlyingDb.batch(underlying.map((u) => u!.stmt))) as unknown as D1Result<T>[];
      }
      const results: D1Result<T>[] = [];
      for (const s of statements) {
        results.push((await s.run()) as unknown as D1Result<T>);
      }
      return results;
    },
    getStorageStats: measureStorageStats,
    setSimulatedStorageStats(stats) {
      if (stats.totalRows !== undefined) simulatedRows = stats.totalRows;
      if (stats.totalBytes !== undefined) simulatedBytes = stats.totalBytes;
    },
  };
}

export interface SandboxOutboundRateLimiterOptions {
  maxRequestsPerMinute?: number;
  now?: () => number;
  baseFetch?: typeof fetch;
}

export function createSandboxOutboundFetch(options: {
  sandboxId: string;
  maxRequestsPerMinute?: number;
  now?: () => number;
  baseFetch?: typeof fetch;
  windowMap?: Map<string, number[]>;
}): typeof fetch {
  const limit = options.maxRequestsPerMinute ?? SANDBOX_OUTBOUND_RPM_LIMIT;
  const nowFn = options.now ?? (() => Date.now());
  const windowMap = options.windowMap ?? new Map<string, number[]>();
  const underlyingFetch =
    options.baseFetch ??
    (async (_input: Request | string | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true, sandboxOutbound: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));

  return async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    const paymentAndSsrf = inspectOutboundPaymentAndSsrf(urlStr, init);
    if (paymentAndSsrf.blocked) {
      return paymentAndSsrf.error.toResponse();
    }

    const nowMs = nowFn();
    const cutoff = nowMs - 60_000;
    const prevTimestamps = windowMap.get(options.sandboxId) ?? [];
    const activeTimestamps = prevTimestamps.filter((ts) => ts > cutoff);
    if (activeTimestamps.length >= limit) {
      windowMap.set(options.sandboxId, activeTimestamps);
      const err = new SandboxGuardrailError(
        "SANDBOX_OUTBOUND_RATE_LIMITED",
        429,
        `Sandbox outbound request rate limit (${limit} requests/min) exceeded for "${options.sandboxId}".`,
      );
      return err.toResponse();
    }

    activeTimestamps.push(nowMs);
    windowMap.set(options.sandboxId, activeTimestamps);
    return underlyingFetch(input, init);
  };
}

export interface SandboxWorkerRecord {
  sandboxId: string;
  dispatchNamespace: string;
  projectId: string;
  versionId: string;
  buildHash: string;
  codeHash: string;
  graphHash: string;
  code: string;
  databaseId: string;
  databaseName: string;
  pxConnKey: string;
  telemetryHmacKey: string;
  secrets: Record<string, string>;
  cronTriggers: string[];
  queues: string[];
  workflows: Array<{ name: string; className: string }>;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  customHandler?: (request: Request, env: Record<string, unknown>) => Response | Promise<Response>;
}

export interface SandboxDatabaseRecord {
  uuid: string;
  name: string;
  sandboxId: string;
  appliedMigrations: Array<{
    name: string;
    sql: string;
    sha256: string;
    appliedAt: string;
  }>;
  /** Keyed by graph id for app-wide graphs, by `<workspace>:<id>` for any other workspace (storedGraphKey). */
  graphs: Record<string, { graph: string; updatedAt: string; workspaceId?: string }>;
  schedules: Array<Record<string, unknown>>;
  graphHash?: string;
  d1Binding: GuardedSandboxD1;
  rawD1: D1Like;
  createdAt: string;
}

/** How a stored graph is keyed in a database record: app-wide graphs by their id, a workspace's own as `<workspace>:<id>`. */
export function storedGraphKey(workspaceId: string, graphId: string): string {
  return workspaceId === APP_WORKSPACE ? graphId : `${workspaceId}:${graphId}`;
}

/** SQLite-style comparison of one cell against a bound value: numeric when either side is a number and both convert. */
function matchesSqlComparison(cell: unknown, op: string, value: unknown): boolean {
  if (cell === null || cell === undefined || value === null || value === undefined) return false;
  if (op === "LIKE") {
    const pattern = String(value)
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/%/g, ".*")
      .replace(/_/g, ".");
    return new RegExp(`^${pattern}$`, "is").test(String(cell));
  }
  const numeric =
    (typeof cell === "number" || typeof value === "number") &&
    String(cell).trim() !== "" &&
    String(value).trim() !== "" &&
    Number.isFinite(Number(cell)) &&
    Number.isFinite(Number(value));
  const a: number | string = numeric ? Number(cell) : String(cell);
  const b: number | string = numeric ? Number(value) : String(value);
  if (op === ">") return a > b;
  if (op === "<") return a < b;
  return a === b;
}

/**
 * The simple `"col" op ?N` clauses (joined by AND) of a statement's WHERE: `=`, `>`, `<` and
 * `CAST("col" AS TEXT) LIKE ?N`, the shapes the data browser compiles. `complete` is false when the WHERE also holds
 * a clause of another shape (left to the special cases around it).
 */
function parseSimpleWhere(sql: string, bound: unknown[]): { present: boolean; complete: boolean; matches: (row: Record<string, unknown>) => boolean } {
  const where = sql.match(/\bWHERE\s+([\s\S]+?)(?:\s+ORDER\s+BY\b|\s+GROUP\s+BY\b|\s+LIMIT\b|\s*;|$)/i);
  if (!where) return { present: false, complete: true, matches: () => true };
  const tests: Array<(row: Record<string, unknown>) => boolean> = [];
  let complete = true;
  for (const part of where[1]!.split(/\s+AND\s+/i)) {
    const m = part.trim().match(/^(?:CAST\(\s*)?["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?(?:\s+AS\s+TEXT\s*\))?\s*(=|>|<|LIKE)\s*\?(\d+)$/i);
    const value = m ? bound[Number(m[3]) - 1] : undefined;
    if (!m || value === undefined) {
      complete = false;
      continue;
    }
    const column = m[1]!;
    const op = m[2]!.toUpperCase();
    tests.push((row) => matchesSqlComparison(row[column], op, value));
  }
  return { present: true, complete, matches: (row) => tests.every((t) => t(row)) };
}

/** Keeps the rows that satisfy the statement's simple WHERE clauses (see `parseSimpleWhere`). */
function applySimpleWhereClauses(rows: Array<Record<string, unknown>>, sql: string, bound: unknown[]): Array<Record<string, unknown>> {
  return rows.filter(parseSimpleWhere(sql, bound).matches);
}

function createLightweightInMemoryD1(): D1Like {
  const tables = new Map<string, Array<Record<string, unknown>>>();
  const tableSchemas = new Map<
    string,
    Array<{
      cid: number;
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
      pk: number;
    }>
  >();
  let simulatedPageCount = 4;
  const pageSize = 4096;

  function ensureTable(name: string, createSql?: string): Array<Record<string, unknown>> {
    let rows = tables.get(name);
    if (!rows) {
      rows = [];
      tables.set(name, rows);
    }
    if (createSql && !tableSchemas.has(name)) {
      const openIdx = createSql.indexOf("(");
      const closeIdx = createSql.lastIndexOf(")");
      if (openIdx >= 0 && closeIdx > openIdx) {
        const body = createSql.slice(openIdx + 1, closeIdx);
        const colDefs: Array<{
          cid: number;
          name: string;
          type: string;
          notnull: number;
          dflt_value: unknown;
          pk: number;
        }> = [];
        const lines = body.split(",\n").flatMap((part) => part.split(/,\s*(?=["`A-Za-z_])/));
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || /^(?:PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(line)) {
            continue;
          }
          const colMatch = line.match(/^["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s+([A-Za-z]+)/);
          if (colMatch) {
            const colName = colMatch[1]!;
            const colType = colMatch[2]!.toUpperCase();
            if (colDefs.some((c) => c.name === colName)) continue;
            colDefs.push({
              cid: colDefs.length,
              name: colName,
              type: colType,
              notnull: /\bNOT\s+NULL\b/i.test(line) ? 1 : 0,
              dflt_value: null,
              pk: /\bPRIMARY\s+KEY\b/i.test(line) || colName === "id" ? 1 : 0,
            });
          }
        }
        if (colDefs.length > 0) {
          tableSchemas.set(name, colDefs);
        }
      }
    }
    return rows;
  }

  function getTableInfo(name: string) {
    const schema = tableSchemas.get(name);
    const rows = tables.get(name) ?? [];
    const seen = new Map<
      string,
      {
        cid: number;
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
        pk: number;
      }
    >();
    for (const c of schema ?? []) {
      seen.set(c.name, c);
    }
    for (const r of rows) {
      for (const [k, v] of Object.entries(r)) {
        if (!seen.has(k)) {
          seen.set(k, {
            cid: seen.size,
            name: k,
            type: typeof v === "number" ? "INTEGER" : "TEXT",
            notnull: k === "workspace_id" || k === "id" ? 1 : 0,
            dflt_value: null,
            pk: k === "id" ? 1 : 0,
          });
        }
      }
    }
    if (seen.size === 0 && name.startsWith("ent_")) {
      return [
        { cid: 0, name: "id", type: "TEXT", notnull: 1, dflt_value: null, pk: 1 },
        { cid: 1, name: "workspace_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
        { cid: 2, name: "title", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
        { cid: 3, name: "status", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
        { cid: 4, name: "created_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
        { cid: 5, name: "updated_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      ];
    }
    return [...seen.values()];
  }

  function makeStatement(sql: string, bound: unknown[] = []): D1Statement {
    return {
      bind(...values: unknown[]): D1Statement {
        return makeStatement(sql, values);
      },
      async first<T = unknown>(): Promise<T | null> {
        const trimmed = sql.trim();
        if (/^PRAGMA\s+page_count/i.test(trimmed)) {
          return { page_count: simulatedPageCount } as unknown as T;
        }
        if (/^PRAGMA\s+page_size/i.test(trimmed)) {
          return { page_size: pageSize } as unknown as T;
        }
        if (/COUNT\(\*\)\s+AS\s+(?:cnt|total)/i.test(trimmed)) {
          const m = trimmed.match(/FROM\s+["`]?([A-Za-z0-9_]+)["`]?/i);
          const tbl = m?.[1] ?? "";
          let rows = tables.get(tbl) ?? [];
          if (/WHERE\s+["`]?workspace_id["`]?\s*=\s*\?(?:1)?/i.test(trimmed) && bound.length > 0) {
            rows = rows.filter((r) => r.workspace_id === bound[0]);
          }
          rows = applySimpleWhereClauses(rows, trimmed, bound);
          return { cnt: rows.length, total: rows.length } as unknown as T;
        }
        const allRes = await this.all<T>();
        return allRes.results[0] ?? null;
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const trimmed = sql.trim();
        const createMatches = trimmed.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z0-9_]+)["`]?/gi);
        for (const m of createMatches) {
          ensureTable(m[1]!, trimmed);
        }
        const dropMatches = trimmed.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?([A-Za-z0-9_]+)["`]?/gi);
        for (const m of dropMatches) {
          tables.delete(m[1]!);
          tableSchemas.delete(m[1]!);
        }
        // A table rebuild: ALTER TABLE a RENAME TO b moves the rows and the schema.
        const renameMatch = trimmed.match(/^ALTER\s+TABLE\s+["`]?([A-Za-z0-9_]+)["`]?\s+RENAME\s+TO\s+["`]?([A-Za-z0-9_]+)["`]?/i);
        if (renameMatch) {
          const [, from, to] = renameMatch as unknown as [string, string, string];
          tables.set(to, tables.get(from) ?? []);
          tables.delete(from);
          const schema = tableSchemas.get(from);
          tableSchemas.delete(from);
          if (schema) tableSchemas.set(to, schema);
          return { results: [], success: true, meta: { changes: 0 } };
        }
        // INSERT INTO t (c1, ...) SELECT e1, ... FROM src: each expression is a column of src or a quoted literal.
        const insertSelectMatch = trimmed.match(
          /^INSERT\s+(?:OR\s+REPLACE\s+|OR\s+IGNORE\s+)?INTO\s+["`]?([A-Za-z0-9_]+)["`]?\s*\(([^)]+)\)\s*SELECT\s+([\s\S]+?)\s+FROM\s+["`]?([A-Za-z0-9_]+)["`]?\s*;?$/i,
        );
        if (insertSelectMatch) {
          const [, tbl, colsRaw, exprsRaw, src] = insertSelectMatch as unknown as [string, string, string, string, string];
          const cols = colsRaw.split(",").map((c) => c.trim().replace(/^["`]|["`]$/g, ""));
          const exprs = exprsRaw.split(",").map((e) => e.trim());
          const list = ensureTable(tbl);
          for (const source of tables.get(src) ?? []) {
            const row: Record<string, unknown> = {};
            cols.forEach((col, i) => {
              const expr = exprs[i] ?? "NULL";
              row[col] = /^'.*'$/.test(expr) ? expr.slice(1, -1) : (source[expr.replace(/^["`]|["`]$/g, "")] ?? null);
            });
            list.push(row);
          }
          return { results: [], success: true, meta: { changes: (tables.get(src) ?? []).length } };
        }
        const insertMatch = trimmed.match(
          /^INSERT\s+(?:OR\s+REPLACE\s+|OR\s+IGNORE\s+)?INTO\s+["`]?([A-Za-z0-9_]+)["`]?\s*(?:\(([^)]+)\))?(?:\s+VALUES\s*\(([^)]*)\))?/i,
        );
        if (insertMatch) {
          const tbl = insertMatch[1]!;
          const colsRaw = insertMatch[2];
          const valsRaw = insertMatch[3];
          const cols = colsRaw ? colsRaw.split(",").map((c) => c.trim().replace(/^["`]|["`]$/g, "")) : ["id", "value"];
          const parsedLiterals =
            bound.length === 0 && valsRaw
              ? valsRaw.split(",").map((v) => {
                  const t = v.trim();
                  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
                    return t.slice(1, -1);
                  }
                  if (/^-?\d+(?:\.\d+)?$/.test(t)) {
                    return Number(t);
                  }
                  if (t.toUpperCase() === "NULL") return null;
                  return t;
                })
              : [];
          const row: Record<string, unknown> = {};
          cols.forEach((col, i) => {
            row[col] = bound[i] !== undefined ? bound[i] : (parsedLiterals[i] ?? null);
          });
          if (!row.created_at) row.created_at = new Date().toISOString();
          if (!row.updated_at) row.updated_at = new Date().toISOString();
          const list = ensureTable(tbl);
          if (row.id) {
            // the graph table is keyed (workspace_id, id); every other table here is keyed by id
            const existingIdx = list.findIndex((r) => r.id === row.id && (tbl !== GRAPH_TABLE || r.workspace_id === row.workspace_id));
            if (existingIdx >= 0) {
              list[existingIdx] = row;
            } else {
              list.push(row);
            }
          } else {
            list.push(row);
          }
          simulatedPageCount += 1;
        }
        const deleteMatch = trimmed.match(/^DELETE\s+FROM\s+["`]?([A-Za-z0-9_]+)["`]?/i);
        // UPDATE t SET "c" = ?N, ... WHERE <simple clauses>: only the matching rows change; a WHERE of another shape
        // changes nothing rather than every row.
        const updateMatch = trimmed.match(/^UPDATE\s+["`]?([A-Za-z0-9_]+)["`]?\s+SET\s+([\s\S]+?)\s+WHERE\s/i);
        if (updateMatch) {
          const tbl = updateMatch[1]!;
          const assignments: Array<[string, unknown]> = [];
          let assignable = true;
          for (const part of updateMatch[2]!.split(",")) {
            const m = part.trim().match(/^["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*=\s*\?(\d+)$/);
            if (!m) {
              assignable = false;
              break;
            }
            assignments.push([m[1]!, bound[Number(m[2]) - 1] ?? null]);
          }
          const where = parseSimpleWhere(trimmed, bound);
          let changes = 0;
          if (assignable && where.complete) {
            for (const row of tables.get(tbl) ?? []) {
              if (!where.matches(row)) continue;
              for (const [col, value] of assignments) row[col] = value;
              changes += 1;
            }
          }
          return { results: [], success: true, meta: { changes } };
        }
        if (deleteMatch) {
          const tbl = deleteMatch[1]!;
          const where = parseSimpleWhere(trimmed, bound);
          if (where.present && where.complete) {
            // Only the rows the WHERE names (e.g. `"workspace_id" = ?1 AND "id" = ?2`), never the whole table.
            tables.set(
              tbl,
              ensureTable(tbl).filter((r) => !where.matches(r)),
            );
          } else if (/WHERE\s+["`]?id["`]?\s*=\s*\?/i.test(trimmed) && bound.length > 0) {
            const list = ensureTable(tbl);
            tables.set(
              tbl,
              list.filter((r) => r.id !== bound[0]),
            );
          } else if (!where.present) {
            // DELETE with no WHERE clears the table, as SQL does.
            tables.set(tbl, []);
          }
          // A WHERE of a shape this emulator cannot evaluate deletes nothing rather than every row.
        }
        return {
          results: [],
          success: true,
          meta: { changes: 1 },
        };
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        const trimmed = sql.trim();
        const pragmaInfoMatch = trimmed.match(/^PRAGMA\s+table_info\(["`']?([A-Za-z0-9_]+)["`']?\)/i);
        if (pragmaInfoMatch) {
          const tbl = pragmaInfoMatch[1]!;
          return {
            results: getTableInfo(tbl) as unknown as T[],
            success: true,
            meta: { changes: 0 },
          };
        }
        if (trimmed.includes("FROM sqlite_master")) {
          const results = [...tables.keys()].filter((n) => !n.startsWith("sqlite_") && !n.startsWith("_cf_")).map((name) => ({ name })) as unknown as T[];
          return { results, success: true, meta: { changes: 0 } };
        }
        const fromMatch = trimmed.match(/FROM\s+["`]?([A-Za-z0-9_]+)["`]?/i);
        if (fromMatch) {
          const tbl = fromMatch[1]!;
          let rows = [...(tables.get(tbl) ?? [])];
          if (/WHERE\s+["`]?workspace_id["`]?\s*=\s*\?(?:1)?/i.test(trimmed) && bound.length > 0) {
            rows = rows.filter((r) => r.workspace_id === bound[0]);
          }
          if (/WHERE\s+["`]?id["`]?\s*=\s*\?(?:1)?/i.test(trimmed) && bound.length > 0) {
            rows = rows.filter((r) => r.id === bound[0]);
          }
          if (/WHERE\s+["`]?workspace_id["`]?\s*=\s*\?1\s+AND\s+["`]?id["`]?\s*=\s*\?2/i.test(trimmed) && bound.length >= 2) {
            rows = rows.filter((r) => r.workspace_id === bound[0] && r.id === bound[1]);
          }
          // runStoredGraph: `id = ?1 AND workspace_id IN (?2, '__app__')`, the run's own row before the app-wide one
          if (/workspace_id\s+IN\s*\(\s*\?2\s*,\s*'([^']+)'\s*\)/i.test(trimmed) && bound.length >= 2) {
            const app = trimmed.match(/workspace_id\s+IN\s*\(\s*\?2\s*,\s*'([^']+)'\s*\)/i)![1];
            rows = rows
              .filter((r) => r.workspace_id === bound[1] || r.workspace_id === app)
              .sort((a, b) => (a.workspace_id === bound[1] ? 0 : 1) - (b.workspace_id === bound[1] ? 0 : 1));
          }
          rows = applySimpleWhereClauses(rows, trimmed, bound);
          return { results: rows as unknown as T[], success: true, meta: { changes: 0 } };
        }
        return { results: [], success: true, meta: { changes: 0 } };
      },
    };
  }

  return {
    prepare(sql: string): D1Statement {
      return makeStatement(sql);
    },
    exec: async (sql: string) => makeStatement(sql).run(),
    async batch<T = unknown>(statements: D1Statement[]): Promise<D1Result<T>[]> {
      const out: D1Result<T>[] = [];
      for (const s of statements) {
        out.push((await s.run()) as unknown as D1Result<T>);
      }
      return out;
    },
  };
}

export interface DispatchWorkerStub {
  fetch(request: Request): Promise<Response>;
}

export interface DispatchNamespaceBinding {
  get(sandboxId: string): DispatchWorkerStub;
}

type MaybePromise<T> = T | Promise<T>;

/** A sandbox database's name and its two D1 bindings (raw, and guarded by the storage cap). */
export interface SandboxDatabaseBindings {
  name: string;
  sandboxId: string;
  rawD1: D1Like;
  d1Binding: GuardedSandboxD1;
  /** Story 14.42: the platform for this very database: it does nothing to a later one under the same name. */
  platform?: SandboxPlatform;
}

/** Sandbox ids are bare: `px_sbx_` names a sandbox's database, so an id that starts with it would be ambiguous. */
export function assertSandboxIdIsBare(sandboxId: string): void {
  if (sandboxId.startsWith("px_sbx_")) {
    throw new Error(`Sandbox id "${sandboxId}" must not start with "px_sbx_" (that prefix names a sandbox's database).`);
  }
}

export interface SandboxPutWorkerInput {
  dispatchNamespace: string;
  sandboxId: string;
  projectId: string;
  code: string;
  buildHash: string;
  codeHash: string;
  graphHash: string;
  cronTriggers?: string[];
  queues?: string[];
  workflows?: Array<{ name: string; className: string }>;
  secrets?: Record<string, string>;
  customHandler?: SandboxWorkerRecord["customHandler"];
}

/** What the hosted sandbox reports about its use: today's request count and its database's size (story 8.15). */
export interface SandboxUsage {
  hasWorker: boolean;
  dailyRequestsUsed: number;
  storage: SandboxStorageStats | null;
}

/**
 * Everything a hosted sandbox platform offers the provisioner and Studio (story 8.15). SandboxDispatchPlatform (in
 * memory, one isolate) answers synchronously where it can; the Durable Object backed platform in studio-api answers
 * every call with a promise, so callers always await. Records a caller receives are copies to read: a change goes
 * through a method (updateWorkerHashes, setDatabaseGraphHash), never by writing a field.
 */
export interface SandboxPlatform {
  setNow(now: () => number): void;
  now(): number;
  getWorker(dispatchNamespace: string, sandboxId: string): MaybePromise<SandboxWorkerRecord | null>;
  getDatabase(sandboxIdOrDbName: string): MaybePromise<SandboxDatabaseRecord | null>;
  getSandbox(sandboxId: string): MaybePromise<{ worker: SandboxWorkerRecord | null; d1: SandboxDatabaseRecord | null } | null>;
  /**
   * The sandbox database's bindings only (no Worker record, code or secrets): for callers that read or write its data.
   * Null when the sandbox has no database.
   */
  getDatabaseBindings(sandboxId: string): MaybePromise<SandboxDatabaseBindings | null>;
  getSandboxUsage(sandboxId: string, nowMs?: number): MaybePromise<SandboxUsage>;
  listActiveSandboxes(): MaybePromise<SandboxWorkerRecord[]>;
  ensureDatabase(sandboxId: string): Promise<SandboxDatabaseRecord>;
  applyMigration(sandboxId: string, migration: { name: string; sql: string; sha256: string }): Promise<void>;
  putStoredGraph(
    sandboxId: string,
    workspaceId: string,
    graphId: string,
    graphJson: string,
    graphHash?: string,
  ): Promise<{ graphId: string; updatedAt: string }>;
  putScheduleRows(sandboxId: string, schedules: Array<Record<string, unknown>>): Promise<{ count: number; updatedAt: string }>;
  putWorker(input: SandboxPutWorkerInput): Promise<SandboxWorkerRecord>;
  putSecret(dispatchNamespace: string, sandboxId: string, secretName: string, secretValue: string): MaybePromise<SandboxWorkerRecord>;
  updateWorkerHashes(dispatchNamespace: string, sandboxId: string, hashes: { buildHash?: string; codeHash?: string; graphHash?: string }): MaybePromise<void>;
  setDatabaseGraphHash(sandboxId: string, graphHash: string): MaybePromise<void>;
  /** A finished deploy gives the sandbox a new end. Nothing else moves it. Throws SANDBOX_NOT_FOUND when it is gone. */
  setSandboxEnd(sandboxId: string, expiresAt: string): MaybePromise<void>;
  destroySandbox(dispatchNamespace: string, sandboxId: string): MaybePromise<{ removedWorker: boolean; removedDatabase: boolean }>;
  dispatchRequest(request: Request, options?: number | { dispatchNamespace?: string; now?: number }): Promise<Response>;
}

/** One sandbox's platform state, as plain data (story 8.15: what the sandbox's Durable Object keeps between wakes). */
export interface SandboxPlatformState {
  sandboxId: string;
  worker: Omit<SandboxWorkerRecord, "customHandler"> | null;
  database: Omit<SandboxDatabaseRecord, "d1Binding" | "rawD1"> | null;
  versionCounter: number;
  dailyRequestCounts: Array<[string, number]>;
}

function randomKeyHex(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class SandboxDispatchPlatform implements SandboxPlatform {
  private readonly workers = new Map<string, SandboxWorkerRecord>();
  private readonly databases = new Map<string, SandboxDatabaseRecord>();
  private readonly dailyRequestCounts = new Map<string, number>();
  private readonly outboundWindowMap = new Map<string, number[]>();
  private readonly telemetryBuffer = new Map<string, Array<Record<string, unknown>>>();
  private versionCounter = 1;
  private mutatingOps = 0;
  private nowFn: () => number;
  private createD1Factory: (sandboxId: string, dbName: string) => D1Like;
  private dailyLimit: number;
  private outboundRpmLimit: number;
  private maxRows: number;
  private maxBytes: number;
  private capMessage: string | undefined;
  private studioEventsSink?: (sandboxId: string, request: Request) => Response | Promise<Response>;

  constructor(options?: {
    now?: () => number;
    createD1?: (sandboxId: string, dbName: string) => D1Like;
    dailyRequestLimit?: number;
    outboundRpmLimit?: number;
    maxD1Rows?: number;
    maxD1Bytes?: number;
    /** The storage-cap refusal's message for this platform's databases (story 11.25: the test store names its own). */
    storageCapMessage?: string;
    studioEventsSink?: (sandboxId: string, request: Request) => Response | Promise<Response>;
  }) {
    this.nowFn = options?.now ?? (() => Date.now());
    this.createD1Factory = options?.createD1 ?? (() => createLightweightInMemoryD1());
    this.dailyLimit = options?.dailyRequestLimit ?? SANDBOX_DAILY_REQUEST_LIMIT;
    this.outboundRpmLimit = options?.outboundRpmLimit ?? SANDBOX_OUTBOUND_RPM_LIMIT;
    this.maxRows = options?.maxD1Rows ?? SANDBOX_D1_MAX_ROWS;
    this.maxBytes = options?.maxD1Bytes ?? SANDBOX_D1_MAX_BYTES;
    this.capMessage = options?.storageCapMessage;
    this.studioEventsSink = options?.studioEventsSink;
  }

  /**
   * Records a sandbox's telemetry (story 1.4: reached only by the sandbox's own signed POST /__px/events, or in-process)
   * and forwards it to Studio's events sink when one is configured.
   */
  async recordSandboxEvents(sandboxId: string, payload: Record<string, unknown>): Promise<Response> {
    const list = this.telemetryBuffer.get(sandboxId) ?? [];
    list.push(payload);
    this.telemetryBuffer.set(sandboxId, list);
    if (this.studioEventsSink) {
      return this.studioEventsSink(
        sandboxId,
        new Request("https://sandbox.internal/__px/events", {
          method: "POST",
          headers: { "content-type": "application/json", "x-px-sandbox-id": sandboxId },
          body: JSON.stringify(payload),
        }),
      );
    }
    return new Response(JSON.stringify({ ok: true, sandboxId, bufferedEvents: list.length }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  get mutatingCallCount(): number {
    return this.mutatingOps;
  }

  setNow(now: () => number): void {
    this.nowFn = now;
  }

  advanceTimeMs(deltaMs: number): void {
    const base = this.nowFn();
    this.nowFn = () => base + deltaMs;
  }

  now(): number {
    return this.nowFn();
  }

  private utcDayKey(sandboxId: string, nowMs?: number): string {
    const day = new Date(nowMs ?? this.nowFn()).toISOString().slice(0, 10);
    return `${sandboxId}:${day}`;
  }

  getDailyRequestsUsed(sandboxId: string, nowMs?: number): number {
    return this.dailyRequestCounts.get(this.utcDayKey(sandboxId, nowMs)) ?? 0;
  }

  getDailyRequestCount(sandboxId: string, nowMs?: number): number {
    return this.getDailyRequestsUsed(sandboxId, nowMs);
  }

  setDailyRequestsUsed(sandboxId: string, count: number, nowMs?: number): void {
    this.dailyRequestCounts.set(this.utcDayKey(sandboxId, nowMs), count);
  }

  setDailyRequestCount(sandboxId: string, count: number, nowMs?: number): void {
    this.setDailyRequestsUsed(sandboxId, count, nowMs);
  }

  incrementDailyRequests(sandboxId: string, nowMs?: number): number {
    const key = this.utcDayKey(sandboxId, nowMs);
    const next = (this.dailyRequestCounts.get(key) ?? 0) + 1;
    this.dailyRequestCounts.set(key, next);
    return next;
  }

  listActiveSandboxes(): SandboxWorkerRecord[] {
    return [...this.workers.values()];
  }

  getSandbox(sandboxId: string): {
    worker: SandboxWorkerRecord | null;
    d1: SandboxDatabaseRecord | null;
  } | null {
    const worker = this.findWorkerBySandboxId(sandboxId);
    const d1 = this.getDatabase(sandboxId);
    if (!worker && !d1) {
      return null;
    }
    return { worker, d1 };
  }

  getWorker(dispatchNamespace: string, sandboxId: string): SandboxWorkerRecord | null {
    return this.workers.get(`${dispatchNamespace}:${sandboxId}`) ?? null;
  }

  findWorkerBySandboxId(sandboxId: string): SandboxWorkerRecord | null {
    for (const w of this.workers.values()) {
      if (w.sandboxId === sandboxId) {
        return w;
      }
    }
    return null;
  }

  getDatabase(sandboxIdOrDbName: string): SandboxDatabaseRecord | null {
    const normalized = sandboxIdOrDbName.startsWith("px_sbx_") ? sandboxIdOrDbName : `px_sbx_${sandboxIdOrDbName}`;
    return this.databases.get(normalized) ?? null;
  }

  getDatabaseBindings(sandboxId: string): SandboxDatabaseBindings | null {
    const db = this.getDatabase(sandboxId);
    return db ? { name: db.name, sandboxId: db.sandboxId, rawD1: db.rawD1, d1Binding: db.d1Binding } : null;
  }

  /** `nowMs` (story 8.15): the caller's time for this call, instead of the platform's clock. */
  async ensureDatabase(sandboxId: string, nowMs?: number): Promise<SandboxDatabaseRecord> {
    assertSandboxIdIsBare(sandboxId);
    const dbName = `px_sbx_${sandboxId}`;
    const existing = this.databases.get(dbName);
    if (existing) {
      return existing;
    }
    this.mutatingOps += 1;
    const rawD1 = this.createD1Factory(sandboxId, dbName);
    // Telemetry first: its px_steps view reads px_step_events, and SQLite's ALTER TABLE ... RENAME in 9002 refuses to run
    // while any view in the schema points at a table that is missing (a reused database can keep the view, not the table).
    await rawD1.prepare(TELEMETRY_MIGRATION.sql).run();
    // Story 1.4: the unchanged 9001 schema, then the guarded upgrade (new columns, key rebuilds, then the new indexes), so
    // a reused pre-1.4 database ends in the same shape as a fresh one.
    await ensureTelemetryTables(rawD1);
    // 9000 then 9002, statement by statement, so a fresh sandbox database ends where an upgraded one does. These are not
    // recorded anywhere, so a reused database is read first: only what its graph table still lacks is applied.
    const graphColumns = ((await rawD1.prepare(`PRAGMA table_info(${GRAPH_TABLE})`).all<{ name: string }>()).results ?? []).map((c) => c.name);
    const pendingGraphMigrations = graphColumns.includes("workspace_id") ? [] : graphColumns.length > 0 ? GRAPH_MIGRATIONS.slice(1) : GRAPH_MIGRATIONS;
    for (const migration of pendingGraphMigrations) await applyMigration(rawD1, migration.sql);
    const guarded = wrapSandboxD1WithStorageCap(rawD1, this.capOptions());
    const record: SandboxDatabaseRecord = {
      uuid: `d1_${dbName}`,
      name: dbName,
      sandboxId,
      appliedMigrations: [],
      graphs: {},
      schedules: [],
      d1Binding: guarded,
      rawD1,
      createdAt: new Date(nowMs ?? this.nowFn()).toISOString(),
    };
    this.databases.set(dbName, record);
    return record;
  }

  async applyMigration(sandboxId: string, migration: { name: string; sql: string; sha256: string }, nowMs?: number): Promise<void> {
    const db = await this.ensureDatabase(sandboxId, nowMs);
    // keyed: a migration that only moved to a new counter (a brick added one before it) has already run
    if (db.appliedMigrations.some((m) => migrationKey(m.name) === migrationKey(migration.name))) {
      return;
    }
    this.mutatingOps += 1;
    await db.rawD1.prepare(migration.sql).run();
    db.appliedMigrations.push({
      name: migration.name,
      sql: migration.sql,
      sha256: migration.sha256,
      appliedAt: new Date(nowMs ?? this.nowFn()).toISOString(),
    });
  }

  /** Stores a graph row for one workspace. The Studio deploy path writes app-wide graphs, under APP_WORKSPACE. */
  async putStoredGraph(
    sandboxId: string,
    workspaceId: string,
    graphId: string,
    graphJson: string,
    graphHash?: string,
    nowMs?: number,
  ): Promise<{ graphId: string; updatedAt: string }> {
    const db = await this.ensureDatabase(sandboxId, nowMs);
    this.mutatingOps += 1;
    const updatedAt = new Date(nowMs ?? this.nowFn()).toISOString();
    db.graphs[storedGraphKey(workspaceId, graphId)] = { graph: graphJson, updatedAt, workspaceId };
    if (graphHash !== undefined) {
      db.graphHash = graphHash;
    }
    await db.rawD1
      .prepare(`INSERT OR REPLACE INTO ${GRAPH_TABLE} (workspace_id, id, graph, updated_at) VALUES (?1, ?2, ?3, ?4)`)
      .bind(workspaceId, graphId, graphJson, updatedAt)
      .run();
    return { graphId, updatedAt };
  }

  async putScheduleRows(sandboxId: string, schedules: Array<Record<string, unknown>>, nowMs?: number): Promise<{ count: number; updatedAt: string }> {
    const db = await this.ensureDatabase(sandboxId, nowMs);
    this.mutatingOps += 1;
    db.schedules = [...schedules];
    return {
      count: schedules.length,
      updatedAt: new Date(nowMs ?? this.nowFn()).toISOString(),
    };
  }

  async putWorker(input: SandboxPutWorkerInput, nowMs?: number): Promise<SandboxWorkerRecord> {
    assertSandboxIdIsBare(input.sandboxId);
    for (const [secName, secVal] of Object.entries(input.secrets ?? {})) {
      assertNoLivePaymentCredential(secName, secVal);
    }
    const db = await this.ensureDatabase(input.sandboxId, nowMs);
    this.mutatingOps += 1;
    const key = `${input.dispatchNamespace}:${input.sandboxId}`;
    const existing = this.workers.get(key);
    const nowIso = new Date(nowMs ?? this.nowFn()).toISOString();
    const createdAt = existing?.createdAt ?? nowIso;
    const expiresAt = existing?.expiresAt ?? new Date(Date.parse(createdAt) + SANDBOX_TTL_MS).toISOString();
    const versionId = `sbx_ver_${this.versionCounter++}_${input.codeHash.slice(0, 8)}`;

    const record: SandboxWorkerRecord = {
      sandboxId: input.sandboxId,
      dispatchNamespace: input.dispatchNamespace,
      projectId: input.projectId,
      versionId,
      buildHash: input.buildHash,
      codeHash: input.codeHash,
      graphHash: input.graphHash,
      code: input.code,
      databaseId: db.uuid,
      databaseName: db.name,
      // Fresh random keys per sandbox: deriving them from the (public) sandbox id would let anyone compute them.
      pxConnKey: existing?.pxConnKey ?? `px_conn_key_${randomKeyHex()}`,
      telemetryHmacKey: existing?.telemetryHmacKey ?? `px_telemetry_hmac_${randomKeyHex()}`,
      secrets: {
        ...existing?.secrets,
        ...input.secrets,
      },
      cronTriggers: input.cronTriggers ?? existing?.cronTriggers ?? [],
      queues: input.queues ?? existing?.queues ?? [],
      workflows: input.workflows ?? existing?.workflows ?? [],
      createdAt,
      updatedAt: nowIso,
      expiresAt,
      customHandler: input.customHandler ?? existing?.customHandler,
    };
    this.workers.set(key, record);
    return record;
  }

  putSecret(dispatchNamespace: string, sandboxId: string, secretName: string, secretValue: string, nowMs?: number): SandboxWorkerRecord {
    assertNoLivePaymentCredential(secretName, secretValue);
    const key = `${dispatchNamespace}:${sandboxId}`;
    const existing = this.workers.get(key);
    if (!existing) {
      throw new Error(`Sandbox worker "${sandboxId}" not found in dispatch namespace "${dispatchNamespace}".`);
    }
    this.mutatingOps += 1;
    existing.secrets[secretName] = secretValue;
    existing.updatedAt = new Date(nowMs ?? this.nowFn()).toISOString();
    return existing;
  }

  setSandboxEnd(sandboxId: string, expiresAt: string): void {
    const own = [...this.workers.values()].filter((worker) => worker.sandboxId === sandboxId);
    if (own.length === 0) {
      throw new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, `Sandbox "${sandboxId}" was deleted while this deploy ran. Deploy again.`);
    }
    this.mutatingOps += 1;
    for (const worker of own) worker.expiresAt = expiresAt;
  }

  destroySandbox(dispatchNamespace: string, sandboxId: string): { removedWorker: boolean; removedDatabase: boolean } {
    const key = `${dispatchNamespace}:${sandboxId}`;
    const hadWorker = this.workers.delete(key);
    const dbName = `px_sbx_${sandboxId}`;
    const hadDb = this.databases.delete(dbName);
    this.telemetryBuffer.delete(sandboxId);
    if (hadWorker || hadDb) {
      this.mutatingOps += 1;
    }
    return { removedWorker: hadWorker, removedDatabase: hadDb };
  }

  /** Records a redeploy's or a hot apply's new hashes on the sandbox Worker (no-op when it is not deployed). */
  updateWorkerHashes(dispatchNamespace: string, sandboxId: string, hashes: { buildHash?: string; codeHash?: string; graphHash?: string }): void {
    const record = this.getWorker(dispatchNamespace, sandboxId);
    if (!record) return;
    if (hashes.buildHash !== undefined) record.buildHash = hashes.buildHash;
    if (hashes.codeHash !== undefined) record.codeHash = hashes.codeHash;
    if (hashes.graphHash !== undefined) record.graphHash = hashes.graphHash;
  }

  /** Records the graph hash the sandbox database now holds (no-op when it has no database). */
  setDatabaseGraphHash(sandboxId: string, graphHash: string): void {
    const db = this.getDatabase(sandboxId);
    if (db) db.graphHash = graphHash;
  }

  async getSandboxUsage(sandboxId: string, nowMs?: number): Promise<SandboxUsage> {
    const db = this.getDatabase(sandboxId);
    return {
      hasWorker: this.findWorkerBySandboxId(sandboxId) !== null,
      dailyRequestsUsed: this.getDailyRequestCount(sandboxId, nowMs),
      storage: db ? await db.d1Binding.getStorageStats() : null,
    };
  }

  /** One sandbox's state as plain data, for a host that keeps it between wakes (story 8.15). Null when nothing exists. */
  exportSandboxState(sandboxId: string): SandboxPlatformState | null {
    const worker = this.findWorkerBySandboxId(sandboxId);
    const db = this.getDatabase(sandboxId);
    if (!worker && !db) return null;
    const dayPrefix = `${sandboxId}:`;
    let plainWorker: SandboxPlatformState["worker"] = null;
    if (worker) {
      const { customHandler: _handler, ...rest } = worker;
      plainWorker = { ...rest, secrets: { ...rest.secrets }, cronTriggers: [...rest.cronTriggers], queues: [...rest.queues], workflows: [...rest.workflows] };
    }
    let plainDatabase: SandboxPlatformState["database"] = null;
    if (db) {
      const { d1Binding: _guarded, rawD1: _raw, ...rest } = db;
      plainDatabase = { ...rest, appliedMigrations: [...rest.appliedMigrations], graphs: { ...rest.graphs }, schedules: [...rest.schedules] };
    }
    return {
      sandboxId,
      worker: plainWorker,
      database: plainDatabase,
      versionCounter: this.versionCounter,
      dailyRequestCounts: [...this.dailyRequestCounts.entries()].filter(([key]) => key.startsWith(dayPrefix)),
    };
  }

  /**
   * Puts back a sandbox's state saved by exportSandboxState. Its database comes from the platform's createD1 (which
   * must reach the same storage as before); nothing is migrated again.
   */
  private capOptions(): SandboxStorageCapOptions {
    return { maxRows: this.maxRows, maxBytes: this.maxBytes, ...(this.capMessage !== undefined ? { capMessage: this.capMessage } : {}) };
  }

  importSandboxState(state: SandboxPlatformState): void {
    this.versionCounter = Math.max(this.versionCounter, state.versionCounter);
    for (const [key, count] of state.dailyRequestCounts) this.dailyRequestCounts.set(key, count);
    if (state.database) {
      const rawD1 = this.createD1Factory(state.sandboxId, state.database.name);
      this.databases.set(state.database.name, {
        ...state.database,
        rawD1,
        d1Binding: wrapSandboxD1WithStorageCap(rawD1, this.capOptions()),
      });
    }
    if (state.worker) {
      this.workers.set(`${state.worker.dispatchNamespace}:${state.worker.sandboxId}`, { ...state.worker });
    }
  }

  createOutboundFetchForSandbox(sandboxId: string, baseFetch?: typeof fetch): typeof fetch {
    return createSandboxOutboundFetch({
      sandboxId,
      maxRequestsPerMinute: this.outboundRpmLimit,
      now: () => this.nowFn(),
      baseFetch,
      windowMap: this.outboundWindowMap,
    });
  }

  createDispatchNamespaceBinding(dispatchNamespace: string = DEFAULT_SANDBOX_DISPATCH_NAMESPACE): DispatchNamespaceBinding {
    return {
      get: (sandboxId: string): DispatchWorkerStub => {
        const worker = this.getWorker(dispatchNamespace, sandboxId);
        if (!worker) {
          throw new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, `Sandbox worker "${sandboxId}" is not deployed in namespace "${dispatchNamespace}".`);
        }
        const db = this.getDatabase(sandboxId);
        const outboundFetch = this.createOutboundFetchForSandbox(sandboxId);
        return {
          fetch: async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            const envBindings: Record<string, unknown> = {
              DB: db?.d1Binding,
              PX_CONN_KEY: worker.pxConnKey,
              PX_TELEMETRY_HMAC_KEY: worker.telemetryHmacKey,
              SANDBOX_FETCH: outboundFetch,
              ...worker.secrets,
            };

            if (worker.customHandler) {
              return worker.customHandler(request, envBindings);
            }

            if (url.pathname === "/__px/health" || url.pathname === "/health") {
              return new Response(
                JSON.stringify({
                  ok: true,
                  sandboxId: worker.sandboxId,
                  projectId: worker.projectId,
                  buildHash: worker.buildHash,
                  versionId: worker.versionId,
                  databaseName: worker.databaseName,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }

            if (url.pathname === "/openapi.json") {
              return new Response(
                JSON.stringify({
                  openapi: "3.1.0",
                  info: { title: worker.projectId, version: "0.0.0" },
                  paths: {},
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }

            if (url.pathname === "/__px/graphs") {
              return new Response(
                JSON.stringify({
                  ok: true,
                  sandboxId: worker.sandboxId,
                  graphHash: db?.graphHash ?? worker.graphHash,
                  graphs: db?.graphs ?? {},
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }

            if (url.pathname.startsWith("/data/") && db) {
              const tableName = url.pathname.slice("/data/".length).replace(/[^A-Za-z0-9_]/g, "");
              if (tableName) {
                try {
                  if (request.method === "POST" || request.method === "PUT") {
                    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
                    const cols = Object.keys(body);
                    const vals = Object.values(body);
                    const placeholders = cols.map(() => "?").join(", ");
                    await db.d1Binding
                      .prepare(`INSERT INTO "${tableName}" (${cols.join(", ")}) VALUES (${placeholders})`)
                      .bind(...vals)
                      .run();
                    return new Response(JSON.stringify({ ok: true, table: tableName, inserted: true }), {
                      status: 201,
                      headers: { "content-type": "application/json" },
                    });
                  }
                  if (request.method === "DELETE") {
                    await db.d1Binding.prepare(`DELETE FROM "${tableName}"`).run();
                    return new Response(JSON.stringify({ ok: true, table: tableName, deleted: true }), {
                      status: 200,
                      headers: { "content-type": "application/json" },
                    });
                  }
                  // Story 8.11: a read may name one workspace and a row limit (1-100); without them it reads every row.
                  const limitParam = Number(url.searchParams.get("limit"));
                  const limit = Number.isInteger(limitParam) && limitParam >= 1 && limitParam <= 100 ? limitParam : null;
                  const workspaceId = url.searchParams.get("workspaceId");
                  const select = db.d1Binding.prepare(
                    `SELECT * FROM "${tableName}"${workspaceId !== null ? ` WHERE "workspace_id" = ?` : ""}${limit !== null ? ` LIMIT ${limit}` : ""}`,
                  );
                  const rowsRes = await (workspaceId !== null ? select.bind(workspaceId) : select).all();
                  return new Response(
                    JSON.stringify({
                      ok: true,
                      table: tableName,
                      rows: rowsRes.results,
                    }),
                    {
                      status: 200,
                      headers: { "content-type": "application/json" },
                    },
                  );
                } catch (err) {
                  if (err instanceof SandboxGuardrailError) {
                    return err.toResponse();
                  }
                  throw err;
                }
              }
            }

            return new Response(
              JSON.stringify({
                ok: true,
                sandboxId: worker.sandboxId,
                projectId: worker.projectId,
                buildHash: worker.buildHash,
                versionId: worker.versionId,
                path: url.pathname,
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          },
        };
      },
    };
  }

  async dispatchRequest(
    request: Request,
    options?:
      | number
      | {
          dispatchNamespace?: string;
          now?: number;
        },
  ): Promise<Response> {
    const opts = typeof options === "object" && options !== null ? options : undefined;
    const explicitNamespace = opts?.dispatchNamespace;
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

    const worker = explicitNamespace
      ? this.getWorker(explicitNamespace, sandboxId)
      : (this.getWorker(DEFAULT_SANDBOX_DISPATCH_NAMESPACE, sandboxId) ?? this.getSandbox(sandboxId)?.worker ?? null);
    if (!worker) {
      return new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, `Sandbox "${sandboxId}" is not deployed or has been destroyed.`).toResponse();
    }
    const namespace = worker.dispatchNamespace || explicitNamespace || DEFAULT_SANDBOX_DISPATCH_NAMESPACE;

    // Check 7-day TTL expiry first (Story 9.2 AC 3)
    const nowMs = typeof options === "number" ? options : typeof opts?.now === "number" ? opts.now : this.nowFn();
    if (nowMs >= Date.parse(worker.expiresAt)) {
      return new SandboxGuardrailError(
        "SANDBOX_EXPIRED",
        410,
        "This 7-day preview sandbox has expired. Re-deploy or move to your Cloudflare account in Tangebricks Studio.",
      ).toResponse();
    }

    // Check daily request quota (10,000 req/day) (Story 9.2 AC 1)
    const count = this.incrementDailyRequests(sandboxId, nowMs);
    if (count > this.dailyLimit) {
      return new SandboxGuardrailError(
        "SANDBOX_QUOTA_EXCEEDED",
        429,
        "Daily sandbox limit (10,000 requests) reached. Move to your Cloudflare account for unlimited BYOC traffic.",
      ).toResponse();
    }

    const url = new URL(request.url);
    if (url.pathname === "/__px/events" || url.pathname.startsWith("/__px/events/")) {
      // Story 1.4: a read (GET) or a sandbox's own event push (POST) takes the control-plane signature (method, path with
      // query, x-px-signed-at, body) made with this sandbox's own telemetry key, and names this sandbox in the signed
      // query. Nothing unsigned, or signed for another sandbox, reads or appends to its telemetry.
      if (request.method !== "GET" && request.method !== "POST") {
        return new Response(JSON.stringify({ error: { code: "METHOD_NOT_ALLOWED", message: "Expected GET or POST /__px/events" } }), {
          status: 405,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname !== "/__px/events" || url.searchParams.get("sandboxId") !== sandboxId) {
        return new Response(
          JSON.stringify({
            error: { code: "SANDBOX_ID_REQUIRED", message: "/__px/events?sandboxId=<this sandbox> (signed) is required." },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      const bodyText = request.method === "POST" ? await request.text() : "";
      const refusal = await checkControlPlaneSignature(request, { secret: worker.telemetryHmacKey, nowMs, body: bodyText });
      if (refusal) {
        return new Response(JSON.stringify({ error: { code: refusal.code, message: refusal.message } }), {
          status: refusal.status,
          headers: { "content-type": "application/json" },
        });
      }
      if (request.method === "POST") {
        let payload: unknown;
        try {
          payload = JSON.parse(bodyText);
        } catch {
          payload = null;
        }
        if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
          return new Response(JSON.stringify({ error: { code: "INVALID_JSON", message: "the body must be a JSON object" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        return this.recordSandboxEvents(sandboxId, payload as Record<string, unknown>);
      }
      return new Response(
        JSON.stringify({
          ok: true,
          sandboxId,
          events: this.telemetryBuffer.get(sandboxId) ?? [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    const binding = this.createDispatchNamespaceBinding(namespace);
    const stub = binding.get(sandboxId);
    return stub.fetch(request);
  }
}

export function extractSandboxIdFromRequest(request: Request): string | null {
  const headerId = request.headers.get("x-px-sandbox-id")?.trim();
  if (headerId) {
    return headerId.toLowerCase();
  }
  try {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();
    const suffix = SANDBOX_HOST_SUFFIX;
    if (host.endsWith(suffix)) {
      const sub = host.slice(0, -suffix.length);
      if (sub && !sub.includes(".")) {
        return sub;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export interface SandboxDispatcherEnv {
  DISPATCH_NAMESPACE?: DispatchNamespaceBinding;
  SANDBOX_PLATFORM?: SandboxDispatchPlatform;
  STUDIO_API_ORIGIN?: string;
}

export interface SandboxDispatcherOptions {
  platform?: SandboxDispatchPlatform;
  now?: () => number;
}

export function createSandboxDispatcher(platformOrOptions: SandboxDispatchPlatform | SandboxDispatcherOptions = defaultSandboxDispatchPlatform) {
  const isPlatformInstance =
    platformOrOptions instanceof SandboxDispatchPlatform || typeof (platformOrOptions as SandboxDispatchPlatform)?.dispatchRequest === "function";
  const resolvedPlatform = isPlatformInstance
    ? (platformOrOptions as SandboxDispatchPlatform)
    : ((platformOrOptions as SandboxDispatcherOptions)?.platform ?? defaultSandboxDispatchPlatform);
  const nowFn = !isPlatformInstance ? (platformOrOptions as SandboxDispatcherOptions)?.now : undefined;

  return {
    async fetch(request: Request, env?: SandboxDispatcherEnv): Promise<Response> {
      const activePlatform = env?.SANDBOX_PLATFORM ?? resolvedPlatform;
      if (env?.DISPATCH_NAMESPACE && !env?.SANDBOX_PLATFORM) {
        const sandboxId = extractSandboxIdFromRequest(request);
        if (!sandboxId) {
          return new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, "Missing sandboxId in hostname or x-px-sandbox-id header.").toResponse();
        }
        try {
          const stub = env.DISPATCH_NAMESPACE.get(sandboxId);
          return await stub.fetch(request);
        } catch (err) {
          if (err instanceof SandboxGuardrailError) {
            return err.toResponse();
          }
          return new SandboxGuardrailError("SANDBOX_NOT_FOUND", 404, err instanceof Error ? err.message : "Sandbox worker not found").toResponse();
        }
      }
      return activePlatform.dispatchRequest(request, nowFn ? nowFn() : undefined);
    },
  };
}

export const defaultSandboxDispatchPlatform = new SandboxDispatchPlatform();

export default createSandboxDispatcher(defaultSandboxDispatchPlatform);
