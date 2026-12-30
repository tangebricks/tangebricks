// Story 2.14: connected projects. An existing app that runs bricks is added to an org by a member with token custody,
// and Studio shows its migration: where each route group's switch stands (from the app's status endpoint), how much
// traffic each handler answered and with what errors (from the app's Analytics Engine dataset), and since when each
// group has answered from bricks (saved here, because Analytics Engine keeps three months of data).
//
// Nothing here names an app. Every outbound request is made on the server:
// - the status endpoint only through the sdk's public-URL egress guard (https, public addresses only, every redirect
//   re-checked, credentials dropped across origins), with a 5 s timeout and a 64 KB cap, and its body is validated
//   field by field, anything else dropped;
// - Analytics Engine with a token decrypted from the org's vault for this one request.
// The status key is sealed with PX_VAULT_KEY and never leaves this module except as the bearer of that one request.
import { z } from "zod";
import { DEFAULT_STATUS_PATH, EgressForbiddenError, assertPublicUrl, createPublicUrlFetch } from "@tangebricks/sdk";
import type { D1Like, HostResolver, ProjectStatusBody } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { openStatusKey } from "./root-keys.ts";
import { encryptSecretValue } from "./secrets-vault.ts";

/** The traffic windows an overview may ask for. */
const CONNECTED_PROJECT_WINDOWS = { "24h": 1, "7d": 7, "30d": 30 } as const;
export type ConnectedProjectWindow = keyof typeof CONNECTED_PROJECT_WINDOWS;
const DEFAULT_CONNECTED_PROJECT_WINDOW: ConnectedProjectWindow = "7d";

/** An Analytics Engine dataset name. It is interpolated into SQL, so it is checked on create and again before a query. */
const DATASET_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const STATUS_FETCH_TIMEOUT_MS = 5_000;
const STATUS_MAX_BYTES = 64 * 1024;
const STATUS_MAX_REDIRECTS = 3;
const ROUTE_GROUP = /^[a-z][a-z0-9-]{0,63}$/;
const BRICK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** The sdk's rule for a brick version (project-status.ts). */
const SEMVER_LIKE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** A status key as it travels in `Authorization: Bearer <key>`: visible ASCII, no spaces, at most 512 bytes. */
const STATUS_KEY_PATTERN = /^[\x21-\x7E]{1,512}$/;

export function isValidDatasetName(name: unknown): name is string {
  return typeof name === "string" && DATASET_NAME_PATTERN.test(name);
}

export function parseConnectedProjectWindow(raw: string | undefined): ConnectedProjectWindow | null {
  if (raw === undefined || raw === "") return DEFAULT_CONNECTED_PROJECT_WINDOW;
  return Object.hasOwn(CONNECTED_PROJECT_WINDOWS, raw) ? (raw as ConnectedProjectWindow) : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Base URL
// ---------------------------------------------------------------------------------------------------------------------

export type BaseUrlCheck = { ok: true; baseUrl: string } | { ok: false; code: "URL_NOT_HTTPS" | "URL_NOT_PUBLIC" | "INVALID_URL"; message: string };

/**
 * An https URL with a public host and no credentials, query or fragment, normalised to origin + path without a trailing
 * slash. Checked with the sdk's `assertPublicUrl`, which resolves the host and refuses private answers.
 */
export async function checkConnectedProjectBaseUrl(raw: string, resolveHost: HostResolver | null | undefined): Promise<BaseUrlCheck> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, code: "INVALID_URL", message: "baseUrl is not an absolute URL" };
  }
  if (url.protocol !== "https:") return { ok: false, code: "URL_NOT_HTTPS", message: "baseUrl must use https" };
  if (url.search !== "" || url.hash !== "") return { ok: false, code: "INVALID_URL", message: "baseUrl must not carry a query or fragment" };
  try {
    await assertPublicUrl(url, resolveHost === undefined ? undefined : resolveHost);
  } catch (error) {
    if (error instanceof EgressForbiddenError) {
      return { ok: false, code: "URL_NOT_PUBLIC", message: "baseUrl must be a public address (no credentials, private, local or metadata host)" };
    }
    throw error;
  }
  const path = url.pathname.replace(/\/+$/, "");
  return { ok: true, baseUrl: `${url.origin}${path}` };
}

function statusUrlFor(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${DEFAULT_STATUS_PATH}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------------------------------------------------

export interface ConnectedProjectRow {
  id: string;
  org_id: string;
  name: string;
  base_url: string;
  status_key_ciphertext: string;
  status_key_iv: string;
  status_key_hint: string;
  token_ref: string;
  dataset: string;
  created_by: string;
  created_at: string;
}

/** What a route may return: never the key, its ciphertext or the token. */
export interface ConnectedProjectView {
  id: string;
  orgId: string;
  name: string;
  baseUrl: string;
  statusKeyHint: string;
  tokenRef: string;
  dataset: string;
  createdBy: string;
  createdAt: string;
}

export function toConnectedProjectView(row: ConnectedProjectRow): ConnectedProjectView {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    baseUrl: row.base_url,
    statusKeyHint: row.status_key_hint,
    tokenRef: row.token_ref,
    dataset: row.dataset,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/** The last four characters of a long key; a short key shows none, so a hint never gives most of a key away. */
function statusKeyHint(key: string): string {
  return key.length >= 12 ? `••••${key.slice(-4)}` : "••••";
}

export function isValidStatusKey(key: unknown): key is string {
  return typeof key === "string" && STATUS_KEY_PATTERN.test(key);
}

export async function createConnectedProject(
  db: D1Like,
  input: { orgId: string; name: string; baseUrl: string; statusKey: string; tokenRef: string; dataset: string; createdBy: string },
  vaultKey: string | undefined,
): Promise<ConnectedProjectView> {
  const sealed = await encryptSecretValue(input.statusKey, vaultKey);
  const row: ConnectedProjectRow = {
    id: `cpj_${crypto.randomUUID().replace(/-/g, "")}`,
    org_id: input.orgId,
    name: input.name,
    base_url: input.baseUrl,
    status_key_ciphertext: sealed.ciphertextB64,
    status_key_iv: sealed.ivB64,
    status_key_hint: statusKeyHint(input.statusKey),
    token_ref: input.tokenRef,
    dataset: input.dataset,
    created_by: input.createdBy,
    created_at: new Date().toISOString(),
  };
  await db
    .prepare(
      `INSERT INTO connected_projects (id, org_id, name, base_url, status_key_ciphertext, status_key_iv, status_key_hint, token_ref, dataset, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.org_id,
      row.name,
      row.base_url,
      row.status_key_ciphertext,
      row.status_key_iv,
      row.status_key_hint,
      row.token_ref,
      row.dataset,
      row.created_by,
      row.created_at,
    )
    .run();
  return toConnectedProjectView(row);
}

export async function listConnectedProjects(db: D1Like, orgId: string): Promise<ConnectedProjectView[]> {
  const rows = await db.prepare("SELECT * FROM connected_projects WHERE org_id = ? ORDER BY created_at DESC, id").bind(orgId).all<ConnectedProjectRow>();
  return (rows.results ?? []).map(toConnectedProjectView);
}

export async function getConnectedProjectRow(db: D1Like, orgId: string, id: string): Promise<ConnectedProjectRow | null> {
  return (await db.prepare("SELECT * FROM connected_projects WHERE org_id = ? AND id = ? LIMIT 1").bind(orgId, id).first<ConnectedProjectRow>()) ?? null;
}

/** The secrets a connected project's owner may replace in place. Every other field, and its flip dates, stay. */
export interface ConnectedProjectSecretsUpdate {
  statusKey?: string;
  tokenRef?: string;
}

export type UpdateConnectedProjectResult = { ok: true; project: ConnectedProjectView } | { ok: false; reason: "not_found" | "token_not_active" };

/**
 * Story 3.10: replaces the status key (sealed again with the vault key, a new hint) and/or the analytics token reference
 * of one project, in place. The caller validates both first. Only the columns of the fields given are written, so two
 * concurrent rotations (one of the key, one of the token) never undo each other; the answer is the row read back after
 * the write. A token change only lands while that token is still active in the project's org (checked in the same
 * statement), and `connected_project_groups` is never touched, so the saved flip dates survive a rotation.
 */
export async function updateConnectedProject(
  db: D1Like,
  orgId: string,
  id: string,
  update: ConnectedProjectSecretsUpdate,
  vaultKey: string | undefined,
): Promise<UpdateConnectedProjectResult> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (update.statusKey !== undefined) {
    const sealed = await encryptSecretValue(update.statusKey, vaultKey);
    sets.push("status_key_ciphertext = ?", "status_key_iv = ?", "status_key_hint = ?");
    values.push(sealed.ciphertextB64, sealed.ivB64, statusKeyHint(update.statusKey));
  }
  if (update.tokenRef !== undefined) {
    sets.push("token_ref = ?");
    values.push(update.tokenRef);
  }
  if (sets.length > 0) {
    const tokenGuard =
      update.tokenRef !== undefined
        ? " AND EXISTS (SELECT 1 FROM deploy_tokens WHERE token_ref = ? AND org_id = ? AND status = 'active' AND pending_at IS NULL)"
        : "";
    const binds = [...values, orgId, id, ...(update.tokenRef !== undefined ? [update.tokenRef, orgId] : [])];
    const result = await db
      .prepare(`UPDATE connected_projects SET ${sets.join(", ")} WHERE org_id = ? AND id = ?${tokenGuard}`)
      .bind(...binds)
      .run();
    if (Number(result.meta?.changes ?? 0) === 0) {
      // Removed meanwhile, or the token was revoked between the route's check and this write.
      const still = await getConnectedProjectRow(db, orgId, id);
      return { ok: false, reason: still && update.tokenRef !== undefined ? "token_not_active" : "not_found" };
    }
  }
  const row = await getConnectedProjectRow(db, orgId, id);
  return row ? { ok: true, project: toConnectedProjectView(row) } : { ok: false, reason: "not_found" };
}

export async function deleteConnectedProject(db: D1Like, orgId: string, id: string): Promise<boolean> {
  const row = await getConnectedProjectRow(db, orgId, id);
  if (!row) return false;
  await db.batch([
    db.prepare("DELETE FROM connected_project_groups WHERE project_id = ?").bind(id),
    db.prepare("DELETE FROM connected_projects WHERE org_id = ? AND id = ?").bind(orgId, id),
  ]);
  return true;
}

export async function readStatusKey(row: ConnectedProjectRow, env: StudioApiEnv): Promise<string> {
  return openStatusKey(env, row.status_key_ciphertext, row.status_key_iv);
}

// ---------------------------------------------------------------------------------------------------------------------
// Status endpoint
// ---------------------------------------------------------------------------------------------------------------------

const IsoUtcSchema = z
  .string()
  .max(24)
  .regex(ISO_UTC)
  .refine((v) => !Number.isNaN(Date.parse(v)));
const ShadowOkSchema = z.object({
  group: z.string().regex(ROUTE_GROUP),
  exact: z.boolean(),
  compared: z.number().int().nonnegative(),
  differing: z.number().int().nonnegative(),
  checkedAt: IsoUtcSchema,
  exactSince: IsoUtcSchema.optional(),
});
const BrickSchema = z.object({ id: z.string().regex(BRICK_ID), version: z.string().max(64).regex(SEMVER_LIKE) });
const ShadowErrorSchema = z.object({ group: z.string().regex(ROUTE_GROUP), error: z.literal(true) });

/**
 * The sdk's `ProjectStatusBody`, field by field, with the sdk's own rules (semver-like brick versions, ISO-8601 UTC
 * times). Unknown fields are stripped at every level; a brick entry that breaks the rules is dropped, as the sdk does.
 * `satisfies` ties the parsed shape to the sdk type, so a change there fails the build here.
 */
const ProjectStatusBodySchema = z.object({
  version: z.literal(1),
  project: z.string().min(1).max(120).optional(),
  generatedAt: IsoUtcSchema,
  bricks: z
    .array(z.unknown())
    .max(200)
    .transform((list) =>
      list.flatMap((entry) => {
        const brick = BrickSchema.safeParse(entry);
        return brick.success ? [brick.data] : [];
      }),
    ),
  switch: z.object({
    variable: z.string().min(1).max(128),
    groups: z.record(z.string().regex(ROUTE_GROUP), z.enum(["app", "brick", "shadow"])),
  }),
  shadow: z.array(z.union([ShadowOkSchema, ShadowErrorSchema])).max(200),
}) satisfies z.ZodType<ProjectStatusBody, unknown>;
export type ConnectedProjectStatus = z.infer<typeof ProjectStatusBodySchema>;

type StatusErrorCode = "STATUS_UNAVAILABLE" | "STATUS_REFUSED" | "STATUS_INVALID" | "STATUS_TOO_LARGE" | "STATUS_KEY_UNREADABLE";
export type StatusResult = { ok: true; body: ConnectedProjectStatus } | { ok: false; error: StatusErrorCode };

export interface StatusFetchDeps {
  /** How the request leaves Studio. Default: the global fetch. Tests pass a stub. */
  fetch?: (request: Request) => Promise<Response>;
  /** Host resolver for the egress guard. Default: the sdk's DNS-over-HTTPS resolver. Tests inject one to stay offline. */
  resolveHost?: HostResolver | null;
  timeoutMs?: number;
}

async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * GETs `{base}/_tangebricks/status` with the key as bearer, through the egress guard. Every failure is a code, never
 * upstream text: unreachable, a non-200, a timeout (STATUS_UNAVAILABLE), a refused address or redirect (STATUS_REFUSED),
 * a body over 64 KB (STATUS_TOO_LARGE) or one that is not the documented shape (STATUS_INVALID).
 */
export async function fetchProjectStatus(baseUrl: string, statusKey: string, deps: StatusFetchDeps = {}): Promise<StatusResult> {
  const timeoutMs = deps.timeoutMs ?? STATUS_FETCH_TIMEOUT_MS;
  const base = deps.fetch ?? ((request: Request) => fetch(request));
  // Every hop, the first and each redirect, must be https: a downgrade would let anyone on the path answer for the app.
  const httpsOnly = (url: string, init?: RequestInit) => {
    if (new URL(url).protocol !== "https:") throw new EgressForbiddenError("EGRESS_FORBIDDEN", "only https is followed");
    return base(new Request(url, init));
  };
  const guarded = createPublicUrlFetch(httpsOnly, {
    resolveHost: deps.resolveHost,
    timeoutMs,
    maxRedirects: STATUS_MAX_REDIRECTS,
  });
  // The guard's own timeout ends when headers arrive; this one also covers reading the body.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("STATUS_TIMEOUT")), timeoutMs);
  try {
    const response = await guarded(statusUrlFor(baseUrl), {
      method: "GET",
      headers: { authorization: `Bearer ${statusKey}`, accept: "application/json" },
      signal: controller.signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, error: "STATUS_UNAVAILABLE" };
    }
    const text = await readCapped(response, STATUS_MAX_BYTES);
    if (text === null) return { ok: false, error: "STATUS_TOO_LARGE" };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: "STATUS_INVALID" };
    }
    const parsed = ProjectStatusBodySchema.safeParse(json);
    if (!parsed.success) return { ok: false, error: "STATUS_INVALID" };
    return { ok: true, body: parsed.data };
  } catch (error) {
    if (error instanceof EgressForbiddenError && error.code !== "EGRESS_TIMEOUT") return { ok: false, error: "STATUS_REFUSED" };
    return { ok: false, error: "STATUS_UNAVAILABLE" };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Analytics Engine traffic
// ---------------------------------------------------------------------------------------------------------------------

type RouteHandler = "app" | "brick" | "shadow";
const HANDLERS: readonly RouteHandler[] = ["app", "brick", "shadow"];
const STATUS_CLASSES = new Set(["1xx", "2xx", "3xx", "4xx", "5xx", "error"]);
const ERROR_CLASSES = new Set(["5xx", "error"]);

interface HandlerTraffic {
  total: number;
  errors: number;
}
export interface GroupTraffic {
  group: string;
  handlers: Record<RouteHandler, HandlerTraffic>;
}
/** The earliest hour (ISO, UTC) a group answered as brick and as shadow, over Analytics Engine's retention. */
export type FirstSeen = Map<string, Partial<Record<"brick" | "shadow", string>>>;

/** Rows read for the traffic table (group x handler x status class). */
const TRAFFIC_ROW_LIMIT = 200;
/** Rows read, and groups written, for flip dates per overview. */
const FLIP_ROW_LIMIT = 100;
/** Analytics Engine keeps three months of data; flip dates are read over all of it. */
const RETENTION_DAYS = 90;

function checkedDataset(dataset: string): string {
  if (!isValidDatasetName(dataset)) throw new Error("INVALID_DATASET");
  return dataset;
}

/**
 * The traffic statement: requests per group, handler and status class over the viewer's window, weighted by
 * `_sample_interval` (Analytics Engine samples). Throws on a dataset name that does not match the pattern, the second
 * check before anything is interpolated.
 */
export function buildRouteGroupTrafficSql(dataset: string, window: ConnectedProjectWindow): string {
  const days = CONNECTED_PROJECT_WINDOWS[window];
  return (
    `SELECT blob1 AS grp, blob2 AS handler, blob3 AS status, SUM(_sample_interval) AS requests ` +
    `FROM ${checkedDataset(dataset)} WHERE timestamp > NOW() - INTERVAL '${days}' DAY GROUP BY grp, handler, status LIMIT ${TRAFFIC_ROW_LIMIT}`
  );
}

/** The flip-date statement: the first timestamp of each group as brick and as shadow, over the whole retention. */
export function buildFlipDateSql(dataset: string): string {
  return (
    `SELECT blob1 AS grp, blob2 AS handler, MIN(timestamp) AS first_seen FROM ${checkedDataset(dataset)} ` +
    `WHERE timestamp > NOW() - INTERVAL '${RETENTION_DAYS}' DAY AND blob2 IN ('brick', 'shadow') GROUP BY grp, handler LIMIT ${FLIP_ROW_LIMIT}`
  );
}

/** Reads the flip-date rows; rows outside the documented blobs are dropped. */
export function summarizeFlipRows(rows: Record<string, unknown>[]): FirstSeen {
  const firstSeen: FirstSeen = new Map();
  for (const row of rows) {
    const group = row.grp;
    const handler = row.handler;
    if (typeof group !== "string" || !ROUTE_GROUP.test(group)) continue;
    if (handler !== "brick" && handler !== "shadow") continue;
    const hour = floorToHourIso(row.first_seen);
    if (!hour) continue;
    const seen = firstSeen.get(group) ?? {};
    if (!seen[handler] || hour < seen[handler]!) seen[handler] = hour;
    firstSeen.set(group, seen);
  }
  return firstSeen;
}

function toCount(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** An Analytics Engine timestamp ("2026-11-28 09:12:03" or ISO) floored to its hour, as ISO UTC; null if unreadable. */
export function floorToHourIso(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let ms: number;
  if (typeof value === "number") ms = value > 1e12 ? value : value * 1000;
  else {
    const text = value.trim();
    const isoLike = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text) ? `${text.replace(" ", "T")}${/[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? "" : "Z"}` : text;
    ms = Date.parse(isoLike);
  }
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
}

/** Folds the SQL rows into per-group totals and errors. */
export function summarizeTrafficRows(rows: Record<string, unknown>[]): GroupTraffic[] {
  const byGroup = new Map<string, GroupTraffic>();
  for (const row of rows) {
    const group = row.grp;
    const handler = row.handler;
    const status = row.status;
    if (typeof group !== "string" || !ROUTE_GROUP.test(group)) continue;
    if (typeof handler !== "string" || !(HANDLERS as readonly string[]).includes(handler)) continue;
    if (typeof status !== "string" || !STATUS_CLASSES.has(status)) continue;
    const requests = toCount(row.requests);
    if (requests === 0) continue;
    let entry = byGroup.get(group);
    if (!entry) {
      entry = { group, handlers: { app: { total: 0, errors: 0 }, brick: { total: 0, errors: 0 }, shadow: { total: 0, errors: 0 } } };
      byGroup.set(group, entry);
    }
    const h = entry.handlers[handler as RouteHandler];
    h.total += requests;
    if (ERROR_CLASSES.has(status)) h.errors += requests;
  }
  return [...byGroup.values()].sort((a, b) => a.group.localeCompare(b.group));
}

// ---------------------------------------------------------------------------------------------------------------------
// Flip dates and the timeline
// ---------------------------------------------------------------------------------------------------------------------

export type SavedFlipDates = Map<string, Partial<Record<"brick" | "shadow", string>>>;

/**
 * Saves each first-seen hour (at most FLIP_ROW_LIMIT groups per call); a saved date only ever moves earlier. Returns
 * every saved date of the project. Never throws: if the write or the read fails, the overview shows without dates.
 */
export async function recordFlipDates(db: D1Like, projectId: string, firstSeen: FirstSeen | null): Promise<SavedFlipDates> {
  try {
    if (firstSeen) await writeFlipDates(db, projectId, firstSeen);
  } catch {
    // degrade: show what is saved
  }
  try {
    return await readFlipDates(db, projectId);
  } catch {
    return new Map();
  }
}

async function writeFlipDates(db: D1Like, projectId: string, firstSeen: FirstSeen): Promise<void> {
  const statements = [];
  const groups = [...firstSeen].sort(([a], [b]) => a.localeCompare(b)).slice(0, FLIP_ROW_LIMIT);
  for (const [group, seen] of groups) {
    for (const handler of ["brick", "shadow"] as const) {
      const at = seen[handler];
      if (!at) continue;
      statements.push(
        db
          .prepare(
            `INSERT INTO connected_project_groups (project_id, "group", handler, first_seen_at)
             SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM connected_projects WHERE id = ?1)
             ON CONFLICT(project_id, "group", handler) DO UPDATE SET first_seen_at = excluded.first_seen_at
             WHERE excluded.first_seen_at < connected_project_groups.first_seen_at`,
          )
          .bind(projectId, group, handler, at),
      );
    }
  }
  if (statements.length > 0) await db.batch(statements);
}

async function readFlipDates(db: D1Like, projectId: string): Promise<SavedFlipDates> {
  const rows = await db
    .prepare(`SELECT "group" AS grp, handler, first_seen_at FROM connected_project_groups WHERE project_id = ?`)
    .bind(projectId)
    .all<{ grp: string; handler: "brick" | "shadow"; first_seen_at: string }>();
  const saved: SavedFlipDates = new Map();
  for (const row of rows.results ?? []) {
    const entry = saved.get(row.grp) ?? {};
    entry[row.handler] = row.first_seen_at;
    saved.set(row.grp, entry);
  }
  return saved;
}

type TimelineState = RouteHandler | "unknown";
export interface TimelineEntry {
  group: string;
  /** Where the switch stands, from the status endpoint; "unknown" when the status could not be read. */
  state: TimelineState;
  /** For brick: the first hour it answered as brick; for shadow: the first hour as shadow. Null otherwise or unseen. */
  since: string | null;
  shadow?: z.infer<typeof ShadowOkSchema> | z.infer<typeof ShadowErrorSchema>;
}

/** One row per group named by the switch, seen in traffic or saved, sorted by name. */
export function buildTimeline(status: ConnectedProjectStatus | null, traffic: GroupTraffic[] | null, saved: SavedFlipDates): TimelineEntry[] {
  const groups = new Set<string>();
  for (const g of Object.keys(status?.switch.groups ?? {})) groups.add(g);
  for (const g of traffic ?? []) groups.add(g.group);
  for (const g of saved.keys()) groups.add(g);
  return [...groups]
    .sort((a, b) => a.localeCompare(b))
    .map((group) => {
      const state: TimelineState = status ? (status.switch.groups[group] ?? "app") : "unknown";
      const dates = saved.get(group) ?? {};
      const since = state === "brick" ? (dates.brick ?? null) : state === "shadow" ? (dates.shadow ?? null) : null;
      const shadow = status?.shadow.find((s) => s.group === group);
      return { group, state, since, ...(shadow ? { shadow } : {}) };
    });
}
