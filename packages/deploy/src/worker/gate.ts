// The wrapper around the assembled project when it is deployed. It is deploy-time code: the assembler's output is
// not changed, this module is bundled around it (see bundle.ts).
//
// Why it exists: the assembled project's identity is a header-trusting stub (C8), so anyone who can reach a deployed
// copy could act as any user in any workspace. Until real authentication exists, every request must carry a per-deploy
// access key, and the project never sees a request that does not. The single exception is GET /demo, a static page that
// holds no data and no key.
//
// Public mode (story 3.1): a project whose identity is a real guard (core-auth, oidc-verify: anything but the stub) does
// not need the key to protect its users, because every /api route already runs behind that guard. Such a project is
// deployed with `publicMode`, and then exactly two kinds of request skip the key: anything under /api (the brick and auth
// routes, each refused by the identity guard when it needs a user and has none) and GET /healthz. Everything else the
// deploy adds or the project serves keeps needing the key exactly as before: the signed /__px control-plane routes (the
// graph Workflow trigger among them), the /poc proof routes, /readyz, /openapi.json and any other path. The demo page is
// not served in public mode. Static assets (the landing page) are uploaded with `run_worker_first`, so every request
// reaches this code: a GET or HEAD that is neither public nor key-gated is answered from the ASSETS binding, with the
// security headers below added (Cloudflare's `_headers` file does not apply to responses a Worker returns, and its
// direct-upload handling is not documented). A path with no asset falls through to the key check, as before. The stub identity can never be deployed in public mode: bundle.ts refuses it.
//
// Story 3.8: the app's MCP endpoint (exactly /mcp) is public in public mode too. It accepts nothing but a bearer API key
// and sends each tool call back into the app, where the identity guard and every route check apply.
//
// Runs in workerd. It imports nothing from Node.

export const KEY_HEADER = "x-poc-key";
export const DEMO_PATH = "/demo";
/** In public mode, the paths that skip the key: the API prefix (and everything under it) and the liveness probe. */
export const PUBLIC_API_PREFIX = "/api";
export const PUBLIC_HEALTH_PATH = "/healthz";
/** Story 3.8: the app's MCP endpoint, public in public mode (exactly this path). */
export const PUBLIC_MCP_PATH = "/mcp";
/** Story 14.10: where MCP clients find the app's OAuth server; public (GET) only for an app with OAuth sign-in for /mcp. */
export const PUBLIC_MCP_OAUTH_PATHS: readonly string[] = ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"];
/** A key shorter than this is treated as "not configured", so a weak or empty value can never open the project. */
export const MIN_KEY_LENGTH = 16;

export interface Fetcher {
  fetch(request: Request, env: unknown, ctx: unknown): Response | Promise<Response>;
  /**
   * Story 14.54: the app's timed jobs, when an enabled brick has one. A build from before that story has no `skipsMissedSlots`:
   * after months without a run it would make up for all of them at once, so its jobs stay off, as they were when it was built.
   */
  scheduled?: ((controller: unknown, env: unknown, ctx: unknown) => unknown) & { skipsMissedSlots?: boolean };
  /** The app's queue handler, when an enabled brick has one. Nothing connects a deployed app to its queue yet, so nothing calls it. */
  queue?(batch: unknown, env: unknown, ctx: unknown): unknown;
}
export interface GateEnv {
  /** The deploy's access key, bound as a secret. */
  POC_ACCESS_KEY?: unknown;
  [binding: string]: unknown;
}

const encoder = new TextEncoder();
const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

/** Compares two secrets by their SHA-256 digests, byte by byte without stopping early, so timing says nothing about how much matched. */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i]! ^ b[i]!;
  return difference === 0;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/**
 * Story 3.1: headers every static asset response gets in public mode. The page cannot be framed (clickjacking of sign-in
 * or "create workspace"), types are not sniffed, the referrer is trimmed, and the default CSP allows the page's own
 * origin only (the reference template loads its script and stylesheet from it, with no inline code). A CSP the asset
 * already carries is kept, with frame-ancestors 'none' appended when it lacks one.
 */
export const ASSET_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

/** Paths the deploy keeps behind the key: never looked up as assets. */
const KEY_ONLY_PREFIXES = ["/__px", "/poc", "/readyz", "/openapi.json", DEMO_PATH];
const isKeyOnlyPath = (path: string) => KEY_ONLY_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));

/** An asset response with ASSET_SECURITY_HEADERS applied (a stricter CSP the asset carries is kept). */
export function withAssetSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  const csp = headers.get("content-security-policy");
  if (csp) {
    if (!/frame-ancestors/i.test(csp)) headers.set("content-security-policy", `${csp}; frame-ancestors 'none'`);
  } else headers.set("content-security-policy", ASSET_SECURITY_HEADERS["content-security-policy"]!);
  headers.set("x-content-type-options", ASSET_SECURITY_HEADERS["x-content-type-options"]!);
  headers.set("referrer-policy", ASSET_SECURITY_HEADERS["referrer-policy"]!);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

const DEMO_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // The page is one inline script that talks to its own origin and nothing else.
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Routes the deploy adds beside the project's own. Called only after the access key has been checked; null means "not mine, give it to the project". */
export type ExtraRoutes = (request: Request, env: never) => Promise<Response | null>;

/**
 * Whether a request may skip the key in public mode: a path under /api (exactly "/api" or starting with "/api/"), exactly
 * /mcp (story 3.8: the app's MCP endpoint, bearer API keys only), or GET (or HEAD) /healthz. Compared on the path the URL parser gives, so "/API", "/api.json", "/apix" or "//api" are not it.
 */
export function isPublicRequest(request: Request, url: URL): boolean {
  const path = url.pathname;
  if (path === PUBLIC_API_PREFIX || path.startsWith(`${PUBLIC_API_PREFIX}/`)) return true;
  if (path === PUBLIC_MCP_PATH) return true;
  return path === PUBLIC_HEALTH_PATH && (request.method === "GET" || request.method === "HEAD");
}

export interface GatedWorkerOptions {
  app: Fetcher;
  demoHtml: string;
  extra?: ExtraRoutes;
  /** Story 3.1: the project's identity is a real guard, so /api and GET /healthz are served without the key. Never set for the stub. */
  publicMode?: boolean;
  /** Story 14.10: the project offers OAuth sign-in for /mcp, so its two metadata documents need no key either. */
  mcpOAuth?: boolean;
}

export function createGatedWorker(options: GatedWorkerOptions) {
  const publicMode = options.publicMode === true;
  const { app } = options;
  return {
    // Cloudflare calls these two itself, never a visitor, so they need no key. Their promise is returned: a job that fails
    // is a failed run in the cron's history. A handler the app does not have is left out, not empty.
    ...(typeof app.scheduled === "function" && app.scheduled.skipsMissedSlots === true
      ? { scheduled: async (controller: unknown, env: GateEnv, ctx: unknown) => app.scheduled!(controller, env, ctx) }
      : {}),
    ...(typeof app.queue === "function" ? { queue: async (batch: unknown, env: GateEnv, ctx: unknown) => app.queue!(batch, env, ctx) } : {}),
    async fetch(request: Request, env: GateEnv, ctx: unknown): Promise<Response> {
      const url = new URL(request.url);
      // Public mode: the project's own API and its liveness probe, straight to the project (never to the deploy's extra routes).
      if (publicMode && isPublicRequest(request, url)) return options.app.fetch(request, env, ctx);
      if (publicMode && options.mcpOAuth === true && request.method === "GET" && PUBLIC_MCP_OAUTH_PATHS.includes(url.pathname))
        return options.app.fetch(request, env, ctx);
      // Public mode: static assets, with the security headers. No asset there: on to the key check, as before.
      const assets = env.ASSETS as AssetsBinding | undefined;
      if (
        publicMode &&
        assets &&
        typeof assets.fetch === "function" &&
        (request.method === "GET" || request.method === "HEAD") &&
        !isKeyOnlyPath(url.pathname)
      ) {
        const asset = await assets.fetch(request);
        if (asset.status !== 404) return withAssetSecurityHeaders(asset);
      }
      if (!publicMode && request.method === "GET" && url.pathname === DEMO_PATH) return new Response(options.demoHtml, { status: 200, headers: DEMO_HEADERS });

      const expected = env.POC_ACCESS_KEY;
      // Fail closed: with no usable key configured, nobody gets in, including a caller who sends an empty one.
      if (typeof expected !== "string" || expected.length < MIN_KEY_LENGTH) return json(503, { error: "this deployment has no access key configured" });

      const given = request.headers.get(KEY_HEADER);
      if (given === null || !(await sameSecret(given, expected))) return json(401, { error: "unauthorized" });

      const extra = await options.extra?.(request, env as never);
      if (extra) return extra;
      return options.app.fetch(request, env, ctx);
    },
  };
}
