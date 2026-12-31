import { redirect } from "@tanstack/react-router";
import { z } from "zod";
import type { StudioNavTab, StudioOrg, StudioProjectSummary, StudioSelection } from "./types.ts";

// Story 7.8 (AD-1, AD-2): the URL is the state of navigation. A page, its selected object and how it is viewed live in
// the route (path = where and what is selected, search = how it is viewed). The store mirrors the route: the routes
// write it with `applyRoute`, and the store's navigation actions ask for a new URL through the one bridge below, which
// the router registers. Neither the store nor a component reads or writes `window.location` or `window.history`.

/** A stored log line's levels, the Logs tab's level filter (story 11.8). */
export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Monitor's Logs tab (story 11.8): its filters, every line when "" (`level`, `ws`, `brick`, `workflow`, `run`, `node`,
 * `q`; the environment is the page's `env`). Written only on the Logs tab.
 */
export interface MonitorLogsFilters {
  level: "" | LogLevel;
  workspaceId: string;
  brickId: string;
  workflowId: string;
  runId: string;
  nodeId: string;
  q: string;
}

export const DEFAULT_LOGS_FILTERS: MonitorLogsFilters = { level: "", workspaceId: "", brickId: "", workflowId: "", runId: "", nodeId: "", q: "" };

/** The Data page's tabs for a table: Records, Fields, API (story 10.7). */
export type DataSubTab = "records" | "fields" | "api";
/** The Workflows page's drawer: the runs (story 9.8; the logs drawer moved to Monitor's Logs tab in story 11.8). */
type RunsDrawerTab = "runs";

/** The runs drawer's filters (story 9.8): a run's status, how it started, and how far back. */
export const RUN_STATUS_FILTERS = ["failed", "succeeded", "running", "queued"] as const;
export type RunStatusFilter = (typeof RUN_STATUS_FILTERS)[number];
export const RUN_TRIGGER_FILTERS = ["manual", "webhook", "schedule", "brick-event", "test", "rehearsal"] as const;
export type RunTriggerFilter = (typeof RUN_TRIGGER_FILTERS)[number];
export const RUN_SINCE_FILTERS = ["1h", "24h", "7d", "14d"] as const;
export type RunSinceFilter = (typeof RUN_SINCE_FILTERS)[number];

/** The Bricks page's tabs: In your app, Catalog, Imported APIs (story 10.1). */
export type BricksTab = "app" | "catalog" | "imported";

/** The brick inspector's tabs: Settings, About, Upgrades (stories 10.4, 10.5). */
export type BrickPanel = "settings" | "about" | "upgrades";

/** The Bricks page's category chips: the catalog's brick categories, and Apps for the curated integrations. */
export const BRICK_CATEGORY_IDS = ["identity", "billing", "data", "automation", "communication", "ai", "developer", "governance", "apps"] as const;

/** The environments a page can be viewed in (AD-2: `?env=`, Preview when omitted). */
type StudioEnvironment = "preview" | "production" | "sandbox";

/** Story 11.6: the windows the Monitor page's health cards cover (`window`, the last 24 hours when omitted). */
export const MONITOR_WINDOWS = ["24h", "7d"] as const;
export type MonitorWindow = (typeof MONITOR_WINDOWS)[number];
/** Story 11.6: the Monitor page's tabs (`tab`, Runs when omitted). */
export const MONITOR_TABS = ["runs", "logs", "failing"] as const;
export type MonitorTab = (typeof MONITOR_TABS)[number];

/** Story 11.13: the Agents page's filter (`show`, the active agents when omitted). */
export const AGENTS_SHOWS = ["active", "revoked"] as const;
export type AgentsShow = (typeof AGENTS_SHOWS)[number];

/** Story 11.19: the Connected apps page's traffic windows (`window`, 7 days when omitted). */
export const CONNECTED_WINDOWS = ["24h", "7d", "30d"] as const;
export type ConnectedWindow = (typeof CONNECTED_WINDOWS)[number];
/**
 * Story 11.16: the Settings page's sections (`section`). Members is the default. Story 11.17 builds Project and
 * Retention (the retention form moved from History); story 11.18 builds Danger zone (deleting the project).
 */
export const BUILT_SETTINGS_SECTIONS = ["project", "members", "retention", "danger", "organization"] as const;
type SettingsSection = (typeof BUILT_SETTINGS_SECTIONS)[number];

/** How the current page is viewed: the search params of the routes, mirrored in the store. */
export interface StudioView {
  /**
   * Any project page: the environment it is viewed in (`env`, AD-2; story 7.7). One value: the top bar's environment
   * chip and the data browser's environment toggle both read and write it.
   */
  environment: StudioEnvironment;
  /** Data page (story 10.7): the selected table's tab (`tab=fields|api`, Records when omitted). */
  dataTab: DataSubTab;
  /** Data page, Records: the workspace (`ws`); the table is the path's and the environment is `environment`. */
  browserWorkspace: string;
  /** Workflows page: which drawer tab shows when the run drawer is open (`drawer`). */
  drawerTab: RunsDrawerTab;
  /** Workflows page (story 9.8): the run replayed on the canvas (`run`), or "" for none. */
  replayRun: string;
  /**
   * Workflows page (story 9.8): the runs drawer's filters (`runStatus`, `runTrigger`, `runSince`), all runs when "".
   * Written only while the runs drawer is open.
   */
  runsStatus: "" | RunStatusFilter;
  runsTrigger: "" | RunTriggerFilter;
  runsSince: "" | RunSinceFilter;
  /** Any page: the slug the "+ New Project" button uses (`newProject`). */
  newProject: string;
  /**
   * Inbox page (story 8.1): the selected item (the path's `$itemId`, its raw server id) and whether done items show
   * (`show=done`). Kept here so a navigation the store asks for on the Inbox (the environment chip, say) keeps both.
   */
  inboxItem: string;
  inboxShow: "pending" | "done";
  /** Inbox page (story 8.4): only the items the server marks risky (`filter=risky`, AD-9). */
  inboxFilter: "all" | "risky";
  /** Inbox page (story 8.5): which kind of item shows (`kind=suggestions|approvals`; all when omitted). */
  inboxKind: "all" | "suggestions" | "approvals";
  /**
   * History page (story 8.7): the tab (`tab=audit`; story 11.17 moved Data retention to Settings), the timeline's filters (`author`, `type`, `since`), the
   * revision compared with the selected one (`compare`) and the selected deploy (`deploy`). Kept here so a navigation the
   * store asks for on History (the environment chip, the palette) keeps them.
   */
  historyTab: "timeline" | "audit";
  historyAuthor: string;
  historyType: "" | "changes" | "deploys";
  historySince: "" | "24h" | "7d" | "30d";
  historyCompare: string;
  historyDeploy: string;
  historyApproval: string;
  /**
   * Bricks page (story 10.1): the tab (`tab=catalog|imported`, In your app when omitted), the search (`q`), the category
   * chip (`category`) and whether experimental bricks show (`experimental=1`). Kept here so a navigation the store asks
   * for on Bricks (selecting a card, the environment chip) keeps them.
   */
  bricksTab: BricksTab;
  bricksQuery: string;
  bricksCategory: string;
  bricksExperimental: boolean;
  /** Bricks page (story 10.5): the selected brick's inspector tab (`panel=about|upgrades`, Settings when omitted). */
  brickPanel: BrickPanel;
  /** Monitor page (story 11.6): the health cards' window (`window=7d`, 24 hours when omitted) and the tab (`tab`). */
  monitorWindow: MonitorWindow;
  monitorTab: MonitorTab;
  /** Agents page (story 11.13): which agents show (`show=revoked`, the active ones when omitted). */
  agentsShow: AgentsShow;
  /** Story 11.14: the Connect an agent sheet is open (`connect=1`). Never remembered by the sidebar. */
  agentsConnect: boolean;
  /**
   * Connected apps page (story 11.19): the selected app (`app`, none when "") and its traffic window (`window=24h|30d`,
   * 7 days when omitted).
   */
  connectedApp: string;
  connectedWindow: ConnectedWindow;
  /**
   * Monitor's Runs tab (story 11.7): its filters (`status`, `workflow`, `trigger`, `since`; all runs when ""). Written
   * only on the Runs tab. Kept apart from the Workflows drawer's `runs*` filters, which filter one workflow's runs.
   */
  monitorRunsStatus: "" | RunStatusFilter;
  monitorRunsWorkflow: string;
  monitorRunsTrigger: "" | RunTriggerFilter;
  monitorRunsSince: "" | RunSinceFilter;
  /** Monitor's Logs tab (story 11.8): its filters. */
  monitorLogs: MonitorLogsFilters;
  /** Settings page (story 11.16): the section shown (`section`, Members when omitted). */
  settingsSection: SettingsSection;
  /** Deploys page (story 11.23): the section it opens at (`section=upgrades`), "" for the top. */
  deploysSection: "" | "upgrades";
}

export const DEFAULT_VIEW: StudioView = {
  environment: "preview",
  dataTab: "records",
  browserWorkspace: "",
  drawerTab: "runs",
  replayRun: "",
  runsStatus: "",
  runsTrigger: "",
  runsSince: "",
  newProject: "",
  inboxItem: "",
  inboxShow: "pending",
  inboxFilter: "all",
  inboxKind: "all",
  historyTab: "timeline",
  historyAuthor: "",
  historyType: "",
  historySince: "",
  historyCompare: "",
  historyDeploy: "",
  historyApproval: "",
  bricksTab: "app",
  bricksQuery: "",
  bricksCategory: "",
  bricksExperimental: false,
  brickPanel: "settings",
  monitorWindow: "24h",
  monitorTab: "runs",
  agentsShow: "active",
  agentsConnect: false,
  connectedApp: "",
  connectedWindow: "7d",
  monitorRunsStatus: "",
  monitorRunsWorkflow: "",
  monitorRunsTrigger: "",
  monitorRunsSince: "",
  monitorLogs: DEFAULT_LOGS_FILTERS,
  settingsSection: "members",
  deploysSection: "",
};

// ---------------------------------------------------------------------------------------------------------------------
// Search schemas (zod `validateSearch`). An invalid value falls back to the default, a default is omitted, and an
// unknown param is dropped; the route's `beforeLoad` (correctSearch) then corrects the URL with a replace.

/** A value from a fixed set; anything else (or the default) is omitted. */
function choice<const T extends string>(values: readonly T[], fallback?: T) {
  return z
    .unknown()
    .optional()
    .transform((v): T | undefined => (typeof v === "string" && (values as readonly string[]).includes(v) && v !== fallback ? (v as T) : undefined));
}

/** Free text; an empty or non-string value is omitted. */
const text = z
  .unknown()
  .optional()
  .transform((v): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined));

const commonSearch = {
  proposal: text,
  newProject: text,
  // AD-2: the environment a page is viewed in; Preview is the default and is omitted. The data page's browser reads it
  // too (it has Preview and Production data only).
  env: choice(["preview", "production", "sandbox"], "preview"),
};

export const pageSearchSchema = z.object(commonSearch);

/**
 * Story 11.1 (AD-2): the Deploys page's view is the environment it shows (the common `env`: Preview when omitted). Story
 * 11.23: and the section it opens at (`section=upgrades`; the top when omitted).
 */
export const deploysSearchSchema = z.object({ ...commonSearch, section: choice(["upgrades"]) });

/**
 * Story 11.6 (AD-2): the Monitor page's view: the environment (the common `env`), the health cards' window (`window`,
 * 24 hours when omitted) and the tab (`tab`, Runs when omitted).
 */
export const monitorSearchSchema = z.object({
  ...commonSearch,
  window: choice(MONITOR_WINDOWS, "24h"),
  tab: choice(MONITOR_TABS, "runs"),
  // Story 11.7: the Runs tab's filters (only with the Runs tab: correctMonitorSearch).
  status: choice(RUN_STATUS_FILTERS),
  workflow: text,
  trigger: choice(RUN_TRIGGER_FILTERS),
  since: choice(RUN_SINCE_FILTERS),
  // Story 11.8: the Logs tab's filters (only with the Logs tab; `workflow` is the Runs tab's too).
  level: choice(LOG_LEVELS),
  ws: text,
  brick: text,
  run: text,
  node: text,
  q: text,
});

/** Story 11.13 (AD-2): the Agents page's view: the environment (the common `env`) and the filter (`show`, active when omitted). */
export const agentsSearchSchema = z.object({
  ...commonSearch,
  show: choice(AGENTS_SHOWS, "active"),
  // Story 11.14: the Connect an agent sheet (Overview's and the empty Inbox's connect actions open it).
  connect: choice(["1"]),
});

/**
 * Story 11.19 (AD-2): the Connected apps page's view: the selected app (`app`) and its traffic window (`window`, 7 days
 * when omitted). An org page, so there is no environment.
 */
export const connectedSearchSchema = z.object({
  ...commonSearch,
  app: text,
  window: choice(CONNECTED_WINDOWS, "7d"),
});

/** Story 11.18 (AD-2): the org's project list has no view of its own: only the common params. */
/** Story 16.8: the account and organization pages: which part to open on, after signing in again. */
export const ownSearchSchema = z.object({ go: z.enum(["download", "delete"]).optional().catch(undefined) });
export const projectsSearchSchema = z.object({ ...commonSearch });

/** Story 11.16 (AD-2): the Settings page's view: the environment (the common `env`) and the section (`section`). */
export const settingsSearchSchema = z.object({
  ...commonSearch,
  section: choice(BUILT_SETTINGS_SECTIONS, "members"),
});

/** Story 8.8: the Overview has no view of its own to keep (the backend health panel left it for Monitor). */
export const overviewSearchSchema = z.object(commonSearch);

/**
 * Story 10.7 (AD-2): the Data page's view. The selected table is the path (`/data/$table`); its tab (Records by
 * default) and the Records workspace are the search.
 */
const dataViewSchema = z.object({
  ...commonSearch,
  tab: choice(["records", "fields", "api"], "records"),
  ws: text,
});

/**
 * The Data route's search: the view, plus an old link's sub-tab (`schema`, `browser`, `ledger`) and `browse`, kept only
 * so the route's `beforeLoad` (correctDataSearch) can send the link to the new page's place. The router validates the
 * search before `beforeLoad` runs on a first load, so a value dropped here would be lost before it could be corrected.
 */
export const dataSearchSchema = z.object({
  ...commonSearch,
  tab: choice(["records", "fields", "api", "schema", "browser", "ledger"], "records"),
  ws: text,
  browse: text,
});

export const workflowsSearchSchema = z.object({
  ...commonSearch,
  step: text,
  // "logs" only so an old logs drawer link reaches correctWorkflowsSearch, which sends it to Monitor's Logs tab (story
  // 11.8): the router validates the search before `beforeLoad` runs, and would drop it first. The view never reads it.
  drawer: choice(["runs", "logs"]),
  // Story 9.8: the replayed run, and the runs drawer's filters (only with `drawer=runs`).
  run: text,
  runStatus: choice(RUN_STATUS_FILTERS),
  runTrigger: choice(RUN_TRIGGER_FILTERS),
  runSince: choice(RUN_SINCE_FILTERS),
});

/**
 * Story 8.1 (AD-2): the Inbox's filters. Pending items show by default; `show=done` lists accepted and rejected ones.
 * Story 8.4: `filter=risky` keeps only the items the server marks risky (AD-9). Story 8.5: `kind=suggestions` or
 * `kind=approvals` keeps one kind of item; `all` is the default and is omitted. An unknown value is dropped.
 */
export const inboxSearchSchema = z.object({
  ...commonSearch,
  show: choice(["done"]),
  filter: choice(["risky"]),
  kind: choice(["all", "suggestions", "approvals"], "all"),
});

/** A revision number (digits only); anything else is omitted. */
const revisionNumber = z
  .unknown()
  .optional()
  .transform((v): string | undefined => (typeof v === "string" && /^\d{1,9}$/.test(v) ? String(Number(v)) : undefined));

/**
 * Story 8.7 (AD-2): History. The selected revision is the path (`/history/$revision`); a selected deploy is `deploy`
 * (its deploy id), because a deploy is not a revision of its own. The tab (the timeline by default), the timeline's
 * filters and the revision compared with the selected one are the search.
 */
export const historySearchSchema = z.object({
  ...commonSearch,
  // Story 11.17: "retention" is only an old link's value; the route sends it to Settings (correctHistorySearch), which
  // needs it kept here because a route's beforeLoad sees the validated search.
  tab: choice(["timeline", "audit", "retention"], "timeline"),
  author: text,
  type: choice(["changes", "deploys"]),
  since: choice(["24h", "7d", "30d"]),
  compare: revisionNumber,
  deploy: text,
  /** Story 12.15: a selected approval decision (its approval id). */
  approval: text,
});

/**
 * Story 10.1 (AD-2): the Bricks page's view. The tab (In your app by default), the search, the category chip and
 * "Include experimental" (off by default). The selected brick is the path (`/bricks/$brickId`).
 */
export const bricksSearchSchema = z.object({
  ...commonSearch,
  tab: choice(["app", "catalog", "imported"], "app"),
  q: text,
  category: choice(BRICK_CATEGORY_IDS),
  experimental: choice(["1"]),
  // Story 10.5: the selected brick's inspector tab; only with a brick in the path (correctBricksSearch).
  panel: choice(["settings", "about", "upgrades"], "settings"),
});

type OverviewSearch = z.output<typeof overviewSearchSchema>;
type DataSearch = z.output<typeof dataSearchSchema>;
type WorkflowsSearch = z.output<typeof workflowsSearchSchema>;
type InboxSearch = z.output<typeof inboxSearchSchema>;
export type HistorySearch = z.output<typeof historySearchSchema>;
type BricksSearch = z.output<typeof bricksSearchSchema>;
type MonitorSearch = z.output<typeof monitorSearchSchema>;
type AgentsSearch = z.output<typeof agentsSearchSchema>;
type ConnectedSearch = z.output<typeof connectedSearchSchema>;
type SettingsSearch = z.output<typeof settingsSearchSchema>;
/** Every page's search, as one bag of optional strings. */
export type StudioSearch = Partial<
  Record<
    | keyof OverviewSearch
    | keyof DataSearch
    | keyof WorkflowsSearch
    | keyof InboxSearch
    | keyof HistorySearch
    | keyof BricksSearch
    | keyof MonitorSearch
    | keyof AgentsSearch
    | keyof ConnectedSearch
    | keyof SettingsSearch,
    string
  >
>;

const SIGN_IN_PATH = "/sign-in";

export const signInSearchSchema = z.object({
  redirect: z
    .unknown()
    .optional()
    .transform((v): string | undefined => (typeof v === "string" && isSafeRedirect(v) ? v : undefined)),
  /** Story 16.8: what the person signs in again for; the page says it above the form. */
  why: z.enum(["download", "delete"]).optional().catch(undefined),
  /** Why a sign-in with GitHub came back without a session: a code from the server. */
  error: z
    .unknown()
    .optional()
    .transform((v): string | undefined => (typeof v === "string" && v !== "" ? v : undefined)),
});

/**
 * A path inside Studio to return to after sign-in: same origin only, and never the sign-in page itself. A backslash
 * anywhere, or any control character (a tab, CR or LF, which browsers strip from URLs, so `/<tab>/evil.example` would
 * become `//evil.example`), is refused (story 7.14 review).
 */
export function isSafeRedirect(path: string): boolean {
  // Any code point below 0x20, DEL, or a backslash.
  for (const ch of path) if (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f || ch === "\\") return false;
  return path.startsWith("/") && !path.startsWith("//") && !path.startsWith(SIGN_IN_PATH);
}

/**
 * The search params of the paths that only redirect (`/` and every legacy `/?nav=...` link). Every param passes through:
 * the redirect keeps the ones the target page knows and the target page drops the rest.
 */
export const legacySearchSchema = z.looseObject({
  nav: z.string().optional(),
  project: z.string().optional(),
  drawer: z.string().optional(),
  newProject: z.string().optional(),
  benchmark: z.string().optional(),
});

/**
 * One encoding for a path, whichever form it came in: the browser's (every reserved or non-ASCII character
 * percent-encoded) or the router's parsed one (spaces and non-ASCII decoded, `%2F`, `%3F`, `%23`, `%25` kept). Each
 * segment is decoded and encoded again with encodeURIComponent, so an id holding `/ ? # %` stays one segment.
 */
export function canonicalPath(path: string): string {
  return path
    .split("/")
    .map((segment) => {
      try {
        return encodeURIComponent(decodeURIComponent(segment));
      } catch {
        return segment;
      }
    })
    .join("/");
}

/** Same params and values, in any order. Used to tell a URL that needs correcting from one that is already canonical. */
export function sameSearch(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const defined = (o: Record<string, unknown>) =>
    Object.entries(o)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}=${String(v)}`)
      .sort()
      .join("&");
  return defined(a) === defined(b);
}

/**
 * A route's `beforeLoad`: when the URL's search is not what `schema` makes of it (an invalid value, a default written
 * out, an unknown param), redirect to the corrected URL with a replace before anything renders. The router does it, so
 * no effect races a later navigation (story 7.7's fix of 7.8's page-level correction).
 */
export function correctSearch(schema: z.ZodType<Record<string, unknown>>) {
  return ({ location }: { location: { pathname: string; search: unknown } }): void => {
    const raw = (location.search ?? {}) as Record<string, unknown>;
    const validated = schema.parse(raw);
    if (sameSearch(raw, validated)) return;
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(validated)) if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    const text = query.toString();
    // The path in one encoding (the router's parsed pathname has spaces and non-ASCII decoded), so ids holding
    // `/ ? # %` survive the correction.
    const pathname = canonicalPath(location.pathname);
    throw redirect({ href: text ? `${pathname}?${text}` : pathname, replace: true });
  };
}

/**
 * The History route's `beforeLoad` (story 11.17): Data retention moved to Settings, so an old `?tab=retention` link
 * (on History or on a revision of it) opens Settings' Retention section, keeping the environment; then the search is
 * corrected as every route's is, with a replace.
 */
export function correctHistorySearch({ location }: { location: { pathname: string; search: unknown } }): void {
  const raw = (location.search ?? {}) as Record<string, unknown>;
  if (raw.tab === "retention") {
    const pathname = canonicalPath(location.pathname);
    const base = pathname.replace(/\/history(?:\/.*)?$/, "");
    const query = new URLSearchParams({ section: "retention" });
    if (raw.env === "production" || raw.env === "sandbox") query.set("env", raw.env);
    throw redirect({ href: `${base}/settings?${query.toString()}`, replace: true });
  }
  correctSearch(historySearchSchema)({ location });
}

/** Story 10.7: the Data page's wallet ledger, under "System ledgers". A hyphen, so it is never a table's name. */
export const WALLET_LEDGER_ID = "wallet-ledger";

/**
 * The Data route's `beforeLoad` (story 10.7): an old link's sub-tab becomes the new page's place (`tab=schema` is
 * Fields, `tab=browser` is Records on its `browse` table, which wins over the path's, `tab=ledger` is the wallet
 * ledger), and no dead param survives (a tab only on a table, a workspace only on its Records tab or on the wallet
 * ledger, story 10.11), then the search is corrected as every route's is, with a replace.
 */
export function correctDataSearch({ location }: { location: { pathname: string; search: unknown } }): void {
  const raw = (location.search ?? {}) as Record<string, unknown>;
  let pathname = canonicalPath(location.pathname);
  const match = /^(\/p\/[^/]+\/data)(?:\/([^/]+))?\/?$/.exec(pathname);
  if (!match) {
    correctSearch(dataViewSchema)({ location });
    return;
  }
  const base = match[1]!;
  let table = match[2];
  const next: Record<string, unknown> = { ...raw };
  delete next.browse;
  if (raw.tab === "schema") next.tab = "fields";
  if (raw.tab === "browser") {
    delete next.tab;
    if (typeof raw.browse === "string" && raw.browse !== "") {
      table = encodeURIComponent(raw.browse);
      pathname = `${base}/${table}`;
    }
  }
  if (raw.tab === "ledger") {
    table = WALLET_LEDGER_ID;
    pathname = `${base}/${WALLET_LEDGER_ID}`;
  }
  const view = dataViewSchema.parse(next);
  const tabbed = table !== undefined && table !== WALLET_LEDGER_ID;
  if (!tabbed) delete view.tab;
  // The wallet ledger reads its workspace from `ws` (story 10.11), as Records does.
  const walletLedger = table === WALLET_LEDGER_ID && raw.tab !== "ledger";
  if (!walletLedger && (!tabbed || view.tab !== undefined)) delete view.ws;
  if (pathname === canonicalPath(location.pathname) && sameSearch(raw, view)) return;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(view)) if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
  const text = query.toString();
  throw redirect({ href: text ? `${pathname}?${text}` : pathname, replace: true });
}

/**
 * The Bricks route's `beforeLoad` (story 10.5): the inspector's tab (`panel`) only with a brick in the path (no dead
 * param), then the search is corrected as every route's is, with a replace.
 */
export function correctBricksSearch({ location }: { location: { pathname: string; search: unknown } }): void {
  const raw = (location.search ?? {}) as Record<string, unknown>;
  const pathname = canonicalPath(location.pathname);
  if (raw.panel !== undefined && /^\/p\/[^/]+\/bricks\/?$/.test(pathname)) {
    const rest: Record<string, unknown> = { ...raw };
    delete rest.panel;
    const view = bricksSearchSchema.parse(rest);
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(view)) if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    const text = query.toString();
    throw redirect({ href: text ? `${pathname}?${text}` : pathname, replace: true });
  }
  correctSearch(bricksSearchSchema)({ location });
}

/**
 * The Monitor route's `beforeLoad` (story 11.7): the Runs tab's filters only on the Runs tab (no dead params), then the
 * search is corrected as every route's is, with a replace.
 */
export function correctMonitorSearch({ location }: { location: { pathname: string; search: unknown } }): void {
  const raw = (location.search ?? {}) as Record<string, unknown>;
  const tab = raw.tab === "logs" || raw.tab === "failing" ? raw.tab : "runs";
  // Story 11.8: each tab's filters only on that tab; `workflow` is both the Runs and the Logs tab's.
  const dead = [
    ...(tab !== "runs" ? ["status", "trigger", "since"] : []),
    ...(tab !== "logs" ? ["level", "ws", "brick", "run", "node", "q"] : []),
    ...(tab === "failing" ? ["workflow"] : []),
  ];
  if (dead.some((key) => raw[key] !== undefined)) {
    const rest: Record<string, unknown> = { ...raw };
    for (const key of dead) delete rest[key];
    const view = monitorSearchSchema.parse(rest);
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(view)) if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    const text = query.toString();
    const pathname = canonicalPath(location.pathname);
    throw redirect({ href: text ? `${pathname}?${text}` : pathname, replace: true });
  }
  correctSearch(monitorSearchSchema)({ location });
}

/**
 * Story 11.8: where an old logs drawer link (`/p/<project>/workflows[/<id>]?drawer=logs&logLevel=...`) opens: Monitor's
 * Logs tab with the same filters (`logEnv` the environment, `logLevel` the level unless all, `logWs`, `logBrick`,
 * `logWf`, `logRunId`, `logNodeId`, `logQ`), and the suggested change under review. `liveTail` and the canvas's own
 * params (`step`, `run`) have no place there.
 */
function monitorLogsHrefFromLegacy(pathname: string, raw: Record<string, unknown>): string {
  const str = (key: string) => (typeof raw[key] === "string" && raw[key] !== "" ? (raw[key] as string) : null);
  const project = canonicalPath(pathname).split("/")[2] ?? "";
  const query = new URLSearchParams({ tab: "logs" });
  const put = (key: string, value: string | null) => {
    if (value) query.set(key, value);
  };
  const level = str("logLevel");
  put("level", level && (LOG_LEVELS as readonly string[]).includes(level) ? level : null);
  put("ws", str("logWs"));
  put("brick", str("logBrick"));
  put("workflow", str("logWf"));
  put("run", str("logRunId"));
  put("node", str("logNodeId"));
  put("q", str("logQ"));
  const env = str("logEnv") ?? str("env");
  put("env", env === "production" || env === "sandbox" ? env : null);
  put("proposal", str("proposal"));
  return `/p/${project}/monitor?${query.toString()}`;
}

/**
 * The Workflows route's `beforeLoad` (story 9.8): the runs drawer's filters only while the runs drawer is open (no dead
 * params), then the search is corrected as every route's is, with a replace.
 */
export function correctWorkflowsSearch({ location }: { location: { pathname: string; search: unknown } }): void {
  const raw = (location.search ?? {}) as Record<string, unknown>;
  // Story 11.8: the logs drawer moved to Monitor's Logs tab; an old link opens it there, with its filters.
  if (raw.drawer === "logs") throw redirect({ href: monitorLogsHrefFromLegacy(location.pathname, raw), replace: true });
  if (raw.drawer !== "runs" && (raw.runStatus !== undefined || raw.runTrigger !== undefined || raw.runSince !== undefined)) {
    const rest: Record<string, unknown> = { ...raw };
    delete rest.runStatus;
    delete rest.runTrigger;
    delete rest.runSince;
    const view = workflowsSearchSchema.parse(rest);
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(view)) if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    const text = query.toString();
    const pathname = canonicalPath(location.pathname);
    throw redirect({ href: text ? `${pathname}?${text}` : pathname, replace: true });
  }
  correctSearch(workflowsSearchSchema)({ location });
}

// ---------------------------------------------------------------------------------------------------------------------
// Route -> store.

/**
 * What a route says: the page, the project or org it is under, the selected object and the page's search. A layout
 * route says only the project (`null`: none) or org, and leaves the page to its child.
 */
export type StudioRoute =
  | {
      nav: StudioNavTab;
      project?: string;
      org?: string;
      selection: StudioSelection | null;
      search: StudioSearch;
      /** The Inbox's selected item (`/p/$project/inbox/$itemId`); not a store selection, so the inspector stays as it is. */
      item?: string;
    }
  | { nav?: undefined; project?: string | null; org?: string };

/** The selection kinds a page shows in its path; a selection of another kind is not the page's and stays as it is. */
const PAGE_SELECTION_KINDS: Partial<Record<StudioNavTab, ReadonlyArray<StudioSelection["kind"]>>> = {
  bricks: ["brick"],
  data: ["entity"],
  workflows: ["workflow", "node"],
  history: ["revision"],
};

export function isPageSelection(nav: StudioNavTab, selection: StudioSelection | null): boolean {
  return Boolean(selection && PAGE_SELECTION_KINDS[nav]?.includes(selection.kind));
}

export function sameSelection(a: StudioSelection | null, b: StudioSelection | null): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && a.id === b.id && (a.kind !== "node" || a.workflowId === b.workflowId);
}

/**
 * The view fields a page's search decides (and, for the Inbox, its selected item). A page decides only its own; the
 * others keep their value.
 */
export function viewFromSearch(nav: StudioNavTab, search: StudioSearch, current: StudioView, item?: string): StudioView {
  const env = search.env;
  const view: StudioView = {
    ...current,
    environment: env === "production" || env === "sandbox" ? env : "preview",
    newProject: search.newProject ?? "",
  };
  if (nav === "data") {
    view.dataTab = search.tab === "fields" || search.tab === "api" ? search.tab : "records";
    view.browserWorkspace = search.ws ?? "";
  } else if (nav === "workflows") {
    if (search.drawer === "runs") view.drawerTab = search.drawer;
    view.replayRun = search.run ?? "";
    // Story 9.8: the drawer's filters belong to the open runs drawer; with it closed they are not part of the view.
    const runsOpen = search.drawer === "runs";
    const pick = <T extends string>(values: readonly T[], value: string | undefined): "" | T =>
      runsOpen && value !== undefined && (values as readonly string[]).includes(value) ? (value as T) : "";
    view.runsStatus = pick(RUN_STATUS_FILTERS, search.runStatus);
    view.runsTrigger = pick(RUN_TRIGGER_FILTERS, search.runTrigger);
    view.runsSince = pick(RUN_SINCE_FILTERS, search.runSince);
  } else if (nav === "bricks") {
    view.bricksTab = search.tab === "catalog" || search.tab === "imported" ? search.tab : "app";
    view.bricksQuery = search.q ?? "";
    view.bricksCategory =
      view.bricksTab !== "imported" && search.category && (BRICK_CATEGORY_IDS as readonly string[]).includes(search.category) ? search.category : "";
    view.bricksExperimental = view.bricksTab === "catalog" && search.experimental === "1";
    view.brickPanel = search.panel === "about" || search.panel === "upgrades" ? search.panel : "settings";
  } else if (nav === "agents") {
    view.agentsShow = search.show === "revoked" ? "revoked" : "active";
    view.agentsConnect = search.connect === "1";
  } else if (nav === "connected") {
    view.connectedApp = search.app ?? "";
    view.connectedWindow = search.window === "24h" || search.window === "30d" ? search.window : "7d";
  } else if (nav === "settings") {
    view.settingsSection = BUILT_SETTINGS_SECTIONS.find((s) => s === search.section) ?? "members";
  } else if (nav === "deploys") {
    view.deploysSection = search.section === "upgrades" ? "upgrades" : "";
  } else if (nav === "monitor") {
    view.monitorWindow = search.window === "7d" ? "7d" : "24h";
    view.monitorTab = search.tab === "logs" || search.tab === "failing" ? search.tab : "runs";
    // Story 11.7: the Runs tab's filters belong to the Runs tab; on another tab they are not part of the view.
    const onRuns = view.monitorTab === "runs";
    const pick = <T extends string>(values: readonly T[], value: string | undefined): "" | T =>
      onRuns && value !== undefined && (values as readonly string[]).includes(value) ? (value as T) : "";
    view.monitorRunsStatus = pick(RUN_STATUS_FILTERS, search.status);
    view.monitorRunsTrigger = pick(RUN_TRIGGER_FILTERS, search.trigger);
    view.monitorRunsSince = pick(RUN_SINCE_FILTERS, search.since);
    view.monitorRunsWorkflow = onRuns ? (search.workflow ?? "") : "";
    // Story 11.8: the Logs tab's filters belong to the Logs tab.
    const onLogs = view.monitorTab === "logs";
    const level = search.level;
    view.monitorLogs = onLogs
      ? {
          level: level !== undefined && (LOG_LEVELS as readonly string[]).includes(level) ? (level as LogLevel) : "",
          workspaceId: search.ws ?? "",
          brickId: search.brick ?? "",
          workflowId: search.workflow ?? "",
          runId: search.run ?? "",
          nodeId: search.node ?? "",
          q: search.q ?? "",
        }
      : DEFAULT_LOGS_FILTERS;
  } else if (nav === "inbox") {
    view.inboxItem = item ?? "";
    view.inboxShow = search.show === "done" ? "done" : "pending";
    view.inboxFilter = search.filter === "risky" ? "risky" : "all";
    view.inboxKind = search.kind === "suggestions" || search.kind === "approvals" ? search.kind : "all";
  } else if (nav === "history") {
    view.historyTab = search.tab === "audit" ? "audit" : "timeline";
    view.historyAuthor = search.author ?? "";
    view.historyType = search.type === "changes" || search.type === "deploys" ? search.type : "";
    view.historySince = search.since === "24h" || search.since === "7d" || search.since === "30d" ? search.since : "";
    view.historyCompare = search.compare ?? "";
    view.historyDeploy = search.deploy ?? "";
    view.historyApproval = search.approval ?? "";
  }
  return view;
}

export function sameView(a: StudioView, b: StudioView): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---------------------------------------------------------------------------------------------------------------------
// Store -> URL.

/** The store fields the URL is built from. */
export interface StudioNavigationState {
  activeOrgId: string | null;
  orgs: StudioOrg[];
  activeProjectId: string | null;
  activeNav: StudioNavTab;
  selection: StudioSelection | null;
  activeWorkflowId: string | null;
  runHistoryDrawerOpen: boolean;
  activeProposalId: string | null;
  requestedProposalId: string | null;
  view: StudioView;
}

const enc = encodeURIComponent;

/**
 * The URL (path and search) of what the store shows, or null when it names no project (and, for an org page, no org).
 * Search params are written in a fixed order and only when they differ from their default.
 */
export function hrefForState(state: StudioNavigationState): string | null {
  const search = new URLSearchParams();
  const put = (key: string, value: string | undefined | null) => {
    if (value) search.set(key, value);
  };
  let path: string;
  const nav = state.activeNav;
  if (nav === "projects") {
    // Story 11.18: the org's project list (where Studio goes after a project is deleted). No search of its own.
    const org = state.activeOrgId ?? state.orgs[0]?.id;
    if (!org) return null;
    path = `/o/${enc(org)}/projects`;
  } else if (nav === "connected") {
    const org = state.activeOrgId ?? state.orgs[0]?.id;
    if (!org) return null;
    path = `/o/${enc(org)}/connected`;
    // Story 11.19: the selected app, and its window only while one is selected (no dead params).
    put("app", state.view.connectedApp);
    put("window", state.view.connectedApp && state.view.connectedWindow !== "7d" ? state.view.connectedWindow : null);
  } else {
    if (!state.activeProjectId) return null;
    const base = `/p/${enc(state.activeProjectId)}`;
    const selection = state.selection;
    path = `${base}/${nav}`;
    if (nav === "bricks") {
      if (selection?.kind === "brick") path = `${base}/bricks/${enc(selection.id)}`;
      put("tab", state.view.bricksTab !== "app" ? state.view.bricksTab : null);
      put("q", state.view.bricksQuery);
      // No dead params in a shared link: Imported APIs has no categories, and only Catalog has "Include experimental".
      put("category", state.view.bricksTab !== "imported" ? state.view.bricksCategory : null);
      put("experimental", state.view.bricksTab === "catalog" && state.view.bricksExperimental ? "1" : null);
      // Story 10.5: the inspector's tab, only while a brick is open.
      put("panel", selection?.kind === "brick" && state.view.brickPanel !== "settings" ? state.view.brickPanel : null);
    } else if (nav === "data") {
      if (selection?.kind === "entity") path = `${base}/data/${enc(selection.id)}`;
      // No dead params in a shared link: only a table has tabs (not the wallet ledger, not an empty selection), and only
      // Records and the wallet ledger (story 10.11) have a workspace.
      const tabbed = selection?.kind === "entity" && selection.id !== WALLET_LEDGER_ID;
      const walletLedger = selection?.kind === "entity" && selection.id === WALLET_LEDGER_ID;
      put("tab", tabbed && state.view.dataTab !== "records" ? state.view.dataTab : null);
      put("env", state.view.environment !== "preview" ? state.view.environment : null);
      put("ws", (tabbed && state.view.dataTab === "records") || walletLedger ? state.view.browserWorkspace : null);
    } else if (nav === "workflows") {
      if (selection?.kind === "workflow") path = `${base}/workflows/${enc(selection.id)}`;
      if (selection?.kind === "node") {
        const workflowId = selection.workflowId ?? state.activeWorkflowId;
        if (workflowId) {
          path = `${base}/workflows/${enc(workflowId)}`;
          put("step", selection.id);
        }
      }
      put("drawer", state.runHistoryDrawerOpen ? state.view.drawerTab : null);
      // Story 9.8: the replayed run, and the runs drawer's filters only while it is open (no dead params).
      put("run", state.view.replayRun);
      const runsOpen = state.runHistoryDrawerOpen && state.view.drawerTab === "runs";
      put("runStatus", runsOpen ? state.view.runsStatus : null);
      put("runTrigger", runsOpen ? state.view.runsTrigger : null);
      put("runSince", runsOpen ? state.view.runsSince : null);
    } else if (nav === "history") {
      if (selection?.kind === "revision") path = `${base}/history/${enc(selection.id)}`;
      put("tab", state.view.historyTab !== "timeline" ? state.view.historyTab : null);
      put("author", state.view.historyAuthor);
      put("type", state.view.historyType);
      put("since", state.view.historySince);
      put("compare", selection?.kind === "revision" ? state.view.historyCompare : null);
      put("deploy", selection?.kind === "revision" ? null : state.view.historyDeploy);
      put("approval", selection?.kind === "revision" ? null : state.view.historyApproval);
    } else if (nav === "deploys") {
      put("section", state.view.deploysSection);
    } else if (nav === "agents") {
      put("show", state.view.agentsShow === "revoked" ? "revoked" : null);
      put("connect", state.view.agentsConnect ? "1" : null);
    } else if (nav === "settings") {
      put("section", state.view.settingsSection !== "members" ? state.view.settingsSection : null);
    } else if (nav === "monitor") {
      put("window", state.view.monitorWindow !== "24h" ? state.view.monitorWindow : null);
      put("tab", state.view.monitorTab !== "runs" ? state.view.monitorTab : null);
      // Story 11.7: the Runs tab's filters, only on the Runs tab (no dead params).
      const onRuns = state.view.monitorTab === "runs";
      put("status", onRuns ? state.view.monitorRunsStatus : null);
      put("workflow", onRuns ? state.view.monitorRunsWorkflow : null);
      put("trigger", onRuns ? state.view.monitorRunsTrigger : null);
      put("since", onRuns ? state.view.monitorRunsSince : null);
      // Story 11.8: the Logs tab's filters, only on the Logs tab.
      const logs = state.view.monitorTab === "logs" ? state.view.monitorLogs : null;
      put("level", logs?.level ?? null);
      put("ws", logs?.workspaceId ?? null);
      put("brick", logs?.brickId ?? null);
      if (logs) put("workflow", logs.workflowId);
      put("run", logs?.runId ?? null);
      put("node", logs?.nodeId ?? null);
      put("q", logs?.q ?? null);
    } else if (nav === "inbox") {
      if (state.view.inboxItem) path = `${base}/inbox/${enc(state.view.inboxItem)}`;
      put("show", state.view.inboxShow === "done" ? "done" : null);
      put("filter", state.view.inboxFilter === "risky" ? "risky" : null);
      put("kind", state.view.inboxKind !== "all" ? state.view.inboxKind : null);
    }
    // AD-2: the environment the page is viewed in, on every project page (the data page puts it after its tab).
    put("env", state.view.environment !== "preview" ? state.view.environment : null);
  }
  put("proposal", state.activeProposalId ?? state.requestedProposalId);
  put("newProject", state.view.newProject);
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

// ---------------------------------------------------------------------------------------------------------------------
// Old links (`/?nav=...&project=...`, `/?drawer=logs`): where they redirect to.

const LEGACY_NAVS: readonly StudioNavTab[] = ["overview", "bricks", "data", "workflows", "connections", "history", "connected"];

export interface LegacyRedirectContext {
  projects: StudioProjectSummary[];
  orgs: StudioOrg[];
  activeProjectId: string | null;
  activeOrgId: string | null;
}

/**
 * The page an old link (or a bare `/`) opens: `?nav=` names the page (an unknown one opens the Overview), `?project=`
 * the project (else the active one, else the first), `?drawer=logs` with no `nav` the workflows page, whose route sends
 * it on to Monitor's Logs tab with its filters (story 11.8: the logs drawer is gone).
 * The other params are carried over; the target page keeps those it knows. Null when there is nothing to open: no
 * project, and for `nav=connected` no org.
 */
export function legacyRedirectHref(search: Record<string, unknown>, ctx: LegacyRedirectContext): string | null {
  const str = (key: string) => (typeof search[key] === "string" ? (search[key] as string) : undefined);
  const navParam = str("nav");
  const drawer = str("drawer");
  let nav: StudioNavTab = navParam && (LEGACY_NAVS as readonly string[]).includes(navParam) ? (navParam as StudioNavTab) : "overview";
  // Story 11.8: the logs drawer is Monitor's Logs tab now (the Workflows route sends it on, with its filters).
  if (!navParam && drawer === "logs") nav = "workflows";
  const project =
    str("project") ??
    (ctx.activeProjectId && ctx.projects.some((p) => p.project === ctx.activeProjectId) ? ctx.activeProjectId : undefined) ??
    ctx.projects[0]?.project;

  const rest = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (key === "nav" || key === "project" || key === "benchmark" || typeof value !== "string" || value === "") continue;
    rest.set(key, value);
  }
  const query = rest.toString();
  const withQuery = (path: string) => (query ? `${path}?${query}` : path);

  if (nav === "connected") {
    const projectOrg = project ? ctx.projects.find((p) => p.project === project)?.orgId : undefined;
    const org = projectOrg ?? ctx.activeOrgId ?? ctx.orgs[0]?.id;
    return org ? withQuery(`/o/${enc(org)}/connected`) : null;
  }
  if (!project) return null;
  return withQuery(`/p/${enc(project)}/${nav}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The bridge. The router registers how to navigate (router.tsx); the store's navigation actions call `navigateStudio`.
// Until a router registers (unit tests that render a component alone), navigation changes the store only.

export interface StudioNavigateOptions {
  /** Replace the current history entry (a correction or an automatic selection) instead of adding one. */
  replace?: boolean;
}

type Navigator = (href: string, options: StudioNavigateOptions) => void;

let navigator: Navigator | null = null;

/** Registers how the store navigates; returns the function that removes it. */
export function registerStudioNavigator(next: Navigator): () => void {
  navigator = next;
  return () => {
    if (navigator === next) navigator = null;
  };
}

/** Story 8.4: the router's history position and its Back, for "Back to Inbox" (AD-1: never `window.history`). */
export interface StudioHistory {
  /** The index of the current history entry; null when the router has none. */
  index: () => number | null;
  back: () => void;
}

let studioHistory: StudioHistory | null = null;

/** Registers the router's history; returns the function that removes it. */
export function registerStudioHistory(next: StudioHistory): () => void {
  studioHistory = next;
  return () => {
    if (studioHistory === next) studioHistory = null;
  };
}

/** The current history entry's index; null until a router registers. */
export function studioHistoryIndex(): number | null {
  return studioHistory?.index() ?? null;
}

/** Steps back one history entry through the router. */
export function studioHistoryBack(): void {
  studioHistory?.back();
}

/** Asks the router for the URL of `state`. A state that names no project (or org) does not navigate. */
export function navigateStudio(state: StudioNavigationState, options: StudioNavigateOptions = {}): void {
  const href = hrefForState(state);
  if (href && navigator) navigator(href, options);
}
