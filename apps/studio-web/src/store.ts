import {
  computeSemanticDiff,
  createEmptyBlueprint,
  evaluateProposalSelection,
  normalizeBlueprintState,
  ofWorkflow,
  semanticHash,
} from "@tangebricks/blueprint";
import { create } from "zustand";
import {
  commitProjectOps,
  deleteProjectSecret,
  fetchProjectActivity,
  fetchProjectDetail,
  fetchProjectProposals,
  fetchProjectRevisionState,
  fetchProjectRevisions,
  fetchProjectRunDetail,
  fetchProjectSecrets,
  fetchWorkflowPins,
  StudioApiError,
  pinWorkflowNodeOutput,
  rerunWorkflowFromNode,
  revertProjectToRevision,
  runNodeTestStep,
  triggerWorkflowRun,
  unpinWorkflowNodeOutput,
  upsertProjectSecret,
} from "./api.ts";
import type {
  ActivityFeedEventPayload,
  CommitOpsError,
  PinnedNodeOutputRecord,
  RunHistoryItem,
  RunNodeTestStepInput,
  RunReplayDetailResponse,
  TelemetryStepStatus,
  TestStepResponse,
  TriggerWorkflowRunInput,
  UpsertSecretInput,
  WorkflowRunApiResponse,
  WorkflowRunStepEvent,
} from "./api.ts";
import {
  DEFAULT_CATALOG,
  DEFAULT_INTEGRATIONS,
  applyStudioOps,
  computeNewChangeInverseOps,
  computeStudioInverseOps,
  computeStudioReadiness,
  extractAffectedTargets,
  formatAuthorBadge,
  reconstructBlueprintStateAtRevision,
  reconstructRevisionInverseOps,
  toBlueprintCatalog,
} from "./types.ts";
import type {
  AuthorAttribution,
  BlueprintState,
  CatalogBrickManifest,
  CatalogIntegrationManifest,
  CatalogNodeDefinition,
  PresenceMember,
  ProposalRecord,
  ProposalStatus,
  ReadinessResult,
  RevisionSummary,
  SemanticDiff,
  StudioNavTab,
  StudioOrg,
  StudioProjectSummary,
  StudioSecretMetadata,
  StudioSecretUsedByTarget,
  StudioSelection,
  StudioUser,
  StudioValidationIssue,
  SyncStatus,
  WorkflowDefinition,
} from "./types.ts";
import { RETIRED_BRICK_COPY } from "./copy/bricks.ts";
import { readinessCopy, subjectOfIssue } from "./copy/readiness.ts";
import { COMPARE_COPY, PIN_ANNOUNCEMENTS, REPLAY_COPY } from "./copy/workflows.ts";
import { activeRoleOf, can } from "./data/permissions.ts";
import { isDryOutput } from "./dry-output.ts";
import { retiredBrick } from "./retired-brick.ts";
import {
  DEFAULT_LOGS_FILTERS,
  DEFAULT_VIEW,
  isPageSelection,
  navigateStudio,
  sameSelection,
  sameView,
  studioHistoryBack,
  studioHistoryIndex,
  viewFromSearch,
} from "./navigation.ts";
import type { StudioNavigateOptions, StudioRoute, StudioView } from "./navigation.ts";
import { connection, onPendingSavesChange, pendingSaveCount, syncStatusOf } from "./sync-status.ts";

export const MAX_UNDO_STACK_DEPTH = 60;

interface UndoRedoEntry {
  ops: Array<Record<string, unknown>>;
  inverseOps: Array<Record<string, unknown>>;
  summary: string;
  revision: number;
}

export interface CanvasVisualDiffState {
  fromRev: number;
  toRev: number;
  diff: SemanticDiff;
  fromState: BlueprintState;
  toState: BlueprintState;
}

interface DirtyTargetState {
  kind: "brick" | "entity" | "node";
  id: string;
  workflowId?: string;
  draftData: Record<string, unknown>;
  draftLabel?: string;
  baseRevision: number;
}

interface PendingConflictState {
  targetKind: "brick" | "entity" | "node";
  targetId: string;
  workflowId?: string;
  baseRevision: number;
  conflictingRevision: number;
  conflictingAuthor: AuthorAttribution;
  summary?: string;
  mineData: Record<string, unknown>;
  mineLabel?: string;
  aiData: Record<string, unknown>;
  aiLabel?: string;
  aiState: BlueprintState;
}

export interface NodeLiveTelemetryState {
  runId: string;
  workflowId: string;
  revision: number;
  nodeId: string;
  status: TelemetryStepStatus;
  durationMs: number;
  retries: number;
  inputPreview: string;
  outputPreview: string;
  errorStack?: string | null;
  runStatus?: "queued" | "running" | "succeeded" | "failed";
  timestamp: string;
}

interface ActiveRunReplayState {
  run: RunHistoryItem;
  stepEvents: WorkflowRunStepEvent[];
  nodeMap: Record<string, NodeLiveTelemetryState>;
  currentRevision: number;
  historicalRevision: number;
  isHistoricalRevision: boolean;
  historicalState: BlueprintState;
  historicalWorkflow: WorkflowDefinition | null;
  /** Story 9.8 review: which run in which environment this is (`replayKey`); an environment change loads it again. */
  key?: string;
}

/** Story 9.8 review: a replay is one run in one environment. */
function replayKey(env: "preview" | "production", runId: string): string {
  return `${env}:${runId}`;
}

export interface IncomingTelemetryFrame {
  type: "telemetry";
  project?: string;
  rev: number;
  runId: string;
  workflowId: string;
  nodeId: string;
  status: TelemetryStepStatus;
  durationMs: number;
  retries: number;
  inputPreview: string;
  outputPreview: string;
  errorStack?: string | null;
  runStatus?: "queued" | "running" | "succeeded" | "failed";
  timestamp: string;
  cursor?: number;
}

export interface IncomingRevisionEnvelope {
  type?: "revision";
  project?: string;
  revision: number;
  parentRevision?: number;
  ops: Array<Record<string, unknown>>;
  author: AuthorAttribution;
  summary?: string;
  semanticHash?: string;
  readiness?: ReadinessResult;
  timestamp?: string;
}

interface HighlightInfo {
  /** Who made the change; pages name them with data/people.ts `authorDisplayName` (story 12.15: never an id). */
  author: AuthorAttribution;
  isAgent: boolean;
  revision: number;
  expiresAt: number;
}

interface DiffComparisonSelection {
  fromRev: number;
  toRev: number;
}

/** Counts live proposal frames, so a proposals request that started before one cannot overwrite it. */
let proposalFrameSeq = 0;

export interface StudioState {
  user: StudioUser | null;
  orgs: StudioOrg[];
  activeOrgId: string | null;
  projects: StudioProjectSummary[];
  activeProjectId: string | null;
  currentRevision: number;
  projectState: BlueprintState | null;
  readiness: ReadinessResult;
  revisions: RevisionSummary[];
  catalog: Record<string, CatalogBrickManifest>;
  integrations: Record<string, { manifest: CatalogIntegrationManifest; nodes?: CatalogNodeDefinition[] }>;
  activeNav: StudioNavTab;
  selection: StudioSelection | null;
  commandPaletteOpen: boolean;
  /** Story 7.9: Saved, Saving or Offline. Derived only by refreshSyncStatus (below); nothing sets it directly. */
  syncStatus: SyncStatus;
  presence: PresenceMember[];
  backendMapOutlineMode: boolean;
  activeWorkflowId: string | null;
  workflowOutlineMode: boolean;
  workflowNodeSearch: string;
  highlightedTargets: Record<string, HighlightInfo>;
  followAi: boolean;
  liveAnnouncement: string;
  ledgerAuthorFilter: string;
  diffComparison: DiffComparisonSelection | null;
  mutationError: string | null;
  /**
   * Story 9.9 review: the Workflows page's one alert (under More): a More action's failure, or a keyboard change the
   * canvas refused (a stale paste, a change while read-only, an undo that failed).
   */
  canvasAlert: { text: string; details?: string } | null;
  setCanvasAlert: (alert: { text: string; details?: string } | null) => void;
  isMutating: boolean;
  secrets: StudioSecretMetadata[];
  issuesDrawerOpen: boolean;
  highlightedInspectorField: string | null;
  undoStack: UndoRedoEntry[];
  redoStack: UndoRedoEntry[];
  canvasVisualDiff: CanvasVisualDiffState | null;
  dirtyTarget: DirtyTargetState | null;
  pendingConflict: PendingConflictState | null;
  stepTestResults: Record<string, TestStepResponse>;
  /**
   * Story 9.7: each workflow's latest test run (the header's Test, `mode: "test"`): what was not sent, sent for real or
   * not run, and each step's error. A step's Test tab shows that run's result for the step until the step is tested.
   */
  lastTestRunByWorkflow: Record<string, WorkflowRunApiResponse>;
  /** Story 9.7: the sample payload typed for each workflow's test, kept for the session. */
  testPayloadByWorkflow: Record<string, string>;
  /**
   * Story 9.7: each step's settings (JSON) when the workflow's last test run started, so a result shown from that run is
   * marked out of date once the step's settings change.
   */
  testRunSettingsByWorkflow: Record<string, Record<string, string>>;
  pinnedStepOutputs: Record<string, Record<string, unknown>>;
  pinnedOutputsByWorkflow: Record<string, Record<string, PinnedNodeOutputRecord>>;
  usePinnedData: boolean;
  isRunningTestStep: boolean;
  nodeTelemetryByWorkflow: Record<string, Record<string, NodeLiveTelemetryState>>;
  activeRunIdByWorkflow: Record<string, string>;
  lastTelemetryCursor: number;
  isRunningWorkflow: boolean;
  prefersReducedMotion: boolean;
  runHistoryDrawerOpen: boolean;
  activeReplayRun: ActiveRunReplayState | null;
  /**
   * Story 9.8: the run the URL's `run=` names while its detail loads, and why it could not be shown (the code is kept,
   * the page says it in words, AD-10). A replay that fails to load never shows a made-up run.
   */
  /** The `replayKey` loading. */
  replayLoading: string | null;
  replayProblem: { runId: string; key: string; code: string | null; message: string } | null;
  proposals: ProposalRecord[];
  /** The project `proposals` was loaded for (null before the first load): an id the URL names is judged against it. */
  proposalsProject: string | null;
  activeProposalId: string | null;
  /**
   * Story 8.4: a canvas preview opened from Inbox ("Show on canvas"): which suggested change, and whether the way back
   * to Inbox was just taken (the Inbox then focuses the item's heading once). Only then does the review bar offer
   * "Back to Inbox". `inboxEntry` is the history index of the Inbox item's entry the preview was pushed on top of.
   */
  inboxReview: { proposalId: string; returning: boolean; inboxEntry: number | null } | null;
  selectedProposalOpIds: string[];
  activityFeed: ActivityFeedEventPayload[];
  activityAuthorFilter: string;
  activityTypeFilter: string;
  activityWindowFilter: string;
  /** How the current page is viewed (tab, drawer, filters): mirrored from the route's search (story 7.8). */
  view: StudioView;
  /** A proposal the URL names (`?proposal=`) that is not under review yet: it opens once the proposals have loaded. */
  requestedProposalId: string | null;
  /** True once the session check on load has answered (signed in or not). */
  authChecked: boolean;
  /**
   * The session check could not get an answer (a network error or a 5xx; story 7.14 review): not known to be signed
   * out, so Studio says it couldn't reach the server, with Retry, rather than sending the visitor to sign in.
   */
  authUnreachable: boolean;
  /**
   * Which signed-in session the store holds; a sign-out (or a store reset) moves it on. An action that awaits the
   * network drops its answer when the session it started in has ended (story 7.14 review).
   */
  sessionEpoch: number;

  /** Mirrors a route (page, project or org, selection, search) into the store. It never navigates. */
  applyRoute: (route: StudioRoute) => void;
  /** Changes how the page is viewed and puts it in the URL (a replace when `replace` is set). */
  setView: (patch: Partial<StudioView>, options?: StudioNavigateOptions) => void;
  setAuthChecked: (checked: boolean) => void;
  setAuthUnreachable: (unreachable: boolean) => void;

  loadProjectProposals: (status?: ProposalStatus) => Promise<ProposalRecord[]>;
  startProposalReview: (proposalId: string, navigateTo?: StudioNavTab, options?: StudioNavigateOptions) => void;
  exitProposalReview: () => void;
  /** Story 8.4: Inbox is opening the canvas preview of this suggested change ("Show on canvas"). */
  openReviewFromInbox: (proposalId: string) => void;
  /**
   * Story 8.4: leaves the canvas preview for that item in Inbox: back in history when the entry below is that Inbox
   * item, otherwise a replace, so the history never holds the item twice.
   */
  returnToInbox: () => void;
  /** Story 8.4: the Inbox has focused the item it came back to. */
  finishInboxReturn: () => void;
  applyIncomingProposalFrame: (frame: {
    type: "proposal";
    action: "created" | "accepted" | "partially_accepted" | "rejected";
    project: string;
    proposal: ProposalRecord;
  }) => void;
  loadProjectActivity: (overrideFilters?: { author?: string; type?: string; window?: string }) => Promise<ActivityFeedEventPayload[]>;
  setActivityAuthorFilter: (author: string) => void;
  setActivityTypeFilter: (type: string) => void;
  setActivityWindowFilter: (window: string) => void;

  setUsePinnedData: (enabled: boolean) => void;
  loadWorkflowPins: (workflowId: string) => Promise<Record<string, PinnedNodeOutputRecord>>;
  pinNodeOutput: (
    workflowId: string,
    nodeId: string,
    output: unknown,
    sourceRunId?: string | null,
  ) => Promise<{ ok: true } | { ok: false; error: string; code?: string }>;
  unpinNodeOutput: (workflowId: string, nodeId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  rerunFromNode: (
    runId: string,
    fromNodeId: string,
    useCurrentDraftRev?: boolean,
    connectionSteps?: string[],
    listedWorkflow?: Pick<WorkflowDefinition, "nodes" | "edges">,
  ) => Promise<{ ok: true; response: WorkflowRunApiResponse } | { ok: false; error: string; code?: string }>;

  /** Story 9.8: opens the Workflows page's runs drawer, or closes it (push). */
  setWorkflowDrawer: (tab: "runs" | null) => void;
  /**
   * Replays a run on the canvas (story 9.8: its URL is `/workflows/<workflow>?run=<id>&step=<step>`). A push, or a
   * replace for `move` (arrow keys in the runs drawer). Wallet ledger and log entries reach a replay through it too.
   */
  startRunReplay: (
    runId: string,
    env?: "preview" | "production",
    targetNodeId?: string | null,
    options?: StudioNavigateOptions,
  ) => Promise<{ ok: true; detail: ActiveRunReplayState } | { ok: false; error: string; code?: string }>;
  /** Leaves the replay (a push, so Back returns to it). */
  exitRunReplay: () => void;
  /** Story 11.8: leaves the replay for Monitor's Logs tab, filtered to the run (a push). */
  /** Monitor's Logs tab filtered to the run (and to its workflow when known; story 11.9: a ledger entry knows none). */
  openRunInMonitor: (run: { runId: string; workflowId?: string }) => void;

  runTestStep: (
    workflowId: string,
    nodeId: string,
    body: RunNodeTestStepInput,
  ) => Promise<{ ok: true; result: TestStepResponse } | { ok: false; error: string; code?: string }>;
  applyIncomingTelemetryFrame: (frame: IncomingTelemetryFrame) => void;
  reconcileTelemetryEvents: (events: WorkflowRunStepEvent[]) => void;
  clearWorkflowTelemetry: (workflowId: string) => void;
  setPrefersReducedMotion: (reduced: boolean) => void;
  executeWorkflowTestRun: (
    workflowId: string,
    body?: TriggerWorkflowRunInput,
  ) => Promise<{ ok: true; response: WorkflowRunApiResponse } | { ok: false; error: string; code?: string }>;
  /** Story 9.7: remembers the sample payload typed for a workflow's test. */
  setTestPayload: (workflowId: string, text: string) => void;

  setAuth: (user: StudioUser | null, orgs?: StudioOrg[], activeOrgId?: string | null) => void;
  signOut: () => void;
  selectOrg: (orgId: string) => void;
  setProjects: (projects: StudioProjectSummary[], activeProjectId?: string | null) => void;
  selectProject: (projectId: string) => void;
  setProjectData: (input: { project: string; revision?: number; state: BlueprintState; readiness?: ReadinessResult; revisions?: RevisionSummary[] }) => void;
  setRevisions: (revisions: RevisionSummary[]) => void;
  setActiveNav: (nav: StudioNavTab) => void;
  /** Selects an object (and opens it in the inspector); `replace` for an automatic selection the user did not make. */
  selectItem: (selection: StudioSelection | null, navigateTo?: StudioNavTab, options?: StudioNavigateOptions) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setBackendMapOutlineMode: (outline: boolean) => void;
  setActiveWorkflowId: (workflowId: string | null) => void;
  setWorkflowOutlineMode: (outline: boolean) => void;
  setWorkflowNodeSearch: (search: string) => void;
  setFollowAi: (follow: boolean) => void;
  setLiveAnnouncement: (message: string) => void;
  setLedgerAuthorFilter: (filter: string) => void;
  setDiffComparison: (diff: DiffComparisonSelection | null) => void;
  setMutationError: (error: string | null) => void;
  setSecrets: (secrets: StudioSecretMetadata[]) => void;
  setIssuesDrawerOpen: (open: boolean) => void;
  toggleIssuesDrawer: () => void;
  setHighlightedInspectorField: (field: string | null) => void;
  /** `navigate: false` when the caller opens the issue's page through the router itself (Overview's Fix, story 8.8). */
  jumpToValidationIssue: (issue: StudioValidationIssue, options?: { navigate?: boolean }) => void;
  setDirtyTarget: (dirty: DirtyTargetState | null) => void;
  /**
   * Story 9.3: a page with unsaved edits asks before the user leaves it. `setActiveNav` and a `selectItem` that goes
   * to another page call it first; it returns true when it took over (it asks, and runs `proceed` if the user discards).
   */
  leaveGuard: ((proceed: () => void) => boolean) | null;
  setLeaveGuard: (guard: ((proceed: () => void) => boolean) | null) => void;
  resolvePendingConflict: (
    resolution: "mine" | "ai" | "merged",
    fieldChoices?: Record<string, "mine" | "ai">,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  startCanvasVisualDiff: (fromRev: number, toRev: number) => Promise<void>;
  clearCanvasVisualDiff: () => void;
  undoLastBatch: () => Promise<{ ok: true; state: BlueprintState; revision: number } | { ok: false; error: string; code?: string }>;
  redoLastBatch: () => Promise<{ ok: true; state: BlueprintState; revision: number } | { ok: false; error: string }>;
  undoHistoricalRevision: (
    targetRevision: number,
    mode?: "inverse" | "revert-to-parent",
  ) => Promise<{ ok: true; state: BlueprintState; revision: number } | { ok: false; error: string }>;
  loadProjectSecrets: () => Promise<StudioSecretMetadata[]>;
  upsertSecret: (input: UpsertSecretInput) => Promise<{ ok: true; secret: StudioSecretMetadata } | { ok: false; error: string; code?: string }>;
  removeSecret: (ref: string, unbind?: boolean) => Promise<{ ok: true } | { ok: false; error: string }>;
  commitOps: (
    ops: Array<Record<string, unknown>>,
    summary?: string,
    options?: {
      isUndoRedo?: boolean;
      baseRevision?: number;
      nextUndoStack?: UndoRedoEntry[];
      nextRedoStack?: UndoRedoEntry[];
      /**
       * Story 10.2: what a 409 on a stale baseRevision does. "dialog" (the default) opens the node/brick conflict
       * dialog; "refresh" takes the server's current state and revision instead, sets no error, and answers
       * `stale: true`, so a sheet can recompute its preview and ask again.
       */
      onStale?: "dialog" | "refresh";
    },
  ) => Promise<{ ok: true; state: BlueprintState; revision: number } | { ok: false; error: string; stale?: true; code?: string }>;
  applyIncomingRevision: (envelope: IncomingRevisionEnvelope) => void;
  applyIncomingCatchup: (revisions: IncomingRevisionEnvelope[]) => void;
  resetStore: (initial?: Partial<StudioState>) => void;
}

/**
 * Undo and redo run one at a time. Each reads the undo and redo stacks only once the last one's commit has set them:
 * the socket's revision frame can show the new revision before the commit's answer lands, and a quick second Ctrl+Z or
 * Ctrl+Shift+Z would otherwise read the old stacks and undo or redo the wrong change.
 */
let undoRedoChain: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = undoRedoChain.then(run, run);
  undoRedoChain = next.catch(() => undefined);
  return next;
}

function reconcileSecretsWithBlueprint(vaultSecrets: StudioSecretMetadata[], blueprint: BlueprintState | null): StudioSecretMetadata[] {
  const usedByMap = new Map<string, StudioSecretUsedByTarget[]>();
  for (const sr of blueprint?.secretRefs ?? []) {
    const list = usedByMap.get(sr.ref) ?? [];
    list.push({
      targetKind: sr.targetKind === "connection" ? "node" : sr.targetKind,
      targetId: sr.targetId,
      secretName: sr.secretName,
      ...ofWorkflow(sr),
    });
    usedByMap.set(sr.ref, list);
  }

  const seenRefs = new Set<string>();
  const result: StudioSecretMetadata[] = [];

  for (const item of vaultSecrets) {
    if (item.id.startsWith("missing:") && !usedByMap.has(item.ref)) {
      continue;
    }
    seenRefs.add(item.ref);
    result.push({
      ...item,
      usedBy: usedByMap.get(item.ref) ?? item.usedBy ?? [],
    });
  }

  for (const [ref, usedBy] of usedByMap.entries()) {
    if (!seenRefs.has(ref)) {
      const first = usedBy[0];
      result.push({
        id: `missing:${blueprint?.project ?? "proj"}:${ref}`,
        ref,
        kind: first?.targetKind === "brick" ? "brick_secret" : "api_key",
        label: first?.secretName ?? ref,
        appOrBrick: first?.targetId ?? "unbound",
        envScope: "all",
        keyHint: "••••(missing)",
        status: "missing",
        usedBy,
        createdBy: "blueprint",
        updatedAt: new Date(0).toISOString(),
      });
    }
  }

  return result;
}

const initialEmptyState = createEmptyBlueprint("my-saas-app");
const initialReadiness = computeStudioReadiness(initialEmptyState, DEFAULT_CATALOG);

/** What an action that awaited the network answers when the session it started in has ended meanwhile. */
const SIGNED_OUT = "Signed out while this was in progress";

/** Story 13.7: a step by its label for an announcement, never its id. */
function stepLabelOf(state: BlueprintState | null, workflowId: string, nodeId: string): string {
  const node = state?.workflows.find((w) => w.id === workflowId)?.nodes.find((n) => n.id === nodeId);
  return node?.label?.trim() || "the step";
}

const BASE_STATE = {
  user: null as StudioUser | null,
  orgs: [] as StudioOrg[],
  activeOrgId: null as string | null,
  projects: [] as StudioProjectSummary[],
  activeProjectId: null as string | null,
  currentRevision: 0,
  projectState: null as BlueprintState | null,
  readiness: initialReadiness,
  revisions: [] as RevisionSummary[],
  catalog: DEFAULT_CATALOG,
  integrations: DEFAULT_INTEGRATIONS,
  activeNav: "overview" as StudioNavTab,
  selection: null as StudioSelection | null,
  commandPaletteOpen: false,
  syncStatus: "Saved" as SyncStatus,
  presence: [] as PresenceMember[],
  backendMapOutlineMode: false,
  activeWorkflowId: null as string | null,
  workflowOutlineMode: false,
  workflowNodeSearch: "",
  highlightedTargets: {} as Record<string, HighlightInfo>,
  followAi: false,
  liveAnnouncement: "",
  ledgerAuthorFilter: "all",
  diffComparison: null as DiffComparisonSelection | null,
  mutationError: null as string | null,
  canvasAlert: null as { text: string; details?: string } | null,
  isMutating: false,
  secrets: [] as StudioSecretMetadata[],
  issuesDrawerOpen: false,
  highlightedInspectorField: null as string | null,
  undoStack: [] as UndoRedoEntry[],
  redoStack: [] as UndoRedoEntry[],
  canvasVisualDiff: null as CanvasVisualDiffState | null,
  dirtyTarget: null as DirtyTargetState | null,
  leaveGuard: null as ((proceed: () => void) => boolean) | null,
  pendingConflict: null as PendingConflictState | null,
  stepTestResults: {} as Record<string, TestStepResponse>,
  lastTestRunByWorkflow: {} as Record<string, WorkflowRunApiResponse>,
  testPayloadByWorkflow: {} as Record<string, string>,
  testRunSettingsByWorkflow: {} as Record<string, Record<string, string>>,
  pinnedStepOutputs: {} as Record<string, Record<string, unknown>>,
  pinnedOutputsByWorkflow: {} as Record<string, Record<string, PinnedNodeOutputRecord>>,
  usePinnedData: true,
  isRunningTestStep: false,
  nodeTelemetryByWorkflow: {} as Record<string, Record<string, NodeLiveTelemetryState>>,
  activeRunIdByWorkflow: {} as Record<string, string>,
  lastTelemetryCursor: 0,
  isRunningWorkflow: false,
  prefersReducedMotion: false,
  runHistoryDrawerOpen: false,
  activeReplayRun: null as ActiveRunReplayState | null,
  replayLoading: null as string | null,
  replayProblem: null as { runId: string; key: string; code: string | null; message: string } | null,
  proposals: [] as ProposalRecord[],
  proposalsProject: null as string | null,
  activeProposalId: null as string | null,
  inboxReview: null as { proposalId: string; returning: boolean; inboxEntry: number | null } | null,
  selectedProposalOpIds: [] as string[],
  activityFeed: [] as ActivityFeedEventPayload[],
  activityAuthorFilter: "all",
  activityTypeFilter: "all",
  activityWindowFilter: "all",
  view: DEFAULT_VIEW,
  requestedProposalId: null as string | null,
  authChecked: false,
  authUnreachable: false,
};

function computeProposalReviewPreview(
  baseState: BlueprintState,
  proposal: ProposalRecord,
  selectedOpIds: string[],
  catalog: Record<string, CatalogBrickManifest>,
): {
  canvasVisualDiff: CanvasVisualDiffState;
} {
  const normBase = normalizeBlueprintState(baseState as Parameters<typeof normalizeBlueprintState>[0]);
  if (selectedOpIds.length === 0) {
    const emptyDiff = computeSemanticDiff(normBase, normBase);
    return {
      canvasVisualDiff: {
        fromRev: proposal.baseRev,
        toRev: proposal.baseRev,
        diff: emptyDiff,
        fromState: baseState,
        toState: baseState,
      },
    };
  }
  const catalogLike = toBlueprintCatalog(catalog);
  const evalRes = evaluateProposalSelection(normBase, proposal.ops, selectedOpIds, catalogLike);
  if (evalRes.ok) {
    return {
      canvasVisualDiff: {
        fromRev: proposal.baseRev,
        toRev: proposal.baseRev,
        diff: evalRes.diff,
        fromState: baseState,
        toState: evalRes.state as unknown as BlueprintState,
      },
    };
  }

  // A choice the blueprint refuses (the Inbox's accept says why): the canvas shows the whole suggestion instead
  const fullRes = evaluateProposalSelection(normBase, proposal.ops, undefined, catalogLike);
  const toState = fullRes.ok ? (fullRes.state as unknown as BlueprintState) : baseState;
  const diff = fullRes.ok
    ? fullRes.diff
    : (proposal.diff ?? computeSemanticDiff(normBase, normalizeBlueprintState(toState as Parameters<typeof normalizeBlueprintState>[0])));
  return {
    canvasVisualDiff: {
      fromRev: proposal.baseRev,
      toRev: proposal.baseRev,
      diff,
      fromState: baseState,
      toState,
    },
  };
}

/** Story 7.8: asks the router (through the bridge in navigation.ts) for the URL of what the store now shows. */
/** The same thing selected: the same kind and id (and workflow, for a step, when both name one). */
function sameSelectedThing(a: StudioSelection | null, b: StudioSelection | null): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && a.id === b.id && (!a.workflowId || !b.workflowId || a.workflowId === b.workflowId);
}

function navigate(options?: StudioNavigateOptions): void {
  navigateStudio(useStudioStore.getState(), options);
}

/**
 * Opens the review the URL names (`?proposal=`) once both the project's state and its proposals are loaded: the
 * review's diff is computed against that state. It opens on the page the URL names.
 */
function openRequestedProposal(): void {
  const state = useStudioStore.getState();
  const requested = state.requestedProposalId;
  if (!requested || requested === state.activeProposalId || !state.activeProjectId) return;
  if (state.proposalsProject !== state.activeProjectId) return;
  if (!state.proposals.some((p) => p.proposalId === requested && p.status === "pending")) {
    // Not a pending proposal of this project (unknown, or already accepted or rejected): the param goes, with a replace,
    // so it does not ride along on every later URL.
    useStudioStore.setState({ requestedProposalId: null });
    navigate({ replace: true });
    return;
  }
  if (state.projectState?.project !== state.activeProjectId) return;
  state.startProposalReview(requested, state.activeNav, { replace: true });
}

/**
 * Story 9.8 review: a replay is read-only for real, not only in the UI. While the URL names a replayed run (loading,
 * failed or shown) or a replayed run is on the canvas, no change to the blueprint is sent: the canvas, undo and redo all stop here.
 */
export function replayLocked(state: Pick<StudioState, "view" | "activeReplayRun">): boolean {
  return Boolean(state.view.replayRun || state.activeReplayRun);
}

/** What makes the Workflows canvas read-only now, if anything: a replay, or a compare or suggested-change preview. */
export type CanvasLock = "replay" | "compare" | "proposal";

/**
 * Story 9.9 (owner decision 2026-12-08, the deferred 9.1 review item): comparing versions and previewing a suggested
 * change are read-only like a replay, in the store and not only in the UI. Bricks and Data draw the compared state too,
 * so the lock holds on every page while a compare or a preview is open; the shell's strip says so, with Exit.
 */
export function canvasLock(state: Pick<StudioState, "view" | "activeReplayRun" | "canvasVisualDiff" | "activeProposalId">): CanvasLock | null {
  if (replayLocked(state)) return "replay";
  if (state.activeProposalId) return "proposal";
  if (state.canvasVisualDiff) return "compare";
  return null;
}

/** The sentence a refused change shows for a canvas lock. */
export function canvasLockReason(lock: CanvasLock): string {
  return lock === "replay" ? REPLAY_COPY.readOnly : lock === "proposal" ? COMPARE_COPY.proposalReadOnly : COMPARE_COPY.readOnly;
}

/** Story 9.8: the environment runs are read in: the page's, with Sandbox runs read from Preview. */
function runsEnvironment(view: StudioView): "preview" | "production" {
  return view.environment === "production" ? "production" : "preview";
}

/**
 * Story 9.8: loads the run the URL's `run=` names and shows it on the canvas, read-only. The URL is the source: an answer
 * for a run the URL no longer names is dropped. Once it lands, the path is corrected to the run's workflow and the
 * selected step (the URL's step when it is one of the run's workflow, else `targetNodeId`, the failed step, the last step
 * that ran, the first step), with a replace. A run that cannot be loaded leaves `replayProblem`, never a made-up run.
 */
async function loadRunReplay(
  runId: string,
  targetNodeId: string | null,
  keepUrlStep = true,
): Promise<{ ok: true; detail: ActiveRunReplayState } | { ok: false; error: string; code?: string }> {
  const epoch = sessionOf();
  const state = useStudioStore.getState();
  const project = state.activeProjectId ?? state.projectState?.project;
  if (!project) return { ok: false, error: "No active project selected" };
  const env = runsEnvironment(state.view);
  const key = replayKey(env, runId);
  const stillWanted = () => {
    const now = useStudioStore.getState();
    return !ended(epoch) && now.activeProjectId === project && now.view.replayRun === runId && runsEnvironment(now.view) === env;
  };
  useStudioStore.setState({ replayLoading: key, replayProblem: null });
  try {
    const detail: RunReplayDetailResponse = await fetchProjectRunDetail(project, runId, env);
    if (!stillWanted()) return { ok: false, error: SIGNED_OUT };
    const now = useStudioStore.getState();
    const nodeMap: Record<string, NodeLiveTelemetryState> = {};
    for (const ev of detail.stepEvents ?? []) {
      nodeMap[ev.nodeId] = {
        runId: ev.runId,
        workflowId: ev.workflowId,
        revision: ev.revision,
        nodeId: ev.nodeId,
        status: ev.status,
        durationMs: ev.durationMs,
        retries: ev.retries ?? 0,
        inputPreview: ev.inputPreview,
        outputPreview: ev.outputPreview,
        errorStack: ev.errorStack ?? null,
        runStatus: detail.run.status,
        timestamp: ev.createdAt,
      };
    }
    const activeReplayRun: ActiveRunReplayState = {
      run: detail.run,
      stepEvents: detail.stepEvents ?? [],
      nodeMap,
      currentRevision: detail.currentRevision ?? now.currentRevision,
      historicalRevision: detail.historicalRevision ?? detail.run.revision,
      isHistoricalRevision: detail.isHistoricalRevision ?? detail.run.revision !== now.currentRevision,
      historicalState: detail.historicalState ?? now.projectState ?? createEmptyBlueprint(project),
      historicalWorkflow: detail.historicalWorkflow,
      key,
    };
    const workflowId = detail.run.workflowId;
    const steps = detail.historicalWorkflow?.nodes ?? [];
    const urlStep =
      keepUrlStep && now.selection?.kind === "node" && now.selection.workflowId === workflowId && steps.some((n) => n.id === now.selection?.id)
        ? now.selection.id
        : null;
    const stepId = urlStep ?? targetNodeId ?? detail.run.failedNodeId ?? detail.stepEvents?.[detail.stepEvents.length - 1]?.nodeId ?? steps[0]?.id ?? null;
    useStudioStore.setState({
      activeReplayRun,
      replayLoading: null,
      activeWorkflowId: workflowId,
      selection: stepId ? { kind: "node", id: stepId, workflowId } : { kind: "workflow", id: workflowId },
      liveAnnouncement: `Replaying run ${runId} at r${detail.run.revision}`,
    });
    navigate({ replace: true });
    return { ok: true, detail: activeReplayRun };
  } catch (err) {
    if (!stillWanted()) return { ok: false, error: SIGNED_OUT };
    const code = err instanceof StudioApiError ? err.code : null;
    const message = err instanceof Error ? err.message : String(err);
    useStudioStore.setState({ replayLoading: null, activeReplayRun: null, replayProblem: { runId, key, code, message } });
    return { ok: false, error: message, ...(code ? { code } : {}) };
  }
}

/** What a project switch clears: the open review and the page's view belong to the project they were opened on. */
const PROJECT_SCOPED_RESET = {
  view: DEFAULT_VIEW,
  canvasAlert: null as { text: string; details?: string } | null,
  runHistoryDrawerOpen: false,
  proposals: [] as ProposalRecord[],
  proposalsProject: null as string | null,
  activeProposalId: null as string | null,
  requestedProposalId: null as string | null,
  inboxReview: null as { proposalId: string; returning: boolean; inboxEntry: number | null } | null,
  selectedProposalOpIds: [] as string[],
  canvasVisualDiff: null,
  // Story 9.7: test results and samples belong to the project they were made in (workflow ids repeat across projects).
  stepTestResults: {} as Record<string, TestStepResponse>,
  lastTestRunByWorkflow: {} as Record<string, WorkflowRunApiResponse>,
  testPayloadByWorkflow: {} as Record<string, string>,
  testRunSettingsByWorkflow: {} as Record<string, Record<string, string>>,
  // Story 9.8: a replayed run is the project's it came from.
  activeReplayRun: null as ActiveRunReplayState | null,
  replayLoading: null as string | null,
  replayProblem: null as { runId: string; key: string; code: string | null; message: string } | null,
} satisfies Partial<StudioState>;

/**
 * What a switch to another project clears besides PROJECT_SCOPED_RESET: the last project's blueprint, its revision and
 * its history. Kept, the revision showed on the next project until its own load landed (env-chip read r10 on a project
 * at r3), live catch-up frames were applied over the old blueprint, and a commit was based on the wrong revision. The
 * revision starts from the project list's summary, as setProjects does on first load.
 */
function projectSwitchReset(state: Pick<StudioState, "projects" | "projectState">, projectId: string | null): Partial<StudioState> {
  const summary = projectId ? state.projects.find((p) => p.project === projectId) : undefined;
  return {
    ...PROJECT_SCOPED_RESET,
    currentRevision: typeof summary?.revision === "number" ? summary.revision : 0,
    revisions: [],
    ...(state.projectState && state.projectState.project !== projectId ? { projectState: null } : {}),
  };
}

/** The session an action starts in; `ended(epoch)` is true once it has ended (a sign-out), so its answer is dropped. */
const sessionOf = () => useStudioStore.getState().sessionEpoch;
const ended = (epoch: number) => sessionOf() !== epoch;

/** Story 14.29: a run was refused because the workflow changed: the page loads what the server has, so its steps are listed anew. */
async function loadChangedProject(project: string): Promise<void> {
  const [detail, revisions] = await Promise.all([fetchProjectDetail(project).catch(() => null), fetchProjectRevisions(project).catch(() => null)]);
  const store = useStudioStore.getState();
  // A live change that arrived meanwhile is newer: it stays.
  if (!detail?.state || store.activeProjectId !== project || (store.projectState && detail.revision < store.currentRevision)) return;
  store.setProjectData({
    project: detail.project,
    revision: detail.revision,
    state: detail.state,
    readiness: detail.readiness,
    ...(revisions ? { revisions } : {}),
  });
}

/** The loads of a project's state under way, each with the newest revision a live change announced meanwhile. */
const projectLoads = new Map<string, number>();
/** Loads in a row that bring nothing newer before the page waits for the next change; and how long one may take. */
const LOADS_WITHOUT_PROGRESS = 3;
const LOAD_TIMEOUT_MS = 20_000;

/** Waits for a load, but not for ever: one that never answers must not keep later changes from being loaded. */
async function inTime(load: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([load, new Promise<void>((resolve) => (timer = setTimeout(resolve, LOAD_TIMEOUT_MS)))]);
  clearTimeout(timer);
}

/**
 * Story 14.33: runs a load of the project's state. Live changes the page could not apply meanwhile do not start loads of their
 * own: when the state that came is older than one of them, or none came, it is loaded again.
 */
export async function trackProjectLoad(project: string, load: () => Promise<void>, announced = 0): Promise<void> {
  if (projectLoads.has(project)) return load();
  projectLoads.set(project, announced);
  try {
    let idle = 0;
    let shown = useStudioStore.getState().currentRevision;
    for (let next = load; ; next = () => loadChangedProject(project)) {
      await inTime(next());
      const { activeProjectId, projectState, currentRevision } = useStudioStore.getState();
      const newest = projectLoads.get(project)!;
      if (activeProjectId !== project || newest === 0 || (projectState && currentRevision >= newest)) return;
      idle = currentRevision > shown ? 0 : idle + 1;
      if (idle >= LOADS_WITHOUT_PROGRESS) return;
      shown = currentRevision;
    }
  } finally {
    projectLoads.delete(project);
  }
}

/** A live change that does not build on what the page shows: the page takes the server's state instead. */
function loadAfterChange(project: string, revision: number): void {
  const announced = projectLoads.get(project);
  if (announced === undefined) void trackProjectLoad(project, () => loadChangedProject(project), revision);
  else projectLoads.set(project, Math.max(announced, revision));
}

type Shown = Pick<StudioState, "currentRevision" | "projectState" | "readiness">;

/** What the page shows after its own save: the save's answer, or what it has when a newer change was applied meanwhile. */
const newerOf = (prev: StudioState, saved: Shown): Shown =>
  prev.projectState && saved.currentRevision < prev.currentRevision
    ? { currentRevision: prev.currentRevision, projectState: prev.projectState, readiness: prev.readiness }
    : saved;

export const useStudioStore = create<StudioState>((set, get) => ({
  ...BASE_STATE,
  sessionEpoch: 0,

  applyRoute: (route) => {
    const state = get();
    const patch: Partial<StudioState> = {};
    if (route.org && route.org !== state.activeOrgId) patch.activeOrgId = route.org;
    const projectChanged = route.project !== undefined && route.project !== state.activeProjectId;
    if (projectChanged) {
      Object.assign(patch, projectSwitchReset(state, route.project ?? null));
      patch.activeProjectId = route.project ?? null;
      if (state.selection) patch.selection = null;
    }
    if (!route.nav) {
      if (Object.keys(patch).length > 0) set(patch);
      return;
    }
    if (route.nav !== state.activeNav) patch.activeNav = route.nav;
    const currentSelection = projectChanged ? null : state.selection;
    if (route.selection) {
      if (!sameSelection(currentSelection, route.selection)) {
        patch.selection = route.selection;
      }
      const workflowId = route.selection.kind === "workflow" ? route.selection.id : route.selection.kind === "node" ? route.selection.workflowId : undefined;
      if (workflowId && workflowId !== state.activeWorkflowId) patch.activeWorkflowId = workflowId;
    } else if (projectChanged || isPageSelection(route.nav, currentSelection)) {
      if (state.selection) patch.selection = null;
    }
    const currentView = projectChanged ? DEFAULT_VIEW : state.view;
    const view = viewFromSearch(route.nav, route.search, currentView, route.item);
    if (!sameView(view, state.view)) patch.view = view;
    if (route.nav === "workflows") {
      const drawerOpen = route.search.drawer === "runs";
      if (drawerOpen !== state.runHistoryDrawerOpen) patch.runHistoryDrawerOpen = drawerOpen;
    }
    // Story 9.8: the replayed run is the Workflows page's `run=`; without it (or on another page) there is no replay.
    const replayRun = route.nav === "workflows" ? view.replayRun : "";
    if (route.nav !== "workflows" && view.replayRun) patch.view = { ...view, replayRun: "" };
    // Keyed on the run and the environment: the environment chip changing loads the run again from that environment.
    const wanted = replayRun ? replayKey(runsEnvironment(view), replayRun) : null;
    const replayShown = projectChanged ? null : (state.activeReplayRun?.key ?? null);
    const replayPending = projectChanged ? null : state.replayLoading;
    const replayFailed = projectChanged ? null : (state.replayProblem?.key ?? null);
    const loadReplay = wanted !== null && wanted !== replayShown && wanted !== replayPending && wanted !== replayFailed;
    if (!replayRun && (state.activeReplayRun || state.replayLoading || state.replayProblem)) {
      Object.assign(patch, { activeReplayRun: null, replayLoading: null, replayProblem: null });
    }
    // The run shown stays until the next one lands (moving through the runs list does not flash an empty canvas).
    const proposal = route.search.proposal ?? null;
    const activeProposalId = projectChanged ? null : state.activeProposalId;
    const requestedProposalId = projectChanged ? null : state.requestedProposalId;
    if (proposal !== activeProposalId) {
      if (proposal !== requestedProposalId) patch.requestedProposalId = proposal;
      if (activeProposalId && !proposal) {
        Object.assign(patch, { activeProposalId: null, selectedProposalOpIds: [], canvasVisualDiff: null });
      }
    } else if (requestedProposalId !== null) {
      patch.requestedProposalId = null;
    }
    if (Object.keys(patch).length > 0) set(patch);
    // A proposal the URL names opens as soon as it is known; opened from the URL, it keeps the page the URL names.
    if (proposal) openRequestedProposal();
    if (loadReplay) void loadRunReplay(replayRun, null);
  },

  setView: (patch, options) => {
    set((state) => ({ view: { ...state.view, ...patch } }));
    navigate(options);
  },

  setAuthChecked: (authChecked) => set({ authChecked }),

  setAuthUnreachable: (authUnreachable) => set({ authUnreachable }),

  setAuth: (user, orgs, activeOrgId) =>
    set((state) => {
      const nextOrgs = orgs ?? state.orgs;
      const nextOrgId = activeOrgId !== undefined ? activeOrgId : (state.activeOrgId ?? nextOrgs[0]?.id ?? null);
      const nextPresence: PresenceMember[] = user
        ? [{ id: user.id, label: user.name || user.email, kind: "human" }, ...state.presence.filter((p) => p.kind === "agent")]
        : [];
      return {
        user,
        orgs: nextOrgs,
        activeOrgId: nextOrgId,
        presence: nextPresence.length > 0 ? nextPresence : state.presence,
      };
    }),

  signOut: () => {
    // Story 7.9: the old session's socket and request signals go with it; what the browser says stays true.
    connection.reset();
    set((state) => ({
      ...BASE_STATE,
      authChecked: true,
      sessionEpoch: state.sessionEpoch + 1,
    }));
  },

  selectOrg: (orgId) => {
    set((state) => {
      const orgProjects = state.projects.filter((p) => p.orgId === orgId);
      const nextProjectId = orgProjects[0]?.project ?? null;
      return {
        ...(nextProjectId !== state.activeProjectId ? projectSwitchReset(state, nextProjectId) : {}),
        activeOrgId: orgId,
        activeProjectId: nextProjectId,
        // An org with no project opens its org-level page.
        ...(nextProjectId ? {} : { activeNav: "connected" as StudioNavTab }),
      };
    });
    navigate();
  },

  setProjects: (projects, activeProjectId) =>
    set((state) => {
      const nextActiveProjectId = activeProjectId !== undefined ? activeProjectId : (state.activeProjectId ?? projects[0]?.project ?? null);
      const matched = projects.find((p) => p.project === nextActiveProjectId);
      return {
        projects,
        activeProjectId: nextActiveProjectId,
        ...(matched && typeof matched.revision === "number" && !state.projectState ? { currentRevision: matched.revision } : {}),
      };
    }),

  selectProject: (projectId) => {
    set((state) => ({
      ...(projectId !== state.activeProjectId ? projectSwitchReset(state, projectId) : {}),
      activeProjectId: projectId,
      selection: null,
      // The connected page and the project list are the org's; a project opens on its own page.
      ...(state.activeNav === "connected" || state.activeNav === "projects" ? { activeNav: "overview" as StudioNavTab } : {}),
    }));
    navigate();
  },

  setProjectData: ({ project, revision, state: blueprintState, readiness, revisions }) => {
    set((prev) => {
      const computedReadiness = readiness ?? computeStudioReadiness(blueprintState, prev.catalog);
      const nextWorkflowId =
        prev.activeWorkflowId && blueprintState.workflows.some((w) => w.id === prev.activeWorkflowId)
          ? prev.activeWorkflowId
          : (blueprintState.workflows[0]?.id ?? null);
      return {
        activeProjectId: project,
        currentRevision: revision ?? prev.currentRevision,
        projectState: blueprintState,
        readiness: computedReadiness,
        revisions: revisions ?? prev.revisions,
        activeWorkflowId: nextWorkflowId,
        secrets: reconcileSecretsWithBlueprint(prev.secrets, blueprintState),
      };
    });
    openRequestedProposal();
  },

  setRevisions: (revisions) => set({ revisions }),

  setActiveNav: (activeNav) => {
    const guard = get().leaveGuard;
    if (guard && activeNav !== get().activeNav && guard(() => get().setActiveNav(activeNav))) return;
    set({ activeNav });
    navigate();
  },

  selectItem: (selection, navigateTo, options) => {
    const guard = get().leaveGuard;
    if (guard && navigateTo && navigateTo !== get().activeNav && guard(() => get().selectItem(selection, navigateTo, options))) return;
    set((state) => ({
      selection,
      // Story 8.8 review fix 4: a field highlighted by a Fix belongs to what was selected then; another selection clears it.
      ...(sameSelectedThing(state.selection, selection) ? {} : { highlightedInspectorField: null }),
      activeNav: navigateTo ?? state.activeNav,
      activeWorkflowId:
        selection?.kind === "workflow" ? selection.id : selection?.kind === "node" && selection.workflowId ? selection.workflowId : state.activeWorkflowId,
    }));
    navigate(options);
  },

  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),

  setBackendMapOutlineMode: (backendMapOutlineMode) => set({ backendMapOutlineMode }),

  setActiveWorkflowId: (activeWorkflowId) => set({ activeWorkflowId }),

  setWorkflowOutlineMode: (workflowOutlineMode) => set({ workflowOutlineMode }),

  setWorkflowNodeSearch: (workflowNodeSearch) => set({ workflowNodeSearch }),

  setFollowAi: (followAi) => set({ followAi }),

  setLiveAnnouncement: (liveAnnouncement) => set({ liveAnnouncement }),

  setLedgerAuthorFilter: (ledgerAuthorFilter) => set({ ledgerAuthorFilter }),

  setDiffComparison: (diffComparison) => set({ diffComparison }),

  setMutationError: (mutationError) => set({ mutationError }),
  setCanvasAlert: (canvasAlert) => set({ canvasAlert }),

  setSecrets: (secrets) =>
    set((prev) => ({
      secrets: reconcileSecretsWithBlueprint(secrets, prev.projectState),
    })),

  setIssuesDrawerOpen: (issuesDrawerOpen) => set({ issuesDrawerOpen }),

  toggleIssuesDrawer: () => set((state) => ({ issuesDrawerOpen: !state.issuesDrawerOpen })),

  setHighlightedInspectorField: (highlightedInspectorField) => set({ highlightedInspectorField }),

  jumpToValidationIssue: (issue, options) => {
    set((state) => ({
      issuesDrawerOpen: false,
      activeNav: issue.nav,
      activeWorkflowId: issue.workflowId ?? state.activeWorkflowId,
      selection: issue.selection,
      // Story 10.7: a table's problem is fixed on its Fields tab, where the highlighted field is shown.
      view: issue.nav === "data" ? { ...state.view, dataTab: "fields" } : state.view,
      highlightedInspectorField: issue.fieldKey ?? null,
      workflowNodeSearch: issue.nodeId ?? "",
      liveAnnouncement: PIN_ANNOUNCEMENTS.jumped(readinessCopy(issue.code, subjectOfIssue(issue, state.projectState), { withDetails: false }).sentence),
    }));
    if (options?.navigate !== false) navigate();
  },

  setDirtyTarget: (dirtyTarget) => set({ dirtyTarget }),

  setLeaveGuard: (leaveGuard) => set({ leaveGuard }),

  setUsePinnedData: (enabled) => set({ usePinnedData: enabled }),

  loadWorkflowPins: async (workflowId) => {
    const epoch = sessionOf();
    const state = get();
    const project = state.activeProjectId ?? state.projectState?.project ?? "my-saas-app";
    try {
      const res = await fetchWorkflowPins(project, workflowId);
      if (ended(epoch)) return {};
      const pins = res.pinnedOutputs ?? {};
      set((prev) => {
        const nextFlat = { ...prev.pinnedStepOutputs };
        for (const [nId, rec] of Object.entries(pins)) {
          nextFlat[nId] = typeof rec.output === "object" && rec.output !== null ? (rec.output as Record<string, unknown>) : { out: rec.output };
        }
        return {
          pinnedOutputsByWorkflow: {
            ...prev.pinnedOutputsByWorkflow,
            [workflowId]: pins,
          },
          pinnedStepOutputs: nextFlat,
        };
      });
      return pins;
    } catch {
      if (ended(epoch)) return {};
      return get().pinnedOutputsByWorkflow[workflowId] ?? {};
    }
  },

  pinNodeOutput: async (workflowId, nodeId, output, sourceRunId) => {
    const epoch = sessionOf();
    const state = get();
    const gate = can("run_tests", activeRoleOf(state));
    if (!gate.allowed) {
      return { ok: false, error: gate.reason ?? "" };
    }
    const project = state.activeProjectId ?? state.projectState?.project ?? "my-saas-app";
    const normalizedObj = typeof output === "object" && output !== null && !Array.isArray(output) ? (output as Record<string, unknown>) : { out: output };
    // What this step's pin was before: a refusal puts back only this entry, not a snapshot that would undo other pins.
    const hadFlat = Object.hasOwn(state.pinnedStepOutputs, nodeId);
    const flatBefore = state.pinnedStepOutputs[nodeId];
    const recordBefore = state.pinnedOutputsByWorkflow[workflowId]?.[nodeId];

    // Optimistically update local store immediately
    set((prev) => ({
      pinnedStepOutputs: {
        ...prev.pinnedStepOutputs,
        [nodeId]: normalizedObj,
      },
      pinnedOutputsByWorkflow: {
        ...prev.pinnedOutputsByWorkflow,
        [workflowId]: {
          ...prev.pinnedOutputsByWorkflow[workflowId],
          [nodeId]: {
            output: normalizedObj,
            ...(sourceRunId ? { sourceRunId } : {}),
            pinnedAt: new Date().toISOString(),
          },
        },
      },
      liveAnnouncement: PIN_ANNOUNCEMENTS.pinned(stepLabelOf(prev.projectState, workflowId, nodeId)),
    }));

    try {
      const res = await pinWorkflowNodeOutput(project, workflowId, nodeId, {
        output: normalizedObj,
        sourceRunId: sourceRunId ?? null,
      });
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      set((prev) => ({
        pinnedOutputsByWorkflow: {
          ...prev.pinnedOutputsByWorkflow,
          [workflowId]: res.pinnedOutputs ?? prev.pinnedOutputsByWorkflow[workflowId] ?? {},
        },
      }));
      return { ok: true };
    } catch (err) {
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      // Story 9.7: the pin wasn't saved (refused, such as a dry output's DRY_OUTPUT_NOT_PINNABLE, or not reached), so the
      // screen never says Pinned for it: this step's entry goes back to what it was.
      set((prev) => {
        const flat = { ...prev.pinnedStepOutputs };
        if (hadFlat && flatBefore !== undefined) flat[nodeId] = flatBefore;
        else delete flat[nodeId];
        const wfPins = { ...prev.pinnedOutputsByWorkflow[workflowId] };
        if (recordBefore) wfPins[nodeId] = recordBefore;
        else delete wfPins[nodeId];
        return {
          pinnedStepOutputs: flat,
          pinnedOutputsByWorkflow: { ...prev.pinnedOutputsByWorkflow, [workflowId]: wfPins },
          liveAnnouncement: PIN_ANNOUNCEMENTS.notPinned(stepLabelOf(prev.projectState, workflowId, nodeId)),
        };
      });
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg, ...(err instanceof StudioApiError ? { code: err.code } : {}) };
    }
  },

  unpinNodeOutput: async (workflowId, nodeId) => {
    const state = get();
    const gate = can("run_tests", activeRoleOf(state));
    if (!gate.allowed) {
      return { ok: false, error: gate.reason ?? "" };
    }
    const project = state.activeProjectId ?? state.projectState?.project ?? "my-saas-app";

    set((prev) => {
      const nextFlat = { ...prev.pinnedStepOutputs };
      delete nextFlat[nodeId];
      const nextWf = { ...prev.pinnedOutputsByWorkflow[workflowId] };
      delete nextWf[nodeId];
      return {
        pinnedStepOutputs: nextFlat,
        pinnedOutputsByWorkflow: {
          ...prev.pinnedOutputsByWorkflow,
          [workflowId]: nextWf,
        },
        liveAnnouncement: PIN_ANNOUNCEMENTS.unpinned(stepLabelOf(prev.projectState, workflowId, nodeId)),
      };
    });

    try {
      await unpinWorkflowNodeOutput(project, workflowId, nodeId);
      return { ok: true };
    } catch {
      return { ok: true };
    }
  },

  rerunFromNode: async (runId, fromNodeId, useCurrentDraftRev = true, connectionSteps = [], listedWorkflow) => {
    const epoch = sessionOf();
    const state = get();
    const gate = can("run_tests", activeRoleOf(state));
    if (!gate.allowed) {
      return { ok: false, error: gate.reason ?? "" };
    }
    // Story 9.8 review: reruns use preview; from a production view nothing is sent.
    if (state.view.environment === "production") {
      return { ok: false, error: REPLAY_COPY.rerunPreviewOnly };
    }
    const project = state.activeProjectId ?? state.projectState?.project ?? "my-saas-app";
    set({ isRunningWorkflow: true, mutationError: null });
    try {
      const response = await rerunWorkflowFromNode(project, runId, {
        fromNodeId,
        useCurrentDraftRev,
        // Story 9.8 review: a rerun runs the current draft, so it always runs in preview, never on production data.
        env: "preview",
        ...(connectionSteps.length > 0 ? { connectionSteps } : {}),
        ...(listedWorkflow ? { listedWorkflow } : {}),
      });
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      if (Array.isArray(response.stepEvents) && response.stepEvents.length > 0) {
        get().reconcileTelemetryEvents(response.stepEvents);
      }
      const newStatus = response.runStatus ?? response.status;

      set((prev) => {
        const nextReplayRun =
          prev.activeReplayRun && prev.activeReplayRun.run.runId === runId && newStatus === "succeeded"
            ? {
                ...prev.activeReplayRun,
                run: {
                  ...prev.activeReplayRun.run,
                  resolvedByRunId: response.runId,
                },
              }
            : prev.activeReplayRun;
        return {
          isRunningWorkflow: false,
          activeReplayRun: nextReplayRun,
          liveAnnouncement: newStatus === "succeeded" ? `Re-run from ${fromNodeId} succeeded (${response.runId}).` : `Re-run from ${fromNodeId} failed.`,
        };
      });
      return { ok: true, response };
    } catch (err) {
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      const msg = err instanceof Error ? err.message : String(err);
      set({ isRunningWorkflow: false, mutationError: msg });
      if (err instanceof StudioApiError && err.code === "WORKFLOW_CHANGED_SINCE_LISTED") await loadChangedProject(project);
      return { ok: false, error: msg, ...(err instanceof StudioApiError ? { code: err.code } : {}) };
    }
  },

  runTestStep: async (workflowId, nodeId, body) => {
    const epoch = sessionOf();
    const state = get();
    const gate = can("run_tests", activeRoleOf(state));
    if (!gate.allowed) {
      return { ok: false, error: gate.reason ?? "" };
    }
    const project = state.activeProjectId ?? state.projectState?.project ?? "my-saas-app";
    set({ isRunningTestStep: true, mutationError: null });
    try {
      // Story 9.7: earlier steps' outputs from this workflow only (its own step tests, then its pins), and never a dry
      // output: a step tested without sending was never sent, so it is not data.
      const upstreamSteps: Record<string, Record<string, unknown>> = {};
      for (const [stepId, value] of Object.entries(body.upstreamSteps ?? {})) {
        if (!isDryOutput(value)) upstreamSteps[stepId] = value;
      }
      const prefix = `${workflowId}:`;
      for (const [key, res] of Object.entries(state.stepTestResults)) {
        if (key.startsWith(prefix) && res.status === "succeeded" && !isDryOutput(res.output)) {
          upstreamSteps[key.slice(prefix.length)] = res.output;
        }
      }
      const wfPins = state.pinnedOutputsByWorkflow[workflowId] ?? {};
      for (const [pinnedNodeId, pinRec] of Object.entries(wfPins)) {
        if (isDryOutput(pinRec.output)) continue;
        upstreamSteps[pinnedNodeId] =
          typeof pinRec.output === "object" && pinRec.output !== null ? (pinRec.output as Record<string, unknown>) : { out: pinRec.output };
      }

      const result = await runNodeTestStep(project, workflowId, nodeId, {
        ...body,
        ...(state.activeOrgId ? { orgId: state.activeOrgId } : {}),
        upstreamSteps,
      });
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      // The project changed while the test ran: its result belongs to the other project.
      if (get().activeProjectId !== state.activeProjectId) {
        set({ isRunningTestStep: false });
        return { ok: true, result };
      }

      set((prev) => ({
        isRunningTestStep: false,
        stepTestResults: {
          ...prev.stepTestResults,
          [`${workflowId}:${nodeId}`]: result,
          [nodeId]: result,
        },
        liveAnnouncement:
          result.status === "succeeded"
            ? `Test step ${nodeId} succeeded in ${result.durationMs}ms.`
            : `Test step ${nodeId} failed: ${result.error?.message ?? "error"}.`,
      }));
      return { ok: true, result };
    } catch (err) {
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      const msg = err instanceof Error ? err.message : String(err);
      set({ isRunningTestStep: false, mutationError: msg });
      return { ok: false, error: msg, ...(err instanceof StudioApiError ? { code: err.code } : {}) };
    }
  },

  applyIncomingTelemetryFrame: (frame) =>
    set((prev) => {
      const wfMap = { ...prev.nodeTelemetryByWorkflow[frame.workflowId] };
      const existing = wfMap[frame.nodeId];
      // If a newer run started on this workflow, clear stale nodes from the previous run
      const prevRunId = prev.activeRunIdByWorkflow[frame.workflowId];
      const baseWfMap = prevRunId && prevRunId !== frame.runId && !frame.runId.startsWith("rehearsal:") ? {} : wfMap;

      const nextNodeState: NodeLiveTelemetryState = {
        runId: frame.runId,
        workflowId: frame.workflowId,
        revision: frame.rev,
        nodeId: frame.nodeId,
        status: frame.status,
        durationMs: frame.durationMs,
        retries: frame.retries ?? 0,
        inputPreview: frame.inputPreview ?? existing?.inputPreview ?? "{}",
        outputPreview: frame.outputPreview ?? existing?.outputPreview ?? "{}",
        errorStack: frame.errorStack ?? null,
        ...(frame.runStatus ? { runStatus: frame.runStatus } : {}),
        timestamp: frame.timestamp,
      };

      const nextWfMap = {
        ...baseWfMap,
        [frame.nodeId]: nextNodeState,
      };

      const nextCursor = typeof frame.cursor === "number" && frame.cursor > prev.lastTelemetryCursor ? frame.cursor : prev.lastTelemetryCursor;

      return {
        nodeTelemetryByWorkflow: {
          ...prev.nodeTelemetryByWorkflow,
          [frame.workflowId]: nextWfMap,
        },
        activeRunIdByWorkflow: {
          ...prev.activeRunIdByWorkflow,
          [frame.workflowId]: frame.runId,
        },
        lastTelemetryCursor: nextCursor,
        liveAnnouncement: `Step ${frame.nodeId} ${frame.status}`,
      };
    }),

  reconcileTelemetryEvents: (events) =>
    set((prev) => {
      if (!Array.isArray(events) || events.length === 0) return prev;
      const nextByWf = { ...prev.nodeTelemetryByWorkflow };
      const nextActiveRun = { ...prev.activeRunIdByWorkflow };
      let maxCursor = prev.lastTelemetryCursor;

      for (const ev of events) {
        if (typeof ev.cursor === "number" && ev.cursor > maxCursor) {
          maxCursor = ev.cursor;
        }
        const wfMap = { ...nextByWf[ev.workflowId] };
        wfMap[ev.nodeId] = {
          runId: ev.runId,
          workflowId: ev.workflowId,
          revision: ev.revision,
          nodeId: ev.nodeId,
          status: ev.status,
          durationMs: ev.durationMs,
          retries: ev.retries ?? 0,
          inputPreview: ev.inputPreview,
          outputPreview: ev.outputPreview,
          errorStack: ev.errorStack ?? null,
          timestamp: ev.createdAt,
        };
        nextByWf[ev.workflowId] = wfMap;
        nextActiveRun[ev.workflowId] = ev.runId;
      }

      return {
        nodeTelemetryByWorkflow: nextByWf,
        activeRunIdByWorkflow: nextActiveRun,
        lastTelemetryCursor: maxCursor,
      };
    }),

  clearWorkflowTelemetry: (workflowId) =>
    set((prev) => {
      const nextByWf = { ...prev.nodeTelemetryByWorkflow };
      delete nextByWf[workflowId];
      return {
        nodeTelemetryByWorkflow: nextByWf,
      };
    }),

  setPrefersReducedMotion: (reduced) => set({ prefersReducedMotion: reduced }),

  setWorkflowDrawer: (tab) => {
    set((state) => ({
      runHistoryDrawerOpen: tab !== null,
      ...(tab ? { view: { ...state.view, drawerTab: tab } } : {}),
    }));
    navigate();
  },

  startRunReplay: async (runId, env, targetNodeId, options) => {
    const state = get();
    // A run from another page (the wallet ledger, a log entry) opens the Workflows page in that run's environment.
    const environment = env && env !== runsEnvironment(state.view) ? env : null;
    const nextView = { ...state.view, replayRun: runId, ...(environment ? { environment } : {}) };
    set({
      activeNav: "workflows",
      view: nextView,
      // Marked as loading before the URL changes, so the route does not start a second load of the same run.
      replayLoading: replayKey(runsEnvironment(nextView), runId),
      replayProblem: null,
    });
    navigate(options);
    // A run picked now opens on its own failed step, not on the step the last replay had selected.
    return loadRunReplay(runId, targetNodeId ?? null, false);
  },

  exitRunReplay: () => {
    set((state) => ({
      activeReplayRun: null,
      replayLoading: null,
      replayProblem: null,
      view: { ...state.view, replayRun: "" },
      liveAnnouncement: "Left the replay",
    }));
    navigate();
  },

  // Story 11.8: Monitor's Logs tab, filtered to the run, in the run's environment (a push; Back returns to the replay).
  openRunInMonitor: (run) => {
    set((state) => ({
      activeNav: "monitor",
      activeReplayRun: null,
      replayLoading: null,
      replayProblem: null,
      view: {
        ...state.view,
        environment: runsEnvironment(state.view),
        replayRun: "",
        monitorTab: "logs",
        monitorLogs: { ...DEFAULT_LOGS_FILTERS, workflowId: run.workflowId ?? "", runId: run.runId },
      },
    }));
    navigate();
  },

  executeWorkflowTestRun: async (workflowId, body = {}) => {
    const epoch = sessionOf();
    const state = get();
    const project = state.activeProjectId ?? state.projectState?.project;
    if (!project) {
      return { ok: false, error: "No active project selected" };
    }
    const wf = (state.projectState?.workflows ?? []).find((w) => w.id === workflowId);
    const settingsAtStart: Record<string, string> = Object.fromEntries((wf?.nodes ?? []).map((n) => [n.id, JSON.stringify(n.data ?? {})]));
    const nowIso = new Date().toISOString();
    const optimisticRunId = `run_optimistic_${Date.now()}`;
    // Story 11.25: what the canvas showed before, so a request that fails takes the queued state back.
    const telemetryBefore = state.nodeTelemetryByWorkflow[workflowId];
    const activeRunBefore = state.activeRunIdByWorkflow[workflowId];

    // Immediately mark workflow nodes as queued while the run starts
    if (wf && wf.nodes.length > 0) {
      const queuedMap: Record<string, NodeLiveTelemetryState> = {};
      for (const n of wf.nodes) {
        queuedMap[n.id] = {
          runId: optimisticRunId,
          workflowId,
          revision: state.currentRevision,
          nodeId: n.id,
          status: "queued",
          durationMs: 0,
          retries: 0,
          inputPreview: "{}",
          outputPreview: "{}",
          errorStack: null,
          runStatus: "queued",
          timestamp: nowIso,
        };
      }
      set((prev) => ({
        isRunningWorkflow: true,
        mutationError: null,
        nodeTelemetryByWorkflow: {
          ...prev.nodeTelemetryByWorkflow,
          [workflowId]: queuedMap,
        },
        activeRunIdByWorkflow: {
          ...prev.activeRunIdByWorkflow,
          [workflowId]: optimisticRunId,
        },
        liveAnnouncement: `Started workflow run on ${workflowId}`,
      }));
    } else {
      set({ isRunningWorkflow: true, mutationError: null });
    }

    try {
      const effectiveBody: TriggerWorkflowRunInput = {
        ...body,
        ...(body.usePinnedOutputs === undefined && state.usePinnedData ? { usePinnedOutputs: true } : {}),
      };
      const response = await triggerWorkflowRun(project, workflowId, effectiveBody);
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      // Reconcile all returned stepEvents in order so store is guaranteed up-to-date even before/without WS
      if (Array.isArray(response.stepEvents) && response.stepEvents.length > 0) {
        get().reconcileTelemetryEvents(response.stepEvents);
      }
      // Story 9.7: a test run is the newest result for each of its steps, so their older step tests give way to it.
      const isTest = response.mode === "test" || effectiveBody.mode === "test";
      const stepIds = new Set((wf?.nodes ?? []).map((n) => n.id));
      const sentForReal = response.sentForReal?.length ?? 0;
      if (isTest && get().activeProjectId !== state.activeProjectId) {
        set({ isRunningWorkflow: false });
        return { ok: true, response };
      }
      set((prev) => ({
        isRunningWorkflow: false,
        ...(isTest
          ? {
              lastTestRunByWorkflow: { ...prev.lastTestRunByWorkflow, [workflowId]: response },
              testRunSettingsByWorkflow: { ...prev.testRunSettingsByWorkflow, [workflowId]: settingsAtStart },
              stepTestResults: Object.fromEntries(
                Object.entries(prev.stepTestResults).filter(([key]) => {
                  const [wfId, nodeId] = key.includes(":") ? key.split(":", 2) : [workflowId, key];
                  return !(wfId === workflowId && stepIds.has(nodeId ?? ""));
                }),
              ),
            }
          : {}),
        liveAnnouncement:
          `Workflow ${workflowId} run ${response.runStatus ?? response.status} in ${Math.round(response.durationMs)}ms` +
          (isTest && sentForReal > 0 ? `. ${sentForReal === 1 ? "1 step was" : `${sentForReal} steps were`} sent for real.` : ""),
      }));
      return { ok: true, response };
    } catch (err) {
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      const msg = err instanceof Error ? err.message : String(err);
      // Story 11.25: the run never started, so its queued steps and "Started workflow run" are taken back (unless a
      // newer run already replaced them).
      set((prev) => {
        if (prev.activeRunIdByWorkflow[workflowId] !== optimisticRunId) return { isRunningWorkflow: false, mutationError: msg };
        const nodeTelemetryByWorkflow = { ...prev.nodeTelemetryByWorkflow };
        const activeRunIdByWorkflow = { ...prev.activeRunIdByWorkflow };
        if (telemetryBefore === undefined) delete nodeTelemetryByWorkflow[workflowId];
        else nodeTelemetryByWorkflow[workflowId] = telemetryBefore;
        if (activeRunBefore === undefined) delete activeRunIdByWorkflow[workflowId];
        else activeRunIdByWorkflow[workflowId] = activeRunBefore;
        return {
          isRunningWorkflow: false,
          mutationError: msg,
          nodeTelemetryByWorkflow,
          activeRunIdByWorkflow,
          liveAnnouncement: `Workflow run on ${workflowId} didn't start`,
        };
      });
      if (err instanceof StudioApiError && err.code === "WORKFLOW_CHANGED_SINCE_LISTED") await loadChangedProject(project);
      return { ok: false, error: msg, ...(err instanceof StudioApiError ? { code: err.code } : {}) };
    }
  },

  setTestPayload: (workflowId, text) => set((prev) => ({ testPayloadByWorkflow: { ...prev.testPayloadByWorkflow, [workflowId]: text } })),

  resolvePendingConflict: async (resolution, fieldChoices) => {
    const epoch = sessionOf();
    const current = get();
    const conflict = current.pendingConflict;
    if (!conflict) {
      return { ok: true };
    }

    if (resolution === "ai") {
      set((prev) => ({
        pendingConflict: null,
        dirtyTarget: null,
        projectState: conflict.aiState,
        currentRevision: Math.max(prev.currentRevision, conflict.conflictingRevision),
        readiness: computeStudioReadiness(conflict.aiState, prev.catalog),
        secrets: reconcileSecretsWithBlueprint(prev.secrets, conflict.aiState),
        liveAnnouncement: `Resolved conflict on ${conflict.targetId}: accepted AI changes`,
      }));
      return { ok: true };
    }

    let resolvedData: Record<string, unknown> = { ...conflict.mineData };
    let resolvedLabel: string | undefined = conflict.mineLabel;

    if (resolution === "merged" && fieldChoices) {
      const merged: Record<string, unknown> = {};
      const allKeys = new Set([...Object.keys(conflict.mineData), ...Object.keys(conflict.aiData)]);
      for (const k of allKeys) {
        if (k === "__label__") continue;
        const choice = fieldChoices[k] ?? "mine";
        const val = choice === "ai" ? conflict.aiData[k] : conflict.mineData[k];
        if (val !== undefined) {
          merged[k] = val;
        }
      }
      resolvedData = merged;
      if (fieldChoices.__label__ === "ai") {
        resolvedLabel = conflict.aiLabel;
      }
    }

    const stamp = Date.now();
    let op: Record<string, unknown>;
    if (conflict.targetKind === "node") {
      const wfId = conflict.workflowId ?? current.activeWorkflowId ?? current.projectState?.workflows[0]?.id ?? "main-wf";
      op = {
        opId: `resolve-conflict-node-${conflict.targetId}-${stamp}`,
        type: "update_node",
        workflowId: wfId,
        nodeId: conflict.targetId,
        patch: {
          ...(resolvedLabel !== undefined ? { label: resolvedLabel } : {}),
          data: resolvedData,
        },
      };
    } else if (conflict.targetKind === "brick") {
      op = {
        opId: `resolve-conflict-brick-${conflict.targetId}-${stamp}`,
        type: "configure_brick",
        brickId: conflict.targetId,
        config: resolvedData,
      };
    } else {
      op = {
        opId: `resolve-conflict-entity-${conflict.targetId}-${stamp}`,
        type: "update_entity",
        entity: {
          name: conflict.targetId,
          workspaceScoped: true,
          fields: Array.isArray(resolvedData.fields) ? resolvedData.fields : [],
        },
      };
    }

    const summary =
      resolution === "mine"
        ? `Resolve conflict on ${conflict.targetId} (keep human changes)`
        : `Resolve conflict on ${conflict.targetId} (merged human + AI fields)`;

    // Clear dirtyTarget and pendingConflict before committing so WebSocket echo does not re-trigger conflict
    set({
      pendingConflict: null,
      dirtyTarget: null,
    });

    const res = await get().commitOps([op], summary);
    if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
    if (res.ok) {
      set({
        pendingConflict: null,
        dirtyTarget: null,
        liveAnnouncement: `Resolved conflict on ${conflict.targetId}`,
      });
      return { ok: true };
    }
    return { ok: false, error: res.error };
  },

  startCanvasVisualDiff: async (fromRev, toRev) => {
    const epoch = sessionOf();
    const current = get();
    const project = current.activeProjectId ?? current.projectState?.project ?? "my-saas-app";
    const lo = Math.min(fromRev, toRev);
    const hi = Math.max(fromRev, toRev);

    let fromState = reconstructBlueprintStateAtRevision(project, current.revisions, lo, current.projectState, current.currentRevision, current.catalog);
    let toState = reconstructBlueprintStateAtRevision(project, current.revisions, hi, current.projectState, current.currentRevision, current.catalog);

    try {
      const [fetchedFrom, fetchedTo] = await Promise.all([
        lo === current.currentRevision && current.projectState ? Promise.resolve({ state: current.projectState }) : fetchProjectRevisionState(project, lo),
        hi === current.currentRevision && current.projectState ? Promise.resolve({ state: current.projectState }) : fetchProjectRevisionState(project, hi),
      ]);
      fromState = fetchedFrom.state;
      toState = fetchedTo.state;
    } catch {
      // Deterministic local reconstruction already computed above
    }
    if (ended(epoch)) return;

    const diff = computeSemanticDiff(
      normalizeBlueprintState(fromState as Parameters<typeof normalizeBlueprintState>[0]),
      normalizeBlueprintState(toState as Parameters<typeof normalizeBlueprintState>[0]),
    );

    set((state) => ({
      canvasVisualDiff: {
        fromRev: lo,
        toRev: hi,
        diff,
        fromState,
        toState,
      },
      diffComparison: { fromRev: lo, toRev: hi },
      activeNav: "workflows",
      activeWorkflowId: state.activeWorkflowId ?? toState.workflows[0]?.id ?? fromState.workflows[0]?.id ?? null,
      liveAnnouncement: `Comparing revision r${lo} → r${hi} on Workflow Canvas`,
    }));
    navigate();
  },

  clearCanvasVisualDiff: () => {
    set({
      canvasVisualDiff: null,
      activeProposalId: null,
      selectedProposalOpIds: [],
      liveAnnouncement: "Exited Canvas Visual Diff mode",
    });
    navigate();
  },

  loadProjectProposals: async (status) => {
    const epoch = sessionOf();
    const current = get();
    const project = current.activeProjectId ?? current.projectState?.project;
    if (!project) return [];
    const seqAtStart = proposalFrameSeq;
    const list = await fetchProjectProposals(project, status);
    if (ended(epoch)) return [];
    // A slow answer for a project the user has since left must not replace the current project's proposals.
    const now = get();
    if ((now.activeProjectId ?? now.projectState?.project) !== project) return list;
    // A live proposal frame arrived while this request was in flight: its answer may predate the frame, so ask again
    // rather than drop the proposal the frame added.
    if (proposalFrameSeq !== seqAtStart) return get().loadProjectProposals(status);
    set({ proposals: list, proposalsProject: project });

    // A review the URL names (`?proposal=`, so it survives a reload) opens; an id that is not a pending proposal of
    // this project is dropped from the URL.
    openRequestedProposal();
    return list;
  },

  startProposalReview: (proposalId, navigateTo, options) => {
    const state = get();
    const proposal = state.proposals.find((p) => p.proposalId === proposalId);
    if (!proposal) return;
    const project = state.activeProjectId ?? state.projectState?.project ?? proposal.project;
    const baseState = state.projectState ?? createEmptyBlueprint(project);

    let initialOpIds = proposal.ops.map((op) => op.opId);
    if (typeof window !== "undefined") {
      try {
        // The op choices of a review in progress are a draft, kept for this tab (not navigation).
        const savedOpsRaw = window.sessionStorage.getItem(`studio:proposalOps:${project}:${proposalId}`);
        if (savedOpsRaw) {
          const parsed = JSON.parse(savedOpsRaw) as unknown;
          if (Array.isArray(parsed) && parsed.every((id) => typeof id === "string")) {
            const validIds = parsed.filter((id) => proposal.ops.some((o) => o.opId === id));
            if (validIds.length > 0) {
              initialOpIds = validIds;
            }
          }
        }
      } catch {
        // Ignore storage errors
      }
    }

    const { canvasVisualDiff } = computeProposalReviewPreview(baseState, proposal, initialOpIds, state.catalog);

    const wfDiff = canvasVisualDiff.diff.workflows;
    const hasWorkflowChanges = wfDiff.added.length > 0 || wfDiff.updated.length > 0 || wfDiff.removed.length > 0;
    const hasBrickChanges =
      canvasVisualDiff.diff.bricks.added.length > 0 || canvasVisualDiff.diff.bricks.updated.length > 0 || canvasVisualDiff.diff.bricks.removed.length > 0;
    const hasEntityChanges =
      canvasVisualDiff.diff.entities.added.length > 0 || canvasVisualDiff.diff.entities.updated.length > 0 || canvasVisualDiff.diff.entities.removed.length > 0;

    const targetNav: StudioNavTab = navigateTo ?? (hasWorkflowChanges ? "workflows" : hasBrickChanges ? "bricks" : hasEntityChanges ? "data" : state.activeNav);

    const affectedWfId =
      wfDiff.updated[0]?.id ?? wfDiff.added[0]?.id ?? wfDiff.removed[0]?.id ?? state.activeWorkflowId ?? canvasVisualDiff.toState.workflows[0]?.id ?? null;

    const firstUpdatedNode = wfDiff.updated[0]?.nodesUpdated[0];
    const nextSelection: StudioSelection | null = firstUpdatedNode
      ? {
          kind: "node",
          id: firstUpdatedNode.id,
          workflowId: wfDiff.updated[0]?.id,
        }
      : state.selection;

    set({
      activeProposalId: proposalId,
      requestedProposalId: null,
      selectedProposalOpIds: initialOpIds,
      canvasVisualDiff,
      activeNav: targetNav,
      activeWorkflowId: affectedWfId,
      selection: nextSelection,
      liveAnnouncement: `Reviewing draft proposal ${proposalId}: ${proposal.summary}`,
    });
    navigate(options);
  },

  exitProposalReview: () => {
    set({
      activeProposalId: null,
      requestedProposalId: null,
      selectedProposalOpIds: [],
      canvasVisualDiff: null,
      inboxReview: null,
      liveAnnouncement: "Exited Proposal Review mode",
    });
    navigate();
  },

  // Called before Inbox pushes the canvas entry, so the current entry is the Inbox item's.
  openReviewFromInbox: (proposalId) => set({ inboxReview: { proposalId, returning: false, inboxEntry: studioHistoryIndex() } }),

  finishInboxReturn: () => set({ inboxReview: null }),

  returnToInbox: () => {
    const state = get();
    const proposalId = state.activeProposalId ?? state.requestedProposalId ?? "";
    const from = state.inboxReview;
    const here = studioHistoryIndex();
    const backToEntry = from !== null && from.proposalId === proposalId && from.inboxEntry !== null && here !== null && here === from.inboxEntry + 1;
    set({
      activeProposalId: null,
      requestedProposalId: null,
      selectedProposalOpIds: [],
      canvasVisualDiff: null,
      activeNav: "inbox",
      selection: null,
      view: { ...state.view, inboxItem: proposalId, inboxShow: "pending" },
      inboxReview: proposalId ? { proposalId, returning: true, inboxEntry: null } : null,
      liveAnnouncement: "Back in Inbox",
    });
    // The canvas entry sits right on the Inbox item's: go back to it (the router follows the popstate), so Back then
    // leaves the item. Anything else (more entries pushed on the canvas, a reload) replaces the canvas entry instead.
    if (backToEntry) studioHistoryBack();
    else navigate({ replace: true });
  },

  applyIncomingProposalFrame: (frame) => {
    proposalFrameSeq += 1;
    set((prev) => {
      const exists = prev.proposals.some((p) => p.proposalId === frame.proposal.proposalId);
      const nextProposals = exists
        ? prev.proposals.map((p) => (p.proposalId === frame.proposal.proposalId ? frame.proposal : p))
        : [frame.proposal, ...prev.proposals];

      const isActiveResolved = prev.activeProposalId === frame.proposal.proposalId && frame.proposal.status !== "pending";

      return {
        proposals: nextProposals,
        ...(isActiveResolved
          ? {
              activeProposalId: null,
              selectedProposalOpIds: [],
              canvasVisualDiff: null,
            }
          : {}),
        // Story 8.6: arrivals are announced once, in plain words, by the notification centre (src/notifications).
      };
    });
    void get().loadProjectActivity();
  },

  loadProjectActivity: async (overrideFilters) => {
    const epoch = sessionOf();
    const state = get();
    const project = state.activeProjectId ?? state.projectState?.project;
    if (!project) return [];
    const author = overrideFilters?.author ?? state.activityAuthorFilter;
    const type = overrideFilters?.type ?? state.activityTypeFilter;
    const windowFilter = overrideFilters?.window ?? state.activityWindowFilter;
    const res = await fetchProjectActivity(project, {
      author,
      type,
      window: windowFilter,
    });
    if (ended(epoch)) return [];
    set({ activityFeed: res.events });
    return res.events;
  },

  setActivityAuthorFilter: (author) => {
    set({ activityAuthorFilter: author });
    void get().loadProjectActivity({ author });
  },

  setActivityTypeFilter: (type) => {
    set({ activityTypeFilter: type });
    void get().loadProjectActivity({ type });
  },

  setActivityWindowFilter: (windowFilter) => {
    set({ activityWindowFilter: windowFilter });
    void get().loadProjectActivity({ window: windowFilter });
  },

  undoLastBatch: () =>
    oneAtATime(async () => {
      const epoch = sessionOf();
      const current = get();
      const project = current.activeProjectId ?? current.projectState?.project;
      if (!project) {
        return { ok: false, error: "No active project selected." };
      }
      const lock = canvasLock(current);
      if (lock) {
        const reason = canvasLockReason(lock);
        // On the Workflows page a refused keyboard change (Ctrl+Z, Ctrl+Y) says why in the page's alert.
        set({ mutationError: reason, ...(current.activeNav === "workflows" ? { canvasAlert: { text: reason } } : {}) });
        return { ok: false, error: reason };
      }

      let entry: UndoRedoEntry | undefined = current.undoStack[current.undoStack.length - 1];
      let remainingUndo = current.undoStack.slice(0, -1);

      if (!entry && current.revisions.length > 0 && current.currentRevision > 0) {
        const latestRev = current.revisions[0]!;
        const reconstructedInverse = reconstructRevisionInverseOps(
          project,
          current.revisions,
          latestRev.revision,
          current.projectState,
          current.currentRevision,
          current.catalog,
        );
        if (reconstructedInverse.length > 0) {
          entry = {
            ops: latestRev.ops ?? [],
            inverseOps: reconstructedInverse,
            summary: latestRev.summary ?? `Revision r${latestRev.revision}`,
            revision: latestRev.revision,
          };
          remainingUndo = [];
        }
      }

      if (!entry || entry.inverseOps.length === 0) {
        return { ok: false, error: "Nothing to undo." };
      }
      // Story 14.5: turning a retired brick off can't be undone. Say so and step past it, so the edits before it still can.
      const gone = entry.inverseOps.find((op) => op.type === "enable_brick" && typeof op.brickId === "string" && retiredBrick(op.brickId));
      if (gone) {
        const brick = gone.brickId as string;
        const error = RETIRED_BRICK_COPY.undoRefused(brick, retiredBrick(brick)!.replacement);
        set({ mutationError: error, undoStack: remainingUndo });
        return { ok: false, error };
      }

      const stamp = Date.now();
      const inverseWithFreshOpIds = entry.inverseOps.map((op, idx) => ({
        ...op,
        opId: `undo-r${current.currentRevision}-${idx + 1}-${stamp}`,
      }));

      const res = await get().commitOps(inverseWithFreshOpIds, `Undo: ${entry.summary}`, {
        isUndoRedo: true,
        nextUndoStack: remainingUndo,
        nextRedoStack: [...current.redoStack, entry].slice(-MAX_UNDO_STACK_DEPTH),
      });
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      if (res.ok) {
        set({
          liveAnnouncement: `Undid: ${entry.summary}`,
        });
      }
      return res;
    }),

  redoLastBatch: () =>
    oneAtATime(async () => {
      const epoch = sessionOf();
      const current = get();
      const project = current.activeProjectId ?? current.projectState?.project;
      if (!project) {
        return { ok: false, error: "No active project selected." };
      }
      const lock = canvasLock(current);
      if (lock) {
        const reason = canvasLockReason(lock);
        // On the Workflows page a refused keyboard change (Ctrl+Z, Ctrl+Y) says why in the page's alert.
        set({ mutationError: reason, ...(current.activeNav === "workflows" ? { canvasAlert: { text: reason } } : {}) });
        return { ok: false, error: reason };
      }
      if (current.redoStack.length === 0) {
        return { ok: false, error: "Nothing to redo." };
      }

      const entry = current.redoStack[current.redoStack.length - 1]!;
      const remainingRedo = current.redoStack.slice(0, -1);
      const stamp = Date.now();
      const opsWithFreshOpIds = entry.ops.map((op, idx) => ({
        ...op,
        opId: `redo-r${current.currentRevision}-${idx + 1}-${stamp}`,
      }));

      const res = await get().commitOps(opsWithFreshOpIds, `Redo: ${entry.summary}`, {
        isUndoRedo: true,
        nextRedoStack: remainingRedo,
        nextUndoStack: [...current.undoStack, entry].slice(-MAX_UNDO_STACK_DEPTH),
      });
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      if (res.ok) {
        set({
          liveAnnouncement: `Redid: ${entry.summary}`,
        });
      }
      return res;
    }),

  undoHistoricalRevision: async (targetRevision, mode = "inverse") => {
    const epoch = sessionOf();
    const current = get();
    const project = current.activeProjectId ?? current.projectState?.project;
    if (!project) {
      return { ok: false, error: "No active project selected." };
    }
    const lock = canvasLock(current);
    if (lock) {
      const reason = canvasLockReason(lock);
      // On the Workflows page a refused keyboard change (Ctrl+Z, Ctrl+Y) says why in the page's alert.
      set({ mutationError: reason, ...(current.activeNav === "workflows" ? { canvasAlert: { text: reason } } : {}) });
      return { ok: false, error: reason };
    }

    const rev = current.revisions.find((r) => r.revision === targetRevision);
    const revSummary = rev?.summary ?? `r${targetRevision}`;

    if (mode === "inverse") {
      const inverseOps = reconstructRevisionInverseOps(
        project,
        current.revisions,
        targetRevision,
        current.projectState,
        current.currentRevision,
        current.catalog,
      );
      if (inverseOps.length > 0) {
        const stamp = Date.now();
        const freshInverse = inverseOps.map((op, idx) => ({
          ...op,
          opId: `ledger-undo-r${targetRevision}-${idx + 1}-${stamp}`,
        }));
        const res = await get().commitOps(freshInverse, `Undo r${targetRevision}: ${revSummary}`);
        if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
        if (res.ok) {
          return res;
        }
      }
    }

    // Fallback or explicit revert-to-parent via POST /api/projects/:project/revert
    set({ isMutating: true, mutationError: null });
    try {
      const parentRev = Math.max(0, rev?.parentRevision ?? targetRevision - 1);
      const result = await revertProjectToRevision(project, parentRev);
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      set((prev) => {
        const nextReadiness = result.readiness ?? computeStudioReadiness(result.state, prev.catalog);
        const author: AuthorAttribution = prev.user ? { type: "human", id: prev.user.id } : { type: "human", id: "user" };
        const newRev: RevisionSummary = {
          revision: result.revision,
          parentRevision: result.parentRevision ?? Math.max(0, result.revision - 1),
          author,
          summary: `Revert to revision ${parentRev} (undo r${targetRevision})`,
          semanticHash: result.semanticHash ?? semanticHash(normalizeBlueprintState(result.state as Parameters<typeof normalizeBlueprintState>[0])),
          createdAt: new Date().toISOString(),
          ops: [],
        };
        const nextRevisions = [newRev, ...prev.revisions.filter((r) => r.revision !== newRev.revision)].sort((a, b) => b.revision - a.revision);
        const shown = newerOf(prev, { currentRevision: result.revision, projectState: result.state, readiness: nextReadiness });
        return {
          isMutating: false,
          mutationError: null,
          ...shown,
          revisions: nextRevisions,
          secrets: reconcileSecretsWithBlueprint(prev.secrets, shown.projectState),
          liveAnnouncement: `Reverted to revision r${parentRev} (new revision r${result.revision})`,
        };
      });
      return { ok: true, state: result.state, revision: result.revision };
    } catch (err) {
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      const msg = err instanceof Error ? err.message : "Failed to undo revision";
      set({ isMutating: false, mutationError: msg });
      return { ok: false, error: msg };
    }
  },

  loadProjectSecrets: async () => {
    const epoch = sessionOf();
    const current = get();
    const project = current.activeProjectId ?? current.projectState?.project;
    if (!project) return [];
    const fetched = await fetchProjectSecrets(project);
    if (ended(epoch)) return [];
    set((prev) => ({
      secrets: reconcileSecretsWithBlueprint(fetched, prev.projectState),
    }));
    return get().secrets;
  },

  upsertSecret: async (input) => {
    const epoch = sessionOf();
    const current = get();
    const project = current.activeProjectId ?? current.projectState?.project;
    if (!project) {
      const msg = "No active project selected.";
      set({ mutationError: msg });
      return { ok: false, error: msg };
    }
    set({ isMutating: true, mutationError: null });
    try {
      const result = await upsertProjectSecret(project, input);
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      set((prev) => {
        const nextProjectState = result.state ?? prev.projectState;
        const nextRevision = result.revision ?? prev.currentRevision;
        const nextReadiness = result.readiness ?? (nextProjectState ? computeStudioReadiness(nextProjectState, prev.catalog) : prev.readiness);

        const existingIdx = prev.secrets.findIndex((s) => s.ref === result.secret.ref);
        const rawList = [...prev.secrets];
        const nextEntry: StudioSecretMetadata = {
          ...result.secret,
          usedBy: result.secret.usedBy ?? [],
        };
        if (existingIdx >= 0) {
          rawList[existingIdx] = nextEntry;
        } else {
          rawList.push(nextEntry);
        }

        const shown = newerOf(prev, { currentRevision: nextRevision, projectState: nextProjectState, readiness: nextReadiness });
        return {
          isMutating: false,
          mutationError: null,
          ...shown,
          secrets: reconcileSecretsWithBlueprint(rawList, shown.projectState),
          liveAnnouncement: `Saved secret ${result.secret.ref}`,
        };
      });
      return { ok: true, secret: result.secret };
    } catch (err) {
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      const msg = err instanceof Error ? err.message : "Failed to save secret";
      const code = (err as { code?: unknown }).code;
      set({ isMutating: false, mutationError: msg });
      return { ok: false, error: msg, ...(typeof code === "string" ? { code } : {}) };
    }
  },

  removeSecret: async (ref, unbind = true) => {
    const epoch = sessionOf();
    const current = get();
    const project = current.activeProjectId ?? current.projectState?.project;
    if (!project) {
      const msg = "No active project selected.";
      set({ mutationError: msg });
      return { ok: false, error: msg };
    }
    set({ isMutating: true, mutationError: null });
    try {
      const result = await deleteProjectSecret(project, ref, unbind);
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      set((prev) => {
        const nextProjectState = result.state ?? prev.projectState;
        const nextRevision = result.revision ?? prev.currentRevision;
        const nextReadiness = result.readiness ?? (nextProjectState ? computeStudioReadiness(nextProjectState, prev.catalog) : prev.readiness);
        const remaining = prev.secrets.filter((s) => s.ref !== ref);
        const shown = newerOf(prev, { currentRevision: nextRevision, projectState: nextProjectState, readiness: nextReadiness });
        return {
          isMutating: false,
          mutationError: null,
          ...shown,
          secrets: reconcileSecretsWithBlueprint(remaining, shown.projectState),
          liveAnnouncement: `Deleted secret ${ref}`,
        };
      });
      return { ok: true };
    } catch (err) {
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      const msg = err instanceof Error ? err.message : "Failed to delete secret";
      set({ isMutating: false, mutationError: msg });
      return { ok: false, error: msg };
    }
  },

  commitOps: async (ops, summary, options) => {
    const epoch = sessionOf();
    const current = get();
    const project = current.activeProjectId ?? current.projectState?.project;
    if (!project) {
      const msg = "No active project selected.";
      set({ mutationError: msg });
      return { ok: false, error: msg };
    }
    const lock = canvasLock(current);
    if (lock) {
      const reason = canvasLockReason(lock);
      // On the Workflows page a refused keyboard change (Ctrl+Z, Ctrl+Y) says why in the page's alert.
      set({ mutationError: reason, ...(current.activeNav === "workflows" ? { canvasAlert: { text: reason } } : {}) });
      return { ok: false, error: reason };
    }

    const stamp = Date.now();
    const opsWithIds = ops.map((op, idx) => ({
      ...op,
      opId: typeof op.opId === "string" && op.opId.trim().length > 0 ? op.opId : `op-${stamp}-${idx + 1}`,
    }));

    const baseState = current.projectState ?? createEmptyBlueprint(project);
    const computedInverseOps = computeNewChangeInverseOps(baseState, opsWithIds, current.catalog);

    set({ isMutating: true, mutationError: null });
    try {
      const result = await commitProjectOps(project, {
        ops: opsWithIds,
        summary,
        ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
      });
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      set((prev) => {
        const nextReadiness = result.readiness ?? computeStudioReadiness(result.state, prev.catalog);
        const author: AuthorAttribution = prev.user ? { type: "human", id: prev.user.id } : { type: "human", id: "user" };
        const revSummary = summary ?? `Revision r${result.revision}`;
        const newRev: RevisionSummary = {
          revision: result.revision,
          parentRevision: result.parentRevision ?? Math.max(0, result.revision - 1),
          author,
          summary: revSummary,
          semanticHash: result.semanticHash ?? semanticHash(normalizeBlueprintState(result.state as Parameters<typeof normalizeBlueprintState>[0])),
          createdAt: new Date().toISOString(),
          ops,
          inverseOps: computedInverseOps,
        };
        const nextRevisions = [newRev, ...prev.revisions.filter((r) => r.revision !== newRev.revision)].sort((a, b) => b.revision - a.revision);

        const nextUndoStack = options?.nextUndoStack
          ? options.nextUndoStack
          : options?.isUndoRedo
            ? prev.undoStack
            : [
                ...prev.undoStack,
                {
                  ops,
                  inverseOps: computedInverseOps,
                  summary: revSummary,
                  revision: result.revision,
                },
              ].slice(-MAX_UNDO_STACK_DEPTH);
        const nextRedoStack = options?.nextRedoStack ? options.nextRedoStack : options?.isUndoRedo ? prev.redoStack : [];

        const shown = newerOf(prev, { currentRevision: result.revision, projectState: result.state, readiness: nextReadiness });
        return {
          isMutating: false,
          mutationError: null,
          ...shown,
          revisions: nextRevisions,
          undoStack: nextUndoStack,
          redoStack: nextRedoStack,
          dirtyTarget: null,
          secrets: reconcileSecretsWithBlueprint(prev.secrets, shown.projectState),
          liveAnnouncement: `Saved revision r${result.revision}: ${newRev.summary}`,
        };
      });
      return { ok: true, state: result.state, revision: result.revision };
    } catch (err) {
      if (ended(epoch)) return { ok: false, error: SIGNED_OUT };
      const commitErr = err as CommitOpsError;
      const msg = commitErr instanceof Error ? commitErr.message : "Failed to apply changes";

      if (commitErr?.status === 409 && commitErr.conflict && options?.onStale === "refresh") {
        const fresh = commitErr.conflict.currentState;
        set((prev) =>
          fresh
            ? {
                isMutating: false,
                mutationError: null,
                projectState: fresh,
                currentRevision: commitErr.conflict?.currentRevision ?? prev.currentRevision,
                readiness: computeStudioReadiness(fresh, prev.catalog),
                secrets: reconcileSecretsWithBlueprint(prev.secrets, fresh),
              }
            : { isMutating: false, mutationError: null },
        );
        return { ok: false, error: msg, stale: true, code: commitErr.code ?? "CONFLICT" };
      }

      if (commitErr?.status === 409 && commitErr.conflict) {
        const cDetail = commitErr.conflict;
        const aiState = cDetail.currentState ?? current.projectState ?? createEmptyBlueprint(project);
        const intervening = cDetail.interveningOps?.[cDetail.interveningOps.length - 1];
        const conflictingAuthor: AuthorAttribution = intervening?.author ?? {
          type: "agent",
          id: "claude-code",
          client: "claude-code",
        };
        const conflictingRevision = cDetail.currentRevision ?? current.currentRevision + 1;

        const firstOp = ops[0] ?? {};
        let targetKind: "brick" | "entity" | "node" = current.dirtyTarget?.kind ?? "node";
        let targetId = current.dirtyTarget?.id ?? "";
        let workflowId = current.dirtyTarget?.workflowId;
        let mineData: Record<string, unknown> = current.dirtyTarget?.draftData ?? {};
        let mineLabel = current.dirtyTarget?.draftLabel;

        if (!targetId) {
          if (firstOp.type === "update_node" && typeof firstOp.nodeId === "string") {
            targetKind = "node";
            targetId = firstOp.nodeId;
            workflowId = typeof firstOp.workflowId === "string" ? firstOp.workflowId : undefined;
            const patch = (firstOp.patch as Record<string, unknown> | undefined) ?? {};
            mineData = (patch.data as Record<string, unknown> | undefined) ?? {};
            mineLabel = typeof patch.label === "string" ? patch.label : undefined;
          } else if (firstOp.type === "configure_brick" && typeof firstOp.brickId === "string") {
            targetKind = "brick";
            targetId = firstOp.brickId;
            mineData = (firstOp.config as Record<string, unknown> | undefined) ?? {};
          } else if (firstOp.type === "update_entity") {
            const ent = firstOp.entity as { name?: string; fields?: unknown[] } | undefined;
            targetKind = "entity";
            targetId = ent?.name ?? "entity";
            mineData = { fields: ent?.fields ?? [] };
          }
        }

        let aiData: Record<string, unknown> = {};
        let aiLabel: string | undefined;
        if (targetKind === "node") {
          for (const wf of aiState.workflows) {
            const found = wf.nodes.find((n) => n.id === targetId);
            if (found) {
              aiData = { ...(found.data as Record<string, unknown> | undefined) };
              aiLabel = found.label;
              workflowId = workflowId ?? wf.id;
              break;
            }
          }
        } else if (targetKind === "brick") {
          const found = aiState.bricks.find((b) => b.id === targetId);
          aiData = { ...(found?.config as Record<string, unknown> | undefined) };
        } else {
          const found = aiState.entities.find((e) => e.name === targetId);
          aiData = { fields: found?.fields ?? [] };
        }

        set({
          isMutating: false,
          mutationError: msg,
          pendingConflict: {
            targetKind,
            targetId,
            workflowId,
            baseRevision: options?.baseRevision ?? current.dirtyTarget?.baseRevision ?? current.currentRevision,
            conflictingRevision,
            conflictingAuthor,
            summary: `Concurrent modification on ${targetId}`,
            mineData,
            mineLabel,
            aiData,
            aiLabel,
            aiState,
          },
        });
        return { ok: false, error: msg };
      }

      set({ isMutating: false, mutationError: msg });
      return { ok: false, error: msg, ...(commitErr?.code ? { code: commitErr.code } : {}) };
    }
  },

  applyIncomingRevision: (envelope) => {
    const before = get();
    const project = envelope.project ?? before.activeProjectId;
    if (project !== before.activeProjectId && before.activeProjectId) return;
    // Story 14.33: a change applies only to the revision it was made on, so the page never shows steps that are not the saved
    // ones. One the page has already is left out; for any other the page takes the server's state.
    if (before.projectState && envelope.revision <= before.currentRevision) return;
    const buildsOn = envelope.parentRevision ?? envelope.revision - 1;
    if (buildsOn !== before.currentRevision || (!before.projectState && buildsOn > 0)) {
      if (project) loadAfterChange(project, envelope.revision);
      return;
    }
    const expiresAt = Date.now() + 4_000;
    set((state) => {
      const baseState = state.projectState ?? createEmptyBlueprint(envelope.project ?? state.activeProjectId ?? "my-saas-app");
      const computedInverseOps = computeStudioInverseOps(baseState, envelope.ops ?? [], state.catalog);
      const nextProjectState = applyStudioOps(baseState, envelope.ops ?? [], state.catalog);
      const nextReadiness = envelope.readiness ?? computeStudioReadiness(nextProjectState, state.catalog);

      const newRev: RevisionSummary = {
        revision: envelope.revision,
        parentRevision: envelope.parentRevision ?? Math.max(0, envelope.revision - 1),
        author: envelope.author,
        summary: envelope.summary ?? `Revision r${envelope.revision}`,
        semanticHash: envelope.semanticHash ?? semanticHash(normalizeBlueprintState(nextProjectState as Parameters<typeof normalizeBlueprintState>[0])),
        createdAt: envelope.timestamp ?? new Date().toISOString(),
        ops: envelope.ops ?? [],
        inverseOps: computedInverseOps,
      };

      const nextRevisions = [newRev, ...state.revisions.filter((r) => r.revision !== newRev.revision)].sort((a, b) => b.revision - a.revision);

      const authorInfo = formatAuthorBadge(envelope.author);
      const targets = extractAffectedTargets(newRev);
      const nextHighlights: Record<string, HighlightInfo> = {
        ...state.highlightedTargets,
      };
      const highlightEntry: HighlightInfo = {
        author: envelope.author,
        isAgent: authorInfo.isAgent,
        revision: envelope.revision,
        expiresAt,
      };

      for (const target of targets) {
        nextHighlights[`${target.kind}:${target.id}`] = highlightEntry;
        nextHighlights[target.id] = highlightEntry;
      }

      // Check for same-object conflict when human has a dirtyTarget in the Inspector
      let nextPendingConflict = state.pendingConflict;
      if (state.dirtyTarget) {
        const matchingTarget = targets.find((t) => t.kind === state.dirtyTarget!.kind && t.id === state.dirtyTarget!.id);
        if (matchingTarget) {
          const dt = state.dirtyTarget;
          let aiData: Record<string, unknown> = {};
          let aiLabel: string | undefined;
          if (dt.kind === "node") {
            for (const wf of nextProjectState.workflows) {
              const found = wf.nodes.find((n) => n.id === dt.id);
              if (found) {
                aiData = { ...(found.data as Record<string, unknown> | undefined) };
                aiLabel = found.label;
                break;
              }
            }
          } else if (dt.kind === "brick") {
            const found = nextProjectState.bricks.find((b) => b.id === dt.id);
            aiData = { ...(found?.config as Record<string, unknown> | undefined) };
          } else if (dt.kind === "entity") {
            const found = nextProjectState.entities.find((e) => e.name === dt.id);
            aiData = { fields: found?.fields ?? [] };
          }

          nextPendingConflict = {
            targetKind: dt.kind,
            targetId: dt.id,
            workflowId: dt.workflowId ?? matchingTarget.workflowId,
            baseRevision: dt.baseRevision,
            conflictingRevision: envelope.revision,
            conflictingAuthor: envelope.author,
            summary: newRev.summary ?? undefined,
            mineData: dt.draftData,
            mineLabel: dt.draftLabel,
            aiData,
            aiLabel,
            aiState: nextProjectState,
          };
        }
      }

      let nextPresence = state.presence;
      if (authorInfo.isAgent) {
        const agentId = authorInfo.agentTag ?? envelope.author.id;
        if (!nextPresence.some((p) => p.id === agentId)) {
          nextPresence = [
            ...nextPresence,
            {
              id: agentId,
              label: authorInfo.displayName,
              kind: "agent",
              client: envelope.author.client,
            },
          ];
        }
      }

      const changeCount = (envelope.ops ?? []).length;
      const liveAnnouncement = `${authorInfo.displayName} made ${changeCount} ${
        changeCount === 1 ? "change" : "changes"
      } in revision r${envelope.revision}: ${newRev.summary}`;

      let nextNav = state.activeNav;
      let nextSelection = state.selection;
      let nextWorkflowId =
        state.activeWorkflowId && nextProjectState.workflows.some((w) => w.id === state.activeWorkflowId)
          ? state.activeWorkflowId
          : (nextProjectState.workflows[0]?.id ?? null);
      let nextNodeSearch = state.workflowNodeSearch;

      if (state.followAi && authorInfo.isAgent && targets.length > 0) {
        const primary = targets[targets.length - 1]!;
        if (primary.kind === "brick") {
          nextNav = "bricks";
          nextSelection = { kind: "brick", id: primary.id };
        } else if (primary.kind === "entity") {
          nextNav = "data";
          nextSelection = { kind: "entity", id: primary.id };
        } else if (primary.kind === "workflow") {
          nextNav = "workflows";
          nextWorkflowId = primary.id;
          nextSelection = { kind: "workflow", id: primary.id };
        } else if (primary.kind === "node") {
          nextNav = "workflows";
          if (primary.workflowId) {
            nextWorkflowId = primary.workflowId;
          }
          nextNodeSearch = primary.id;
          nextSelection = {
            kind: "node",
            id: primary.id,
            workflowId: primary.workflowId,
          };
        }
      }

      return {
        currentRevision: Math.max(state.currentRevision, envelope.revision),
        projectState: nextProjectState,
        readiness: nextReadiness,
        revisions: nextRevisions,
        highlightedTargets: nextHighlights,
        presence: nextPresence,
        liveAnnouncement,
        activeNav: nextNav,
        selection: nextSelection,
        activeWorkflowId: nextWorkflowId,
        workflowNodeSearch: nextNodeSearch,
        pendingConflict: nextPendingConflict,
      };
    });
    // Follow AI moves to what the agent changed: the URL follows with a replace (an automatic move, not a step to go
    // back through).
    const after = get();
    if (after.activeNav !== before.activeNav || after.selection !== before.selection) navigate({ replace: true });

    setTimeout(() => {
      const now = Date.now();
      set((state) => {
        const remaining: Record<string, HighlightInfo> = {};
        let changed = false;
        for (const [k, v] of Object.entries(state.highlightedTargets)) {
          if (v.expiresAt > now) {
            remaining[k] = v;
          } else {
            changed = true;
          }
        }
        return changed ? { highlightedTargets: remaining } : state;
      });
    }, 4_050);
  },

  applyIncomingCatchup: (revisions) => {
    const ordered = [...revisions].sort((a, b) => a.revision - b.revision);
    for (const rev of ordered) {
      get().applyIncomingRevision(rev);
    }
  },

  resetStore: (initial) => {
    connection.reset();
    set((state) => ({
      ...BASE_STATE,
      sessionEpoch: state.sessionEpoch + 1,
      ...initial,
      secrets: reconcileSecretsWithBlueprint(initial?.secrets ?? [], initial?.projectState ?? null),
      activeWorkflowId: initial?.activeWorkflowId ?? initial?.projectState?.workflows[0]?.id ?? null,
      readiness:
        initial?.readiness ?? (initial?.projectState ? computeStudioReadiness(initial.projectState, initial.catalog ?? DEFAULT_CATALOG) : initialReadiness),
    }));
  },
}));

// Story 7.9: the one place the sync status is computed. It follows the connection monitor (sync-status.ts) and the
// saves in flight: the store's own (`isMutating`, set while a commit or another change of the builder's is in flight)
// and those made outside it (import, retention settings, pins: trackSave in sync-status.ts).
function refreshSyncStatus(): void {
  const state = useStudioStore.getState();
  const next = syncStatusOf(connection.isOffline(), state.isMutating || pendingSaveCount() > 0);
  if (state.syncStatus !== next) useStudioStore.setState({ syncStatus: next });
}
connection.subscribe(refreshSyncStatus);
onPendingSavesChange(refreshSyncStatus);
useStudioStore.subscribe((state, prev) => {
  if (state.isMutating !== prev.isMutating || state.syncStatus !== prev.syncStatus) refreshSyncStatus();
});

export function getActiveOrg(state: Pick<StudioState, "orgs" | "activeOrgId">): StudioOrg | null {
  if (!state.activeOrgId) return state.orgs[0] ?? null;
  return state.orgs.find((o) => o.id === state.activeOrgId) ?? state.orgs[0] ?? null;
}
