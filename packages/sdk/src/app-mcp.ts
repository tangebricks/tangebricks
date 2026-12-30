// Story 3.8: the MCP server an assembled app exposes at /mcp, so a second AI agent can operate the app.
//
// The tools are the app's own OpenAPI operations, derived at assembly (`mcp-tools.json`). A tool call is the HTTP
// request: it is re-entered into the app (`dispatch`, the app's own fetch) with the caller's `Authorization: Bearer`
// header, so every guard the route has applies unchanged (identity, workspace, scope, permission, rate limits), and the
// tool result carries the route's own status and body. Nothing else of the caller's request is passed on: no cookie, no
// workspace header, no other credential. The one header a tool sets from its arguments is Idempotency-Key (story 6.11),
// from the `idempotencyKey` argument of a tool whose route reads it.
//
// - Authentication: only a scoped API key in `Authorization: Bearer <key>`, checked by the authenticator the app is
//   assembled with (public-api-keys). A cookie is never read. With no authenticator the assembler does not mount this.
// - Each call is audited (`mcp.tool_call`: the tool's name, the HTTP status and the key id; never the arguments).
// - Per-key rate limit (the shared limiter's `mcp-key` bucket, overridable with PX_RATE_LIMITS), a body cap, no batches,
//   JSON responses only (no SSE stream holds the Worker open), Origin validation, and errors without stack traces.
// - Protocol: dual-era. A request whose params carry `_meta["io.modelcontextprotocol/protocolVersion"]` is served
//   statelessly under that revision (2026-07-28: header/body validation, `server/discover`). Any other request follows the
//   initialize-based revisions (2025-11-25, 2025-06-18, 2025-03-26): `initialize` answers with the client's version when
//   supported, else the latest; an MCP-Protocol-Version header naming a version this server does not speak is refused.
//   No session id is ever issued.
import { noteInnerRequest } from "./error-report.ts";
import { isOriginAllowed, allowedOriginsFromEnv } from "./http-guards.ts";
import { effectiveRateLimit, hitRateLimit, RATE_LIMITS_ENV, rateLimitStorageKey } from "./rate-limit.ts";
import type { D1Like } from "./d1.ts";
import type { EntityToolsConfig } from "./entity-mcp-tools.ts";

/** Where an assembled app serves its MCP server. */
export const APP_MCP_PATH = "/mcp";
/** The largest request body accepted (bytes). */
export const APP_MCP_MAX_BODY_BYTES = 64 * 1024;
/** The largest route answer passed back as a tool result (bytes); a larger one is a tool error, never truncated. */
export const APP_MCP_MAX_RESULT_BYTES = 1024 * 1024;
/** The per-key limit on MCP requests, in the shared limiter's `mcp-key` bucket (PX_RATE_LIMITS overrides it). */
export const APP_MCP_RATE_LIMIT = Object.freeze({ bucket: "mcp-key", limit: 120, windowSeconds: 60 });
/** The audit action of a tool call. */
export const APP_MCP_AUDIT_ACTION = "mcp.tool_call";
/** The stateless revision this server speaks (per-request `_meta`). */
export const APP_MCP_MODERN_VERSIONS: readonly string[] = Object.freeze(["2026-07-28"]);
/** The initialize-based revisions this server speaks, newest first. */
export const APP_MCP_LEGACY_VERSIONS: readonly string[] = Object.freeze(["2025-11-25", "2025-06-18", "2025-03-26"]);
/** Every revision this server speaks, newest first. */
export const APP_MCP_SUPPORTED_VERSIONS: readonly string[] = Object.freeze([...APP_MCP_MODERN_VERSIONS, ...APP_MCP_LEGACY_VERSIONS]);

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** One tool: one OpenAPI operation of the app. */
export interface AppMcpTool {
  name: string;
  title?: string;
  description: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** The operation's path, with `{param}` placeholders. */
  path: string;
  pathParams: string[];
  queryParams: string[];
  /** Whether the tool takes a `body` argument: not at all, optionally, or always. */
  body: "none" | "optional" | "required";
  readOnly: boolean;
  /**
   * Story 6.11: whether the route reads an `Idempotency-Key` header. Then the tool takes an `idempotencyKey` argument
   * (1 to 200 characters), sent as that header and as nothing else; a tool without this refuses the argument.
   */
  idempotencyKey?: "optional" | "required";
  /** The brick that serves the route, when the OpenAPI document names one. */
  brick?: string;
  inputSchema: Record<string, unknown>;
}

/** What the assembler writes to `mcp-tools.json`. */
export interface AppMcpToolSet {
  version: 1;
  tools: AppMcpTool[];
  /**
   * Story 4.17: where the entity tools come from. The brick tools are listed; the entity tools are derived from the
   * app's entities.json when it starts (`withEntityTools`), with these rules.
   */
  entityTools?: EntityToolsConfig;
}

/** The verified caller of one MCP request. */
export interface AppMcpCaller {
  keyId: string;
  workspaceId: string;
  /** The audit actor (for an API key, `apikey:<keyId>`). */
  actorId: string;
  /** Whether the key's scopes allow a request with this HTTP method. */
  allowsMethod(method: string): boolean;
  /** Story 14.10: the person who connected the app, for an OAuth caller; its audit rows name them. */
  userId?: string;
  /** What the MCP request limit counts, when not the key id: a person's connections to one workspace share one limit. */
  limitKey?: string;
}

export type AppMcpAuthResult =
  { ok: true; caller: AppMcpCaller } | { ok: false; status: 401 | 403 | 429 | 503; code: string; message: string; retryAfter?: number };

/** Authenticates the bearer token of a request. `c` is the request's Hono context. */
export type AppMcpAuthenticator = (token: string, c: never) => Promise<AppMcpAuthResult>;

/**
 * Story 14.10: OAuth sign-in for the endpoint, from a brick that declares `worker.mcpOAuth`. Without it nothing here
 * changes: API keys only, and the plain 401.
 */
export interface AppMcpOAuth {
  /** True for a bearer value only this can authenticate (its own token prefix); any other goes to the API-key authenticator. */
  handles(token: string): boolean;
  /** `audit` is the handler's own recorder, for a connection that turns out to have ended. */
  authenticate(token: string, c: never, audit?: AppMcpAuditRecorder): Promise<AppMcpAuthResult>;
  /** The `WWW-Authenticate` value: with `insufficientScope` for a token that may not write, else for a missing or refused one. */
  challenge(request: Request, reason: "none" | "invalid" | "insufficientScope"): string;
}

/** The audit surface the handler writes through (audit-trail's `auditRecorder` has this shape). */
export interface AppMcpAuditRecorder {
  record(
    db: D1Like,
    workspaceId: string,
    entry: { actorId: string; actorType?: "user" | "system"; action: string; targetType: string; targetId: string; metadata?: Record<string, unknown> },
  ): Promise<unknown>;
}

/** The parts of a Hono context the handler uses. */
export interface AppMcpContext {
  req: { raw: Request };
  env: unknown;
  executionCtx?: unknown;
  /** Story 4.28: the request variables (Hono's c.get), for the request ID the inner calls carry. */
  get?(key: string): unknown;
}

export interface AppMcpOptions {
  tools: AppMcpToolSet | readonly AppMcpTool[];
  authenticate: AppMcpAuthenticator;
  /** Story 14.10: OAuth access tokens beside the API keys. */
  oauth?: AppMcpOAuth;
  audit: AppMcpAuditRecorder;
  /** Re-enters the app with a request (the assembled entry passes its own `app.fetch`). */
  dispatch: (request: Request, env: unknown, executionCtx: unknown) => Response | Promise<Response>;
  /** The server name in initialize and discover answers. */
  serverName?: string;
  /** Where the audit rows and rate-limit counters live. Default `env.DB`. */
  db?: (env: Record<string, unknown>) => D1Like | undefined;
  /** The clock, in milliseconds. Tests only. */
  now?: () => number;
}

const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
} as const;

type Id = string | number | null;

/** A JSON-RPC error. `id` is always present: `null` when the request's id could not be read. */
function rpcError(id: Id, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0" as const, id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

/**
 * The requests this handler sends back into the app for a tool call. Only this module adds to it, so a request in it was
 * made here and cannot be forged by a header. The API-key identity skips its per-IP limiter for these: the MCP request
 * itself was already counted when its key was authenticated.
 */
const SUBREQUESTS = new WeakSet<object>();

/** True for a request the app's MCP handler made itself to run a tool call (never for a request from outside). */
export function isAppMcpSubrequest(request: unknown): boolean {
  return typeof request === "object" && request !== null && SUBREQUESTS.has(request);
}

/** Reads a body up to `cap` bytes, counting as it streams; null as soon as it is longer (the rest is never read). */
async function readCapped(body: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The headers an allowed cross-origin caller gets: its exact origin, never credentials. */
const CORS_ALLOW_HEADERS = "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name";
function corsHeaders(origin: string): Record<string, string> {
  return { "access-control-allow-origin": origin, "access-control-expose-headers": "x-request-id", vary: "Origin" };
}

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** Decodes the `=?base64?…?=` sentinel form of an Mcp-Name header; any other value is returned as it is. */
export function decodeMcpHeaderValue(value: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(value);
  if (!m) return value;
  try {
    const bytes = Uint8Array.from(atob(m[1]!), (ch) => ch.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

/** The tool as `tools/list` shows it. */
function describeTool(tool: AppMcpTool) {
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      readOnlyHint: tool.readOnly,
      destructiveHint: tool.method === "DELETE",
      idempotentHint: tool.method === "GET" || tool.method === "PUT" || tool.method === "DELETE",
      openWorldHint: false,
    },
  };
}

type Built = { ok: true; url: string; body: string | undefined; idempotencyKey?: string } | { ok: false; message: string };

/** The longest `idempotencyKey` argument a tool accepts. */
const MAX_IDEMPOTENCY_KEY = 200;

/** The HTTP request a tool call stands for, from the tool's declared arguments only. */
export function buildToolRequest(tool: AppMcpTool, args: Record<string, unknown>, origin: string): Built {
  const known = new Set([
    ...tool.pathParams,
    ...tool.queryParams,
    ...(tool.body === "none" ? [] : ["body"]),
    ...(tool.idempotencyKey ? ["idempotencyKey"] : []),
  ]);
  for (const key of Object.keys(args)) if (!known.has(key)) return { ok: false, message: `unknown argument "${key.slice(0, 60)}"` };
  // Story 6.11: the Idempotency-Key header, from its own argument only.
  let idempotencyKey: string | undefined;
  if (tool.idempotencyKey) {
    const value = args.idempotencyKey;
    if (value === undefined) {
      if (tool.idempotencyKey === "required") return { ok: false, message: `"idempotencyKey" is required` };
    } else if (typeof value !== "string" || value.length === 0 || value.length > MAX_IDEMPOTENCY_KEY || !/^[!-~]+$/.test(value)) {
      return { ok: false, message: `"idempotencyKey" must be 1 to ${MAX_IDEMPOTENCY_KEY} visible ASCII characters` };
    } else idempotencyKey = value;
  }
  let path = tool.path;
  for (const name of tool.pathParams) {
    const value = args[name];
    if (typeof value !== "string" && typeof value !== "number") return { ok: false, message: `"${name}" is required (a string)` };
    const text = String(value);
    if (text.length === 0 || text.length > 200) return { ok: false, message: `"${name}" must be 1 to 200 characters` };
    // "." and ".." would be dot segments: the URL would resolve to another route.
    if (text === "." || text === "..") return { ok: false, message: `"${name}" may not be "." or ".."` };
    path = path.replace(`{${name}}`, encodeURIComponent(text));
  }
  const url = new URL(path, origin);
  // The URL must be the tool's own route: each parameter exactly one encoded segment, nothing resolved away.
  if (url.pathname !== path || url.origin !== new URL(origin).origin) return { ok: false, message: "the arguments do not name this tool's route" };
  for (const name of tool.queryParams) {
    const value = args[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
      return { ok: false, message: `"${name}" must be a string, number or boolean` };
    url.searchParams.set(name, String(value));
  }
  let body: string | undefined;
  if (tool.body !== "none") {
    const value = args.body;
    if (value === undefined) {
      if (tool.body === "required") return { ok: false, message: `"body" is required` };
    } else if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, message: `"body" must be an object` };
    } else body = JSON.stringify(value);
  }
  return { ok: true, url: url.toString(), body, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) };
}

function toolsOf(set: AppMcpOptions["tools"]): readonly AppMcpTool[] {
  return Array.isArray(set) ? set : (set as AppMcpToolSet).tools;
}

/**
 * The /mcp handler, mounted by the assembled entry with `app.all("/mcp", createAppMcpHandler({...}))`. Returns a
 * function with Hono's handler shape.
 */
export function createAppMcpHandler(options: AppMcpOptions) {
  const tools = toolsOf(options.tools);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const serverInfo = { name: options.serverName ?? "tangebricks-app", version: "1.0.0" };
  const instructions =
    "Each tool is one route of this app's API. A call answers with the route's own HTTP status and JSON body. Your API key acts in its own workspace only, with its own scopes and role.";

  return async (c: AppMcpContext): Promise<Response> => {
    const request = c.req.raw;
    const env = (c.env ?? {}) as Record<string, unknown>;
    // 1. Where it came from: a browser page always sends Origin. Only the app's own origin and PX_ALLOWED_ORIGINS pass.
    const origin = request.headers.get("origin");
    if (origin !== null && !isOriginAllowed(origin, request.url, allowedOriginsFromEnv(env)))
      return reply(403, rpcError(null, ERR.invalidRequest, "Origin not allowed"));
    // An allowed browser origin: its preflight is answered, and every answer names it (never with credentials).
    if (origin !== null && request.method === "OPTIONS")
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders(origin),
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": CORS_ALLOW_HEADERS,
          "access-control-max-age": "600",
        },
      });
    const response = await handle(c, request, env);
    if (origin === null) return response;
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };

  async function handle(c: AppMcpContext, request: Request, env: Record<string, unknown>): Promise<Response> {
    try {
      // 2. One endpoint, POST only: no server stream and no sessions to end.
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });

      // 3. Who is asking: a bearer API key and nothing else. A cookie is never read.
      const bearer = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (bearer === undefined)
        return reply(401, rpcError(null, ERR.invalidRequest, "Send an API key as Authorization: Bearer <key>; cookies are not accepted here"), {
          "www-authenticate": options.oauth?.challenge(request, "none") ?? 'Bearer realm="mcp"',
        });
      const oauth = options.oauth?.handles(bearer) ? options.oauth : undefined;
      const auth = oauth ? await oauth.authenticate(bearer, c as never, options.audit) : await options.authenticate(bearer, c as never);
      if (!auth.ok)
        return reply(auth.status, rpcError(null, auth.status === 429 ? ERR.internal : ERR.invalidRequest, auth.message, { code: auth.code }), {
          ...(auth.status === 401 ? { "www-authenticate": options.oauth?.challenge(request, "invalid") ?? 'Bearer realm="mcp"' } : {}),
          ...(auth.retryAfter ? { "retry-after": String(auth.retryAfter) } : {}),
        });
      const caller = auth.caller;

      // 4. Per-key rate limit, counted before any work. Fails closed: an MCP caller is never let through uncounted.
      const db = options.db ? options.db(env) : (env.DB as D1Like | undefined);
      try {
        if (!db || typeof db.prepare !== "function") throw new Error("no database binding");
        const { limit, windowSeconds } = effectiveRateLimit(APP_MCP_RATE_LIMIT, env[RATE_LIMITS_ENV]);
        const key = await rateLimitStorageKey(APP_MCP_RATE_LIMIT.bucket, caller.limitKey ?? `apikey:${caller.keyId}`);
        const hit = await hitRateLimit(db, key, limit, windowSeconds, options.now ? options.now() : Date.now());
        if (!hit.allowed)
          return reply(429, rpcError(null, ERR.internal, "Too many MCP requests for this key", { code: "RATE_LIMITED", retryAfter: hit.retryAfter }), {
            "retry-after": String(hit.retryAfter),
          });
      } catch (error) {
        console.error("mcp rate limiter unavailable:", error instanceof Error ? error.message : String(error));
        return reply(503, rpcError(null, ERR.internal, "Rate limiter unavailable", { code: "RATE_LIMIT_UNAVAILABLE" }));
      }

      // 5. A request this server can read: JSON, within the size cap, one message.
      if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
        return reply(415, rpcError(null, ERR.invalidRequest, "Send Content-Type: application/json"));
      const accept = request.headers.get("accept");
      if (accept !== null && !/application\/json|\*\/\*/i.test(accept))
        return reply(406, rpcError(null, ERR.invalidRequest, "This server answers application/json"));
      const declared = Number(request.headers.get("content-length") ?? 0);
      if (Number.isFinite(declared) && declared > APP_MCP_MAX_BODY_BYTES) return reply(413, rpcError(null, ERR.invalidRequest, "Request too large"));
      // Counted as it streams (a chunked body has no Content-Length): never more than the cap is held.
      const raw = await readCapped(request.body, APP_MCP_MAX_BODY_BYTES);
      if (raw === null) return reply(413, rpcError(null, ERR.invalidRequest, "Request too large"));
      let message: unknown;
      try {
        message = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return reply(400, rpcError(null, ERR.parse, "The body is not valid JSON"));
      }
      if (Array.isArray(message))
        return reply(400, rpcError(null, ERR.invalidRequest, "Batch requests are not supported: send one JSON-RPC message per request"));
      if (typeof message !== "object" || message === null) return reply(400, rpcError(null, ERR.invalidRequest, "Send one JSON-RPC message"));
      const rpc = message as Record<string, unknown>;
      if (rpc.jsonrpc !== "2.0") return reply(400, rpcError(null, ERR.invalidRequest, 'jsonrpc must be "2.0"'));
      // A notification (or a stray response) is accepted with no answer.
      if (typeof rpc.method !== "string") {
        if (("result" in rpc || "error" in rpc) && "id" in rpc) return new Response(null, { status: 202 });
        return reply(400, rpcError(null, ERR.invalidRequest, "A message needs a method"));
      }
      if (!("id" in rpc)) return new Response(null, { status: 202 });
      if (typeof rpc.id !== "string" && typeof rpc.id !== "number") return reply(400, rpcError(null, ERR.invalidRequest, "id must be a string or a number"));
      const id = rpc.id;
      const method = rpc.method;
      const params = rpc.params === undefined ? {} : rpc.params;
      if (typeof params !== "object" || params === null || Array.isArray(params))
        return reply(400, rpcError(id, ERR.invalidParams, "params must be an object"));
      const p = params as Record<string, unknown>;

      // 6. Which revision. A request carrying the per-request version in _meta is modern; anything else is initialize-based.
      const meta = typeof p._meta === "object" && p._meta !== null && !Array.isArray(p._meta) ? (p._meta as Record<string, unknown>) : {};
      const modernVersion = typeof meta[META_VERSION] === "string" ? (meta[META_VERSION] as string) : undefined;
      const headerVersion = request.headers.get("mcp-protocol-version");
      const modern = modernVersion !== undefined;
      if (modern) {
        if (headerVersion !== modernVersion)
          return reply(
            400,
            rpcError(
              id,
              ERR.headerMismatch,
              `Header mismatch: MCP-Protocol-Version ${headerVersion === null ? "is missing" : `"${headerVersion.slice(0, 40)}"`} but the body says "${modernVersion.slice(0, 40)}"`,
            ),
          );
        if (!APP_MCP_MODERN_VERSIONS.includes(modernVersion))
          return reply(
            400,
            rpcError(id, ERR.unsupportedVersion, "Unsupported protocol version", {
              supported: APP_MCP_SUPPORTED_VERSIONS,
              requested: modernVersion.slice(0, 40),
            }),
          );
        const headerMethod = request.headers.get("mcp-method");
        if (headerMethod !== method)
          return reply(
            400,
            rpcError(id, ERR.headerMismatch, `Header mismatch: Mcp-Method ${headerMethod === null ? "is missing" : "does not match the body's method"}`),
          );
        if (method === "tools/call") {
          const headerName = request.headers.get("mcp-name");
          const decoded = headerName === null ? null : decodeMcpHeaderValue(headerName);
          if (decoded === null || decoded !== p.name)
            return reply(
              400,
              rpcError(id, ERR.headerMismatch, `Header mismatch: Mcp-Name ${headerName === null ? "is missing" : "does not match the body's tool name"}`),
            );
        }
      } else if (headerVersion !== null && method !== "initialize" && !APP_MCP_LEGACY_VERSIONS.includes(headerVersion)) {
        if (APP_MCP_MODERN_VERSIONS.includes(headerVersion))
          return reply(
            400,
            rpcError(id, ERR.headerMismatch, `Header mismatch: MCP-Protocol-Version is ${headerVersion} but the body carries no _meta protocol version`),
          );
        return reply(
          400,
          rpcError(id, ERR.unsupportedVersion, "Unsupported protocol version", {
            supported: APP_MCP_SUPPORTED_VERSIONS,
            requested: headerVersion.slice(0, 40),
          }),
        );
      }
      const complete = (result: Record<string, unknown>) => (modern ? { resultType: "complete", ...result } : result);
      const ok = (result: Record<string, unknown>) => reply(200, { jsonrpc: "2.0", id, result: complete(result) });
      const notFound = () => reply(modern ? 404 : 200, rpcError(id, ERR.methodNotFound, `Method not found: ${method.slice(0, 100)}`));

      switch (method) {
        case "initialize": {
          if (modern) return notFound();
          const requested = typeof p.protocolVersion === "string" ? p.protocolVersion : "";
          return ok({
            protocolVersion: APP_MCP_LEGACY_VERSIONS.includes(requested) ? requested : APP_MCP_LEGACY_VERSIONS[0]!,
            capabilities: { tools: { listChanged: false } },
            serverInfo,
            instructions,
          });
        }
        case "server/discover":
          if (!modern) return notFound();
          return ok({ supportedVersions: APP_MCP_SUPPORTED_VERSIONS, capabilities: { tools: {} }, _meta: { [META_SERVER_INFO]: serverInfo }, instructions });
        case "ping":
          return ok({});
        case "tools/list":
          // Only what the key's scopes allow: a read-only key sees no write tool.
          return ok({ tools: tools.filter((t) => caller.allowsMethod(t.method)).map(describeTool) });
        case "tools/call": {
          // Every call is audited before anything happens; if that write fails, nothing is done (fail closed).
          const auditUnavailable = () => reply(503, rpcError(id, ERR.internal, "Audit log unavailable; nothing was done", { code: "AUDIT_UNAVAILABLE" }));
          const name = p.name;
          const tool = typeof name === "string" ? byName.get(name) : undefined;
          if (!tool) {
            const shown = typeof name === "string" ? name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100) || "(empty)" : "(no name)";
            if (!(await audit(db!, caller, shown, { phase: "refused", reason: "unknown-tool" }))) return auditUnavailable();
            return reply(200, rpcError(id, ERR.invalidParams, `Unknown tool: ${shown}`));
          }
          const args = p.arguments === undefined ? {} : p.arguments;
          const built =
            typeof args !== "object" || args === null || Array.isArray(args)
              ? ({ ok: false, message: "arguments must be an object" } as const)
              : buildToolRequest(tool, args as Record<string, unknown>, new URL(request.url).origin);
          // Bad arguments are the model's to fix: a tool error it can read, nothing sent to the app. The refusal is
          // audited with its reason, never with the argument values.
          if (!built.ok) {
            if (!(await audit(db!, caller, tool.name, { phase: "refused", reason: "invalid-arguments", method: tool.method, path: tool.path })))
              return auditUnavailable();
            return ok({ content: [{ type: "text", text: `Invalid arguments: ${built.message}` }], isError: true });
          }
          // A write the key's scopes do not allow is still sent, so the app refuses it exactly as over HTTP; the attempt
          // row says why it will be refused.
          const overScope = !caller.allowsMethod(tool.method);
          // Story 14.10: an OAuth client is told which scope is missing (403 insufficient_scope), so it can ask the person for it.
          if (overScope && oauth) {
            if (!(await audit(db!, caller, tool.name, { phase: "refused", reason: "over-scope", method: tool.method, path: tool.path })))
              return auditUnavailable();
            return reply(403, rpcError(id, ERR.invalidRequest, "This connection may only read", { code: "INSUFFICIENT_SCOPE" }), {
              "www-authenticate": oauth.challenge(request, "insufficientScope"),
            });
          }
          if (
            !(await audit(db!, caller, tool.name, { phase: "attempt", method: tool.method, path: tool.path, ...(overScope ? { reason: "over-scope" } : {}) }))
          )
            return auditUnavailable();

          // The same request a plain HTTP client with this key would send: its bearer header and nothing else of ours.
          const headers = new Headers({ authorization: request.headers.get("authorization")!, accept: "application/json" });
          const ip = request.headers.get("cf-connecting-ip");
          if (ip) headers.set("cf-connecting-ip", ip);
          // Story 4.28: the inner call carries this request's ID, so a failure line it writes has the ID the caller sees.
          const requestId = typeof c.get === "function" ? c.get("requestId") : undefined;
          if (typeof requestId === "string") headers.set("x-request-id", requestId);
          if (built.body !== undefined) headers.set("content-type", "application/json");
          if (built.idempotencyKey !== undefined) headers.set("idempotency-key", built.idempotencyKey);
          let executionCtx: unknown;
          try {
            executionCtx = c.executionCtx;
          } catch {
            executionCtx = undefined;
          }
          const subrequest = new Request(built.url, { method: tool.method, headers, ...(built.body !== undefined ? { body: built.body } : {}) });
          SUBREQUESTS.add(subrequest);
          // Story 14.14: an error report about the inner call waits until this response is ready.
          noteInnerRequest(subrequest, c);
          const answer = await options.dispatch(subrequest, c.env, executionCtx);
          const status = answer.status;
          const bytes = await readCapped(answer.body, APP_MCP_MAX_RESULT_BYTES);
          await audit(db!, caller, tool.name, {
            phase: "outcome",
            method: tool.method,
            path: tool.path,
            status,
            ...(overScope ? { reason: "over-scope" } : {}),
            ...(bytes === null ? { reason: "result-too-large" } : {}),
          });
          if (bytes === null)
            return ok({ content: [{ type: "text", text: `The route answered ${status} with more than ${APP_MCP_MAX_RESULT_BYTES} bytes` }], isError: true });
          const text = new TextDecoder().decode(bytes);
          let body: unknown = text;
          try {
            body = text.length > 0 ? JSON.parse(text) : null;
          } catch {
            body = text;
          }
          const structured = { status, body };
          return ok({
            content: [{ type: "text", text: JSON.stringify(structured) }],
            structuredContent: structured,
            ...(status >= 400 ? { isError: true } : {}),
          });
        }
        default:
          return notFound();
      }
    } catch (error) {
      console.error("mcp:", error instanceof Error ? error.message : String(error));
      return reply(500, rpcError(null, ERR.internal, "Internal error"));
    }
  }

  /**
   * One audit row of a tool call (action `mcp.tool_call`): `phase` "attempt" before the call is sent, "outcome" (with the
   * HTTP status) after, or "refused" (with the reason) for a call that was never sent. It names the tool and the key id;
   * never the arguments, the body or the key. Returns whether the row was written.
   */
  async function audit(db: D1Like, caller: AppMcpCaller, toolName: string, metadata: Record<string, unknown>): Promise<boolean> {
    try {
      await options.audit.record(db, caller.workspaceId, {
        actorId: caller.actorId,
        actorType: "user",
        action: APP_MCP_AUDIT_ACTION,
        targetType: "mcp_tool",
        targetId: toolName,
        metadata: { tool: toolName, keyId: caller.keyId, ...(caller.userId ? { userId: caller.userId } : {}), ...metadata },
      });
      return true;
    } catch (error) {
      console.error("mcp audit row not written:", error instanceof Error ? error.message : String(error));
      return false;
    }
  }
}
