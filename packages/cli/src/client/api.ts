// The app's typed API client. The types come from openapi.json (api.types.ts, written by `npm run client`); this file
// is yours to edit. It needs only `fetch`, so it runs in a browser and in a Worker. To use it in another project, copy
// this folder.
//
//   const api = createClient({ workspaceId: "..." });               // a browser on the app's own address: the session cookie
//   const api = createClient({ baseUrl: "https://...", apiKey });    // a server: an API key. Never put a key in a browser
//   const answer = await api.get("/api/notes/{id}", { path: { id } });
//   if (answer.ok) answer.data.item; else answer.error.message;
import type { ApiRoutes } from "./api.types";

export type ApiMethod = "get" | "post" | "put" | "patch" | "delete";
/** The paths that have a method. */
export type ApiPath<M extends ApiMethod> = { [P in keyof ApiRoutes]: ApiRoutes[P] extends Record<M, unknown> ? P : never }[keyof ApiRoutes];
/** What a route answers when it succeeds: `ApiData<"get", "/api/notes">`. */
export type ApiData<M extends ApiMethod, P extends ApiPath<M>> = ApiRoutes[P] extends Record<M, { answer: infer A }> ? A : never;

/** A refusal or failure. `code` is the app's own code, or `HTTP_<status>` when it answered only a text. */
export interface ApiError {
  code: string;
  message: string;
  /** The whole answer as it came. */
  body: unknown;
}

export type ApiAnswer<T> = { ok: true; status: number; data: T; headers: Headers } | { ok: false; status: number; error: ApiError; headers: Headers };

export interface CallOptions {
  /** The workspace of this call, instead of the client's. */
  workspaceId?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ClientOptions {
  /** Where the app is, for example `https://app.example.com`. Not needed in a browser on the app's own address. */
  baseUrl?: string;
  /** The workspace of every call: an id, or a function that answers the one chosen now. An API key has its own. */
  workspaceId?: string | (() => string | null | undefined);
  /** An API key of the app, for servers. Without one, a browser sends its session cookie. */
  apiKey?: string;
  /** `include` sends the session cookie to an app on another address of the same site (it must allow yours in PX_ALLOWED_ORIGINS). */
  credentials?: "include" | "same-origin" | "omit";
  /** Sent with every call. A Worker that acts for a signed-in user passes that user's `cookie` here. */
  headers?: Record<string, string>;
  /** Another fetch: `(url, init) => env.APP.fetch(url, init)` for a service binding. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

type Input<Route> = Pick<Route, Extract<keyof Route, "path" | "query" | "body" | "headers">>;
type Args<Route> = Record<never, never> extends Input<Route> ? [options?: Input<Route> & CallOptions] : [options: Input<Route> & CallOptions];
type Call<M extends ApiMethod> = <P extends ApiPath<M>>(
  path: P,
  ...args: ApiRoutes[P] extends Record<M, infer Route> ? Args<Route> : never
) => Promise<ApiAnswer<ApiData<M, P>>>;

export interface UntypedOptions extends CallOptions {
  path?: object;
  query?: object;
  body?: unknown;
}

export interface ApiClient {
  get: Call<"get">;
  post: Call<"post">;
  put: Call<"put">;
  patch: Call<"patch">;
  delete: Call<"delete">;
  /** A route openapi.json does not describe: you say what it answers, and nothing checks it. */
  request<T = unknown>(method: string, path: string, options?: UntypedOptions): Promise<ApiAnswer<T>>;
}

/** `/api/notes/{id}` with its values. A value that would change which route is called is refused. */
function fillPath(path: string, values: Record<string, unknown>): string {
  if (!/^\/(?![/\\])/.test(path)) throw new TypeError(`"${path}": a path starts with one /`);
  return path.replace(/\{([^{}]+)\}/g, (_, name: string) => {
    const value = values[name];
    const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
    if (text === "" || text === "." || text === "..") throw new TypeError(`${path}: "${text}" is not a value for {${name}}`);
    return encodeURIComponent(text);
  });
}

function queryString(values: Record<string, unknown>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(values))
    for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined && one !== null) query.append(name, String(one));
  const text = query.toString();
  return text && `?${text}`;
}

/** The app's error shapes as one: `{ error: { code, message } }`, `{ error: "text", code? }`, or no JSON at all. */
function errorOf(status: number, body: unknown): ApiError {
  const outer = (typeof body === "object" && body !== null ? body : {}) as { error?: unknown; code?: unknown; message?: unknown };
  const inner = (typeof outer.error === "object" && outer.error !== null ? outer.error : outer) as { code?: unknown; message?: unknown };
  const text = typeof outer.error === "string" ? outer.error : inner.message;
  return {
    code: typeof inner.code === "string" ? inner.code : `HTTP_${status}`,
    message: typeof text === "string" ? text : `The app answered ${status}`,
    body,
  };
}

/** Every call answers `{ ok, status, ... }`. It throws only when no answer came (no network, an abort) or a path value is missing. */
export function createClient(options: ClientOptions = {}): ApiClient {
  const base = (options.baseUrl ?? "").replace(/\/+$/, "");
  const send = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));

  async function request<T>(method: string, path: string, call: UntypedOptions = {}): Promise<ApiAnswer<T>> {
    const url = base + fillPath(path, (call.path ?? {}) as Record<string, unknown>) + queryString((call.query ?? {}) as Record<string, unknown>);
    const headers = new Headers(options.headers);
    const workspaceId = call.workspaceId ?? (typeof options.workspaceId === "function" ? options.workspaceId() : options.workspaceId);
    if (workspaceId) headers.set("x-workspace-id", workspaceId);
    if (options.apiKey) headers.set("authorization", `Bearer ${options.apiKey}`);
    if (call.body !== undefined) headers.set("content-type", "application/json");
    for (const [name, value] of Object.entries(call.headers ?? {})) if (value !== undefined) headers.set(name, value);
    const response = await send(url, {
      method: method.toUpperCase(),
      headers,
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      ...(call.signal ? { signal: call.signal } : {}),
      // Left out unless you set it: some Workers runtimes refuse the option.
      ...(options.credentials ? { credentials: options.credentials } : {}),
    } as RequestInit);
    const answer = { status: response.status, headers: response.headers };
    const text = await response.text();
    let body: unknown;
    try {
      body = text === "" ? undefined : JSON.parse(text);
    } catch {
      if (response.ok) return { ok: false, ...answer, error: { code: "NOT_JSON", message: "The answer is not JSON", body: text } };
      body = text;
    }
    return response.ok ? { ok: true, ...answer, data: body as T } : { ok: false, ...answer, error: errorOf(response.status, body) };
  }

  const method = (name: ApiMethod) => (path: string, call?: UntypedOptions) => request(name, path, call);
  return {
    get: method("get") as Call<"get">,
    post: method("post") as Call<"post">,
    put: method("put") as Call<"put">,
    patch: method("patch") as Call<"patch">,
    delete: method("delete") as Call<"delete">,
    request,
  };
}
