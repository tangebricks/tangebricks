// Story 2.14: the e2e backend's stand-ins for a connected project's outside world. A made-up app at
// https://shop.example answers its status endpoint, and Cloudflare's Analytics Engine SQL API answers with fixed rows;
// nothing here reaches a real app or Cloudflare. Host resolution is an offline table, so the egress guard still runs.
import { answerCloudflareAccounts } from "./cloudflare-stand-in.ts";
import type { StudioApiAppOptions } from "../../studio-api/src/index.ts";

export const E2E_CONNECTED_STATUS_KEY = "e2e-made-up-status-key-5be0c1d2";
/** Story 3.10: the key a project is rotated onto. The app accepts it; a stale key it does not know is refused. */
export const E2E_CONNECTED_ROTATED_STATUS_KEY = "e2e-made-up-rotated-key-9d3f7a61";
const ACCEPTED_STATUS_KEYS = new Set([E2E_CONNECTED_STATUS_KEY, E2E_CONNECTED_ROTATED_STATUS_KEY]);

const STATUS = {
  version: 1,
  project: "shop",
  generatedAt: "2026-11-28T10:00:00.000Z",
  bricks: [
    { id: "core-auth", version: "1.0.0" },
    { id: "credit-wallet", version: "1.2.0" },
  ],
  switch: { variable: "ROUTE_SWITCH", groups: { auth: "brick", wallet: "shadow" } },
  shadow: [{ group: "wallet", exact: true, compared: 40, differing: 0, checkedAt: "2026-11-28T09:55:00.000Z" }],
};

const ROWS = [
  { grp: "auth", handler: "brick", status: "2xx", requests: "900", first_seen: "2026-11-20 09:15:00" },
  { grp: "auth", handler: "brick", status: "5xx", requests: "9", first_seen: "2026-11-21 00:00:00" },
  { grp: "auth", handler: "app", status: "2xx", requests: "90", first_seen: "2026-11-01 00:00:00" },
  { grp: "auth", handler: "app", status: "error", requests: "10", first_seen: "2026-11-01 00:00:00" },
  { grp: "wallet", handler: "shadow", status: "2xx", requests: "400", first_seen: "2026-11-26 13:40:00" },
];

async function statusFetch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname !== "shop.example" || url.pathname !== "/_tangebricks/status") return new Response("not found", { status: 404 });
  const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!ACCEPTED_STATUS_KEYS.has(bearer)) return new Response("not found", { status: 404 });
  return Response.json(STATUS);
}

async function cloudflareFetch(request: Request): Promise<Response> {
  const accounts = answerCloudflareAccounts(request);
  if (accounts) return accounts;
  if (!/\/accounts\/[0-9a-f]{32}\/analytics_engine\/sql$/.test(new URL(request.url).pathname)) {
    return Response.json({ success: false, errors: [{ code: 7003, message: "not stubbed in e2e" }] }, { status: 404 });
  }
  return Response.json({ meta: [], data: ROWS, rows: ROWS.length });
}

export const e2eConnectedProjectOptions: StudioApiAppOptions = {
  // In the e2e backend (PX_DEPLOY_CLIENT=fake) the deploy routes use the in-memory fake; only the Analytics Engine
  // query, and a sign-in's list of accounts (story 16.6), reach this fetch.
  deploy: { fetch: cloudflareFetch },
  connectedProjects: { fetch: statusFetch, resolveHost: async (host) => (host.endsWith(".example") ? ["93.184.216.34"] : []), timeoutMs: 2_000 },
};
