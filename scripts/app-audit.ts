// Story 3.9 (benchmark line 11): lists what one API key did in an app built from bricks, from the command line.
//
// Usage: APP_API_KEY=sk_live_... pnpm app:audit <app base URL> [--json] [--max <n>] [--prefix /api]
//
// It reads the app's own audit trail through the app's public route, `GET <prefix>/audit/events?actor=self` (audit-trail
// 1.3.0), with the key as `Authorization: Bearer`. `actor=self` means the key's own actor (`apikey:<keyId>`), so a
// read-only key is enough and no other actor's events are ever asked for. The key's MCP tool calls (`mcp.tool_call`
// rows the app wrote itself, `via_capability`) are paired into calls: the tool, the HTTP status (or why it was refused)
// and the time. Any other event the key caused is listed beside them. Every row must be the key's own actor: an app whose
// audit-trail is older than 1.3.0 ignores `actor=self` and answers every actor's rows, and the CLI then refuses (exit 1)
// instead of listing them as the key's. Rows are de-duplicated by id across pages, and a redirect is never followed.
//
// The key comes from the APP_API_KEY environment variable, never from an argument, and is never printed. Only https
// URLs are accepted, except loopback (localhost, 127.0.0.0/8, [::1]) for a local app. APP_ACCESS_KEY, when set, is sent
// as the preview access key header (a tangebricks preview with the stub identity keeps every path behind it).
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The header a tangebricks preview's access key travels in (packages/deploy/src/worker/gate.ts KEY_HEADER). */
const ACCESS_KEY_HEADER = "x-poc-key";
const PAGE_SIZE = 100;
const DEFAULT_MAX_EVENTS = 1000;
const MCP_ACTION = "mcp.tool_call";
/** An API key's audit actor is `apikey:<keyId>` (public-api-keys). */
const API_KEY_ACTOR_PREFIX = "apikey:";

export interface AuditedCall {
  /** When the call started (its attempt row), else when its outcome or refusal was written. */
  time: string;
  tool: string;
  method: string | null;
  path: string | null;
  /** The route's HTTP status; null when the call was refused before it was sent, or no outcome was written. */
  status: number | null;
  result: "answered" | "refused" | "no-outcome";
  /** `over-scope`, `unknown-tool`, `invalid-arguments`, `result-too-large`, or null. */
  reason: string | null;
}

export interface AuditedEvent {
  time: string;
  action: string;
  targetType: string;
  targetId: string;
}

export type AppAuditResult =
  | {
      ok: true;
      origin: string;
      /** The key's actor as the rows name it (`apikey:<keyId>`); null when the key has no events yet. */
      actor: string | null;
      workspaceId: string | null;
      calls: AuditedCall[];
      otherEvents: AuditedEvent[];
      /** Rows read (each row id once); `truncated` is true only when a row beyond `maxEvents` exists. */
      rowsRead: number;
      truncated: boolean;
    }
  | { ok: false; error: string; status: number | null };

export interface AppAuditOptions {
  /** The app's base URL (its origin; a path is kept as the prefix's parent). */
  baseUrl: string;
  /** The API key. Sent as the bearer only; never returned or printed. */
  key: string;
  /** How requests reach the app (global fetch by default; a live run's guarded fetch, or a test's stand-in). */
  fetch?: (request: Request) => Promise<Response>;
  /** Extra headers every request carries (a stub-identity preview's access key, for example). */
  headers?: Record<string, string>;
  /** Where audit-trail is mounted (default "/api"). */
  prefix?: string;
  /** The most rows read (default 1000). */
  maxEvents?: number;
}

/** Whether `hostname` (as `URL.hostname` gives it) is a loopback address: localhost, 127.0.0.0/8 or [::1], nothing else. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** The base URL checked: https, or http on loopback only; no credentials in it. Returns the error text when refused. */
export function checkBaseUrl(raw: string): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: `not a URL: ${JSON.stringify(raw.slice(0, 200))}` };
  }
  if (url.username || url.password) return { ok: false, error: "the URL must not carry credentials" };
  if (url.protocol === "https:") return { ok: true, url };
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return { ok: true, url };
  if (url.protocol === "http:") return { ok: false, error: `refusing http://${url.host}: only https is accepted, except for a loopback address` };
  return { ok: false, error: `refusing a ${url.protocol} URL: only https (or http on loopback) is accepted` };
}

const errorCodeOf = (body: unknown): string | null => {
  if (!body || typeof body !== "object") return null;
  const b = body as { error?: unknown; code?: unknown };
  if (b.error && typeof b.error === "object" && typeof (b.error as { code?: unknown }).code === "string") return (b.error as { code: string }).code;
  if (typeof b.code === "string") return b.code;
  return null;
};

interface Row {
  id?: unknown;
  actor_id?: unknown;
  workspace_id?: unknown;
  action?: unknown;
  target_type?: unknown;
  target_id?: unknown;
  metadata?: unknown;
  created_at?: unknown;
  via_capability?: unknown;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * Pairs a key's `mcp.tool_call` rows into calls (oldest first): an `attempt` row and the next `outcome` row of the same
 * tool are one call; a `refused` row is a call that was never sent; an attempt with no outcome stays `no-outcome`. Only
 * rows the app wrote itself (`via_capability`) count: `mcp.*` is reserved, so nobody else can write one.
 */
export function callsFromRows(rows: Row[]): AuditedCall[] {
  const phaseRank = (r: Row) => {
    const phase = (r.metadata as { phase?: unknown } | undefined)?.phase;
    return phase === "attempt" ? 0 : 1;
  };
  const mcpRows = rows
    .filter((r) => r.action === MCP_ACTION && r.via_capability === true)
    .sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) || phaseRank(a) - phaseRank(b));
  const calls: AuditedCall[] = [];
  const open = new Map<string, AuditedCall[]>();
  for (const row of mcpRows) {
    const meta = (row.metadata && typeof row.metadata === "object" ? row.metadata : {}) as Record<string, unknown>;
    const tool = str(meta.tool) ?? str(row.target_id) ?? "(unknown)";
    const base = {
      time: str(row.created_at) ?? "",
      tool,
      method: str(meta.method),
      path: str(meta.path),
      reason: str(meta.reason),
    };
    if (meta.phase === "attempt") {
      const call: AuditedCall = { ...base, status: null, result: "no-outcome" };
      calls.push(call);
      open.set(tool, [...(open.get(tool) ?? []), call]);
    } else if (meta.phase === "outcome") {
      const status = typeof meta.status === "number" ? meta.status : null;
      const pending = open.get(tool)?.shift();
      if (pending) Object.assign(pending, { status, result: "answered", reason: base.reason ?? pending.reason });
      else calls.push({ ...base, status, result: "answered" });
    } else if (meta.phase === "refused") {
      calls.push({ ...base, status: null, result: "refused" });
    }
  }
  return calls.sort((a, b) => a.time.localeCompare(b.time));
}

/**
 * Reads every event of the key's own actor through the app's audit route (`actor=self`), page by page, and returns its
 * MCP calls and its other events. Never returns or throws the key: every error text has it removed.
 */
export async function auditApiKey(options: AppAuditOptions): Promise<AppAuditResult> {
  const hide = (text: string) => (options.key ? text.split(options.key).join("[api key]") : text);
  if (!options.key) return { ok: false, error: "no API key given", status: null };
  const checked = checkBaseUrl(options.baseUrl);
  if (!checked.ok) return { ok: false, error: hide(checked.error), status: null };
  const doFetch = options.fetch ?? ((request: Request) => fetch(request));
  const prefix = `/${(options.prefix ?? "/api").replace(/^\/+|\/+$/g, "")}`.replace(/^\/$/, "");
  const basePath = checked.url.pathname.replace(/\/+$/, "");
  const route = `${checked.url.origin}${basePath}${prefix}/audit/events`;
  const maxEvents = Math.max(1, options.maxEvents ?? DEFAULT_MAX_EVENTS);
  const rows: Row[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (let offset = 0; ;) {
    // One row more than --max allows is asked for, so `truncated` means a row beyond --max exists.
    const remaining = maxEvents - rows.length;
    const limit = Math.min(PAGE_SIZE, remaining + 1);
    const url = `${route}?actor=self&limit=${limit}&offset=${offset}`;
    let res: Response;
    try {
      // A redirect is never followed: it would carry the key (and an access key) to wherever it points.
      res = await doFetch(
        new Request(url, { redirect: "manual", headers: { ...options.headers, accept: "application/json", authorization: `Bearer ${options.key}` } }),
      );
    } catch (error) {
      return { ok: false, error: hide(`could not reach ${checked.url.origin}: ${error instanceof Error ? error.message : String(error)}`), status: null };
    }
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      return { ok: false, error: `the app answered with a redirect (${res.status}); refusing to follow it with the key`, status: res.status };
    }
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
    if (res.status !== 200) {
      const code = errorCodeOf(body);
      const why =
        res.status === 401
          ? "the app refused the key: it is invalid, expired or revoked"
          : res.status === 403
            ? "the app refused this read"
            : res.status === 404
              ? `the app has no audit route at ${prefix}/audit/events (is audit-trail enabled?)`
              : "the audit read failed";
      return { ok: false, error: hide(`${why} (${res.status}${code ? ` ${code}` : ""})`), status: res.status };
    }
    const events = (body as { events?: unknown } | null)?.events;
    if (!Array.isArray(events)) return { ok: false, error: "the audit route answered without an events list", status: res.status };
    offset += events.length;
    // Offset paging can repeat a row if rows arrive meanwhile: each row id is kept once.
    for (const row of events as Row[]) {
      const id = str(row.id);
      if (id !== null && seen.has(id)) continue;
      if (id !== null) seen.add(id);
      if (rows.length >= maxEvents) {
        truncated = true;
        break;
      }
      rows.push(row);
    }
    if (truncated || events.length < limit) break;
  }
  // audit-trail before 1.3.0 ignores actor=self and answers every actor's rows: never attribute those to the key.
  const actors = new Set(rows.map((r) => str(r.actor_id)));
  const actor = rows.length > 0 ? str(rows[0]!.actor_id) : null;
  const keyId = actor?.startsWith(API_KEY_ACTOR_PREFIX) ? actor.slice(API_KEY_ACTOR_PREFIX.length) : null;
  const foreignMcpRow = rows.some((r) => {
    const rowKey = (r.metadata as { keyId?: unknown } | undefined)?.keyId;
    return r.action === MCP_ACTION && typeof rowKey === "string" && rowKey !== keyId;
  });
  if (rows.length > 0 && (actors.size !== 1 || !keyId || foreignMcpRow)) {
    return { ok: false, error: "this app's audit-trail is older than 1.3.0 (no actor=self); upgrade", status: 200 };
  }
  const kept = rows;
  const otherEvents = kept
    .filter((r) => r.action !== MCP_ACTION)
    .map((r) => ({ time: str(r.created_at) ?? "", action: str(r.action) ?? "", targetType: str(r.target_type) ?? "", targetId: str(r.target_id) ?? "" }))
    .sort((a, b) => a.time.localeCompare(b.time));
  const result: AppAuditResult = {
    ok: true,
    origin: checked.url.origin,
    actor: str(kept[0]?.actor_id) ?? null,
    workspaceId: str(kept[0]?.workspace_id) ?? null,
    calls: callsFromRows(kept),
    otherEvents,
    rowsRead: kept.length,
    truncated,
  };
  // The rows never hold a key (the app's audit rows carry no arguments and no credentials); checked all the same.
  if (JSON.stringify(result).includes(options.key)) return { ok: false, error: "refusing to show the audit: a row holds the API key", status: null };
  return result;
}

const pad = (text: string, width: number) => (text.length >= width ? `${text} ` : text.padEnd(width));

/** The audit as a plain-text table: the key's MCP calls, then its other events. */
export function formatAuditTable(result: Extract<AppAuditResult, { ok: true }>): string {
  const lines: string[] = [];
  lines.push(`${result.origin}: actor ${result.actor ?? "(no events yet)"}${result.workspaceId ? ` in workspace ${result.workspaceId}` : ""}`);
  lines.push(
    `${result.calls.length} MCP tool call(s), ${result.otherEvents.length} other event(s)${result.truncated ? ` (stopped after ${result.rowsRead} rows; raise --max)` : ""}`,
  );
  if (result.calls.length > 0) {
    lines.push("");
    lines.push(`${pad("TIME", 26)}${pad("TOOL", 32)}${pad("STATUS", 22)}ROUTE`);
    for (const call of result.calls) {
      const status =
        call.result === "answered"
          ? `${call.status ?? "?"}${call.reason ? ` (${call.reason})` : ""}`
          : call.result === "refused"
            ? `refused (${call.reason ?? "?"})`
            : `no outcome${call.reason ? ` (${call.reason})` : ""}`;
      lines.push(`${pad(call.time, 26)}${pad(call.tool, 32)}${pad(status, 22)}${[call.method, call.path].filter(Boolean).join(" ")}`);
    }
  }
  if (result.otherEvents.length > 0) {
    lines.push("");
    lines.push(`${pad("TIME", 26)}${pad("ACTION", 32)}TARGET`);
    for (const e of result.otherEvents) lines.push(`${pad(e.time, 26)}${pad(e.action, 32)}${e.targetType}:${e.targetId}`);
  }
  return lines.join("\n");
}

const USAGE = [
  "usage: APP_API_KEY=<key> pnpm app:audit <app base URL> [--json] [--max <n>] [--prefix /api]",
  "  Lists what the API key in APP_API_KEY did in the app (its own audit events; a read-only key is enough).",
  "  The key is read from the environment only, never from an argument, and is never printed.",
].join("\n");

export interface AppAuditIo {
  out: (text: string) => void;
  err: (text: string) => void;
  fetch?: (request: Request) => Promise<Response>;
}

/** What an API key looks like on a command line: an `sk_` key, or a bearer header. */
const KEY_LIKE = /sk_[A-Za-z0-9_]|bearer\s/i;
/** A path prefix: segments of URL-safe characters (never "." or ".."), nothing else. */
const PATH_PREFIX = /^\/?(?:(?!\.+(?:\/|$))[A-Za-z0-9._~-]+\/?)*$/;

/** The command: returns the exit code (0 listed, 1 refused or failed, 2 usage). */
export async function main(argv: string[], env: Record<string, string | undefined>, io: AppAuditIo): Promise<number> {
  const key = env.APP_API_KEY?.trim() ?? "";
  const accessKey = env.APP_ACCESS_KEY?.trim();
  // Before anything else: a key anywhere on the command line (an argument, an option, an option's value) ends up in
  // shell history and process lists. Refuse it, and never echo it.
  if (argv.some((a) => KEY_LIKE.test(a) || (key !== "" && a.includes(key)) || (accessKey && a.includes(accessKey)))) {
    io.err(`refusing an API key on the command line: put it in APP_API_KEY\n${USAGE}`);
    return 2;
  }
  let json = false;
  let max: number | undefined;
  let prefix: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--max" || arg === "--prefix") {
      const value = argv[i + 1];
      if (value === undefined) {
        io.err(`${arg} needs a value\n${USAGE}`);
        return 2;
      }
      i += 1;
      if (arg === "--max") {
        max = Number(value);
        if (!Number.isInteger(max) || max < 1) {
          io.err(`--max must be a positive integer\n${USAGE}`);
          return 2;
        }
      } else {
        if (!PATH_PREFIX.test(value)) {
          io.err(`--prefix must be a path prefix such as /api\n${USAGE}`);
          return 2;
        }
        prefix = value;
      }
    } else if (arg === "--help" || arg === "-h") {
      io.out(USAGE);
      return 0;
    } else if (arg.startsWith("-")) {
      // Only the option's name is shown, never a value given with it.
      const name = /^--?[a-z][a-z-]{0,30}(?==|$)/i.exec(arg)?.[0];
      io.err(`unknown option${name ? ` ${name}` : ""}\n${USAGE}`);
      return 2;
    } else positional.push(arg);
  }
  if (positional.length !== 1) {
    io.err(USAGE);
    return 2;
  }
  if (!key) {
    io.err(`APP_API_KEY is not set\n${USAGE}`);
    return 1;
  }
  const hide = (text: string) => (key ? text.split(key).join("[api key]") : text);
  const result = await auditApiKey({
    baseUrl: positional[0]!,
    key,
    ...(io.fetch ? { fetch: io.fetch } : {}),
    ...(accessKey ? { headers: { [ACCESS_KEY_HEADER]: accessKey } } : {}),
    ...(prefix !== undefined ? { prefix } : {}),
    ...(max !== undefined ? { maxEvents: max } : {}),
  });
  const shown = (text: string) => (accessKey ? hide(text).split(accessKey).join("[access key]") : hide(text));
  if (!result.ok) {
    io.err(shown(`app:audit: ${result.error}`));
    return 1;
  }
  io.out(shown(json ? JSON.stringify(result, null, 2) : formatAuditTable(result)));
  return 0;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main(process.argv.slice(2), process.env, { out: (t) => console.log(t), err: (t) => console.error(t) }).then(
    (code) => process.exit(code),
    (error) => {
      console.error("app:audit failed:", error instanceof Error ? error.name : "error");
      process.exit(1);
    },
  );
}
