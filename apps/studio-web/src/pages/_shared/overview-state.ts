import { describeChange } from "../../copy/changes.ts";
import type { ProjectDeployEnvironmentRecord, StudioSandboxSummaryPayload } from "../../api.ts";
import type { People } from "../../data/people.ts";
import type { TimelineEntry } from "../../data/timeline.ts";
import type { StudioSearch } from "../../navigation.ts";
import type { StudioValidationIssue } from "../../types.ts";
import { approvalRequester, approvalTitle, authorName, changeCredit } from "./history-items.ts";

// Story 8.8: Overview's page logic, kept pure so it is unit tested. Where the app stands (the revision each environment
// runs, the one the project treats as live), the single next action in its fixed priority, where a Fix jumps, and what a
// Recent activity row says. UI copy uses the plain names (EXPERIENCE.md Voice and Tone).

// ---------------------------------------------------------------------------------------------------------------------
// Where the app runs.

export type LiveEnv = "production" | "preview" | "sandbox";

/** One stop of the revision rail: an environment and the revision it runs (null when nothing is deployed there). */
export interface RailStop {
  env: LiveEnv;
  revision: number | null;
  /** The environment runs something, but the server didn't say which revision (a sandbox summary without one). */
  unknown?: true;
}

/** What Overview knows about deploys: every environment's revision, and whether a sandbox deploy was ever recorded. */
export interface DeployState {
  stops: RailStop[];
  /** The environment the project treats as live: production when it runs something, else preview, else the sandbox. */
  live: RailStop | null;
  /** True when the app has run anywhere: a sandbox deploy recorded, or any environment running a revision. */
  tried: boolean;
  /** True when the environment that would be live runs a revision the server didn't name: nothing is claimed live. */
  liveUnknown: boolean;
}

type SandboxSummary = Pick<StudioSandboxSummaryPayload, "status" | "revision"> & { deployedRev?: number };

/**
 * The revision a running sandbox serves: a number, null when it serves nothing (none, expired or promoted), or
 * "unknown" when it runs but its summary names no revision (review fix 9: never guessed, so never "Everything is live").
 */
function sandboxRevision(sandbox: SandboxSummary | null): number | null | "unknown" {
  if (!sandbox || sandbox.status !== "active") return null;
  // Story 8.11: studio-api's summary names it `deployedRev`; `revision` is read too, for a payload that sends it.
  const revision = typeof sandbox.revision === "number" ? sandbox.revision : sandbox.deployedRev;
  return typeof revision === "number" && Number.isInteger(revision) && revision > 0 ? revision : "unknown";
}

function deployedRevision(environments: ReadonlyArray<Pick<ProjectDeployEnvironmentRecord, "envName" | "deployedRev">>, env: "production" | "preview") {
  const rev = environments.find((e) => e.envName === env)?.deployedRev;
  return typeof rev === "number" ? rev : null;
}

/**
 * Where the app runs. Production is shown when the project has a production environment; preview and the sandbox when
 * they exist or run something. "Never tried" means no sandbox deploy was ever recorded and nothing runs anywhere.
 */
export function deployState(
  environments: ReadonlyArray<Pick<ProjectDeployEnvironmentRecord, "envName" | "deployedRev">>,
  sandbox: SandboxSummary | null,
  sandboxDeployRecorded: boolean,
): DeployState {
  const production = deployedRevision(environments, "production");
  const preview = deployedRevision(environments, "preview");
  const sandboxRev = sandboxRevision(sandbox);
  const stops: RailStop[] = [];
  if (environments.some((e) => e.envName === "production")) stops.push({ env: "production", revision: production });
  if (environments.some((e) => e.envName === "preview")) stops.push({ env: "preview", revision: preview });
  if (sandbox || sandboxDeployRecorded) {
    stops.push(sandboxRev === "unknown" ? { env: "sandbox", revision: null, unknown: true } : { env: "sandbox", revision: sandboxRev });
  }
  const live =
    production !== null
      ? { env: "production" as const, revision: production }
      : preview !== null
        ? { env: "preview" as const, revision: preview }
        : typeof sandboxRev === "number"
          ? { env: "sandbox" as const, revision: sandboxRev }
          : null;
  const liveUnknown = live === null && sandboxRev === "unknown";
  return { stops, live, tried: sandboxDeployRecorded || sandbox !== null || live !== null, liveUnknown };
}

/** An environment's name in a sentence: "Production", "Preview", "The sandbox"; `lower` for mid-sentence. */
export function envName(env: LiveEnv, lower = false): string {
  const name = env === "production" ? "Production" : env === "preview" ? "Preview" : "The sandbox";
  return lower ? name.charAt(0).toLowerCase() + name.slice(1) : name;
}

/** "1 change", "3 changes". */
export function changes(n: number): string {
  return `${n} ${n === 1 ? "change" : "changes"}`;
}

/** "1 item", "2 items". */
function items(n: number): string {
  return `${n} ${n === 1 ? "item" : "items"}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The next action.

/** What the next action is chosen from. `deploys` is null while the deploy state is loading or could not load. */
export interface OverviewState {
  /** Readiness needs and validation issues that block a deploy. */
  blocking: number;
  /** Pending suggested changes and approval requests. */
  inbox: number;
  /** The latest revision of the project. */
  latestRevision: number;
  deploys: (Pick<DeployState, "live" | "tried"> & { liveUnknown?: boolean; stops?: RailStop[] }) | null;
}

/** Story 12.15: the project has a production environment that runs nothing yet. */
export function productionNotDeployed(stops: readonly RailStop[] | undefined): boolean {
  return Boolean(stops?.some((s) => s.env === "production" && s.revision === null && !s.unknown));
}

export type NextAction =
  | { kind: "fix"; count: number }
  | { kind: "review"; count: number }
  | { kind: "try" }
  | { kind: "deploy"; count: number; live: RailStop | null }
  | { kind: "all-good"; live: RailStop; productionNotDeployed?: boolean }
  | { kind: "unknown"; why?: "revision" };

/** How many revisions the live environment is behind the latest one (all of them when nothing is live). */
export function changesNotLive(latestRevision: number, live: RailStop | null): number {
  return Math.max(0, latestRevision - (live?.revision ?? 0));
}

/**
 * The one next action, in a fixed priority: a blocking issue, then Inbox items waiting, then never tried, then changes
 * not live, then nothing to do. While the deploy state is unknown only the first two can be chosen.
 */
export function nextAction(state: OverviewState): NextAction {
  if (state.blocking > 0) return { kind: "fix", count: state.blocking };
  if (state.inbox > 0) return { kind: "review", count: state.inbox };
  if (!state.deploys) return { kind: "unknown" };
  if (!state.deploys.tried) return { kind: "try" };
  if (state.deploys.liveUnknown) return { kind: "unknown", why: "revision" };
  const behind = changesNotLive(state.latestRevision, state.deploys.live);
  if (behind > 0 || !state.deploys.live) return { kind: "deploy", count: behind, live: state.deploys.live };
  return {
    kind: "all-good",
    live: state.deploys.live,
    ...(productionNotDeployed(state.deploys.stops) ? { productionNotDeployed: true } : {}),
  };
}

/** The status sentence for the next action. `firstIssue` is the plain sentence of the first blocking issue. */
export function statusSentence(action: NextAction, firstIssue?: string): string {
  switch (action.kind) {
    case "fix": {
      const lead = firstIssue ?? "Something in your app needs fixing.";
      if (action.count === 1) return `${lead} Fix it before you deploy.`;
      const more = action.count - 1;
      return `${lead} ${more === 1 ? "1 more issue needs" : `${more} more issues need`} attention below.`;
    }
    case "review":
      return `${items(action.count)} ${action.count === 1 ? "is" : "are"} waiting for your review in Inbox.`;
    case "try":
      return "Your app hasn't run anywhere yet. Try it in a free sandbox, with no Cloudflare account needed.";
    case "deploy":
      if (!action.live) return `${action.count === 1 ? "Your change is" : `Your ${changes(action.count)} are`} not live anywhere right now.`;
      return `${changes(action.count)} ${action.count === 1 ? "is" : "are"} not live yet. ${envName(action.live.env)} runs revision ${action.live.revision}.`;
    case "all-good":
      return allLiveSentence(action.live, action.productionNotDeployed ?? false);
    case "unknown":
      return action.why === "revision"
        ? "Your app runs in the sandbox, but Studio can't tell which revision, so it can't say whether your latest changes are live."
        : "Your app has nothing waiting for you.";
  }
}

/**
 * Story 12.15: the line for "your latest revision runs somewhere". "Everything is live" only when production runs it;
 * when it is only in Preview or the sandbox, the line says where, and that production runs nothing yet when it doesn't.
 */
export function allLiveSentence(live: RailStop, productionEmpty: boolean): string {
  if (live.env === "production") return `Everything is live. Production runs revision ${live.revision}, your latest.`;
  const where = `${envName(live.env)} runs revision ${live.revision}, your latest.`;
  return productionEmpty ? `${where} Production isn't deployed yet.` : where;
}

/**
 * The environment a deploy of the not-live changes goes to (review fix 5): production when production is what's live,
 * Preview otherwise (the deploy plan's own default, and where a first BYOC deploy goes).
 */
export function deployEnvOf(live: RailStop | null): "preview" | "production" {
  return live?.env === "production" ? "production" : "preview";
}

/** The action button's label. */
export function actionLabel(action: NextAction): string | null {
  switch (action.kind) {
    case "fix":
      return "Fix it";
    case "review":
      return `Review ${items(action.count)}`;
    case "try":
      return "Try your app";
    case "deploy":
      return `Deploy ${changes(action.count)}`;
    case "all-good":
    case "unknown":
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Where a Fix jumps (AD-2: the object's own URL).

export type FixTarget =
  | { to: "/p/$project/bricks"; params: { project: string }; search: StudioSearch }
  | { to: "/p/$project/bricks/$brickId"; params: { project: string; brickId: string }; search: StudioSearch }
  | { to: "/p/$project/data"; params: { project: string }; search: StudioSearch }
  | { to: "/p/$project/data/$table"; params: { project: string; table: string }; search: StudioSearch }
  | { to: "/p/$project/workflows"; params: { project: string }; search: StudioSearch }
  | { to: "/p/$project/workflows/$workflowId"; params: { project: string; workflowId: string }; search: StudioSearch };

type IssueTarget = Pick<StudioValidationIssue, "nav" | "brickId" | "entityName" | "workflowId" | "nodeId" | "selection">;

/**
 * The URL a Fix opens: the brick, data table, workflow or step the issue is about (a step as `?step=`, which the
 * workflows page opens in the inspector); the page that holds that kind of object when the issue names none. `env` is
 * carried as the sidebar carries it (omitted for Preview).
 */
export function fixTarget(issue: IssueTarget, project: string, env?: "production" | "sandbox"): FixTarget {
  const params = { project };
  const search: StudioSearch = env ? { env } : {};
  const workflowId = issue.workflowId ?? (issue.selection?.kind === "node" ? issue.selection.workflowId : undefined);
  const nodeId = issue.nodeId ?? (issue.selection?.kind === "node" ? issue.selection.id : undefined);
  if (issue.nav === "workflows" || workflowId) {
    if (workflowId) return { to: "/p/$project/workflows/$workflowId", params: { project, workflowId }, search: nodeId ? { ...search, step: nodeId } : search };
    return { to: "/p/$project/workflows", params, search };
  }
  const table = issue.entityName ?? (issue.selection?.kind === "entity" ? issue.selection.id : undefined);
  if (issue.nav === "data" || table) {
    // A table's problems are fixed on its Fields tab (story 10.7), where the issue's field is shown.
    if (table) return { to: "/p/$project/data/$table", params: { project, table }, search: { ...search, tab: "fields" } };
    return { to: "/p/$project/data", params, search };
  }
  const brickId = issue.brickId ?? (issue.selection?.kind === "brick" ? issue.selection.id : undefined);
  if (brickId) return { to: "/p/$project/bricks/$brickId", params: { project, brickId }, search };
  return { to: "/p/$project/bricks", params, search };
}

// ---------------------------------------------------------------------------------------------------------------------
// Recent activity.

/** How many timeline rows Recent activity shows. */
export const RECENT_ACTIVITY = 5;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Just now", "5 min ago", "3 h ago", "2 d ago". */
function relativeAge(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE) return "Just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  return `${Math.floor(elapsed / DAY)} d ago`;
}

const REVERT = /^Revert to (?:revision |r)(\d+)\b/;
const FAILED = new Set(["failed", "error", "errored", "refused", "rejected"]);

/** A timeline entry's plain title: what a change does (from its ops), or which revision a deploy shipped where. */
export function activityTitle(entry: TimelineEntry): string {
  if (entry.kind === "approval") return approvalTitle(entry);
  if (entry.kind === "change") {
    const revert = REVERT.exec(entry.summary);
    if (revert) return `Went back to revision ${revert[1]}`;
    const [first] = entry.ops;
    if (!first) return entry.summary.trim() || "Changed nothing";
    const rest = entry.ops.length - 1;
    return rest === 0 ? describeChange(first) : `${describeChange(first)} and ${rest} more ${rest === 1 ? "change" : "changes"}`;
  }
  const rev = entry.revision !== null ? `revision ${entry.revision}` : "the project";
  const env = entry.env === "sandbox" ? "the sandbox" : entry.env || "an environment";
  const failed = FAILED.has(entry.status.toLowerCase());
  if (entry.action.includes("rollback")) return failed ? `Rolling back ${env} to ${rev} failed` : `Rolled back ${env} to ${rev}`;
  return failed ? `Deploying ${rev} to ${env} failed` : `Deployed ${rev} to ${env}`;
}

/** A Recent activity row: the title, who (story 12.15: by name, and who accepted a suggestion) and the kind, and the age. */
export function activityRow(entry: TimelineEntry, userId: string | null, now: number, people?: People) {
  const secondary =
    entry.kind === "change"
      ? `${changeCredit(entry, userId, people)} · revision ${entry.revision}`
      : entry.kind === "approval"
        ? `${authorName(entry.actor, userId, people)} · asked by ${approvalRequester(entry)}`
        : `${authorName(entry.actor, userId, people)} · deploy`;
  return { id: entry.id, title: activityTitle(entry), secondary, meta: relativeAge(entry.at, now) };
}

// ---------------------------------------------------------------------------------------------------------------------
// What's in your app.

/** How many names each group shows. */
export const CONTENT_NAMES = 5;

/** True when the project has nothing built yet: no brick, no data table, no workflow. */
export function isEmptyProject(state: { bricks?: readonly unknown[]; entities?: readonly unknown[]; workflows?: readonly unknown[] } | null): boolean {
  if (!state) return false;
  return (state.bricks?.length ?? 0) === 0 && (state.entities?.length ?? 0) === 0 && (state.workflows?.length ?? 0) === 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 8.9: an empty project's template picker, and "Start empty".

const START_EMPTY_KEY = "tangebricks:overview-start-empty";

function startEmptyProjects(): string[] {
  try {
    const raw = globalThis.sessionStorage?.getItem(START_EMPTY_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Whether the person chose "Start empty" for this project in this browser tab's session. Kept in sessionStorage (a
 * preference of this session, not navigation and not the server's): a reload keeps the choice, a new session shows the
 * template picker again.
 */
export function choseStartEmpty(project: string): boolean {
  return startEmptyProjects().includes(project);
}

/** Remembers "Start empty" for this project for the rest of the session. Without storage, the page's state holds it. */
export function rememberStartEmpty(project: string): void {
  try {
    const projects = startEmptyProjects();
    if (!projects.includes(project)) globalThis.sessionStorage?.setItem(START_EMPTY_KEY, JSON.stringify([...projects, project]));
  } catch {
    // Storage is full or blocked: the choice lasts as long as the page.
  }
}

/** A template card's brick strip: the bricks it turns on, by their catalog names. */
export function brickNames(bricks: readonly string[], catalog: Record<string, { ui?: { displayName?: string } } | undefined>): string[] {
  return bricks.map((id) => catalog[id]?.ui?.displayName ?? id);
}

/** "1 data table and 2 workflows": what else a template adds besides its bricks; empty when nothing. */
export function templateExtras(template: { entities: readonly string[]; workflows: readonly string[] }): string {
  const parts: string[] = [];
  const tables = template.entities.length;
  const flows = template.workflows.length;
  if (tables > 0) parts.push(`${tables} ${tables === 1 ? "data table" : "data tables"}`);
  if (flows > 0) parts.push(`${flows} ${flows === 1 ? "workflow" : "workflows"}`);
  return parts.join(" and ");
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 11.9: the failing workflows "Needs attention" lists.

/** A workflow that failed in the environment in view, by name (its id when the blueprint no longer has it). */
export interface FailingWorkflow {
  workflowId: string;
  name: string;
  failedCount: number;
}

/** The health summary's failing workflows (most failed first, as the server orders them), named from the blueprint. */
export function failingWorkflows(
  top: ReadonlyArray<{ workflowId: string; failedCount: number }> | undefined,
  workflows: ReadonlyArray<{ id: string; name?: string }> | undefined,
): FailingWorkflow[] {
  return (top ?? [])
    .filter((w) => w.failedCount > 0)
    .map((w) => {
      const name = workflows?.find((candidate) => candidate.id === w.workflowId)?.name?.trim();
      return { workflowId: w.workflowId, name: name || w.workflowId, failedCount: w.failedCount };
    });
}
