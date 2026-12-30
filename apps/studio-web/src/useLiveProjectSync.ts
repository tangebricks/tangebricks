import { QueryClientContext } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useRef } from "react";
import { fetchProjectDetail, fetchProjectRevisions, fetchTelemetryEvents } from "./api.ts";
import { approvalsKey, invalidateApprovals } from "./data/approvals.ts";
import { invalidateProposals, proposalsKey } from "./data/proposals.ts";
import { ENVIRONMENTS_UPDATED_EVENT, invalidateEnvironmentsOnFrame } from "./data/environments.ts";
import { applySandboxDeployFrame, invalidateDeployStateOnUpdate, invalidateSandboxOnFrame } from "./data/sandbox.ts";
import { invalidateLogsOnFrame } from "./data/logs.ts";
import { applyAgentConnectedFrame } from "./data/agents.ts";
import type { AgentConnectedFrame } from "./data/agents.ts";
import { forgetSeenRuns, invalidateRunsOnFrame } from "./data/runs.ts";
import { invalidateTimelineOnFrame } from "./data/timeline.ts";
import type { StructuredLogEntryPayload } from "./api.ts";
import { trackProjectLoad, useStudioStore } from "./store.ts";
import { connection } from "./sync-status.ts";
import type { IncomingRevisionEnvelope, IncomingTelemetryFrame } from "./store.ts";
import type { ProposalRecord, ReadinessResult } from "./types.ts";

type WsFrame =
  | {
      type: "connected";
      project: string;
      currentRevision: number;
      semanticHash: string;
      readiness: ReadinessResult;
    }
  | ({
      type: "revision";
    } & IncomingRevisionEnvelope)
  | {
      type: "catchup";
      fromRevision: number;
      toRevision: number;
      revisions: IncomingRevisionEnvelope[];
    }
  | {
      type: "proposal";
      action: "created" | "accepted" | "partially_accepted" | "rejected";
      project: string;
      proposal: ProposalRecord;
    }
  | InboxFrame
  | IncomingTelemetryFrame
  | {
      type: "log";
      project: string;
      envName?: "preview" | "production";
      entry: StructuredLogEntryPayload;
    }
  | AgentConnectedFrame
  | {
      type: "pong";
    }
  | {
      type: "error";
      code: string;
      message: string;
    };

/**
 * Story 8.3 (AD-8): a suggested change or approval request was created, updated, decided or expired. Ids, the event, a
 * plain title and the risk level only; the hooks load the item itself.
 */
export interface InboxFrame {
  type: "inbox";
  project: string;
  kind: "proposal" | "approval";
  id: string;
  event: "created" | "updated" | "decided" | "expired";
  title?: string;
  risk?: "risky" | "normal";
  at: string;
}

/** Marks the react-query keys an `inbox` frame changes as stale: the proposals or the approvals of the project. */
export function applyInboxFrame(client: QueryClient | null | undefined, projectId: string, frame: InboxFrame): void {
  if (frame.project && frame.project !== projectId) return;
  if (frame.kind === "proposal") invalidateProposals(client, projectId);
  else if (frame.kind === "approval") invalidateApprovals(client, projectId);
}

/** The first connect's catch-up: marks the inbox keys stale, joining (never cancelling) a fetch already in flight. */
function catchUpInbox(client: QueryClient | null | undefined, projectId: string): void {
  if (!client || !projectId) return;
  for (const queryKey of [proposalsKey(projectId), approvalsKey(projectId)]) {
    void client.invalidateQueries({ queryKey }, { cancelRefetch: false });
  }
}

export interface LiveProjectSyncOptions {
  /** Load the project's proposals and activity with its state (default true). The routed Overview frame turns it off. */
  proposals?: boolean;
  /** Changing it reconnects and loads the project again (a retry after a failed load). */
  reloadKey?: number;
  /** Called after each HTTP load of the project: `ok` is false when its state could not be loaded. */
  onLoad?: (result: { ok: boolean }) => void;
}

export function useLiveProjectSync(enabled = true, options: LiveProjectSyncOptions = {}) {
  const user = useStudioStore((s) => s.user);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const loadProposals = options.proposals ?? true;
  const reloadKey = options.reloadKey ?? 0;
  const onLoadRef = useRef(options.onLoad);
  onLoadRef.current = options.onLoad;
  // Story 8.1 (AD-7): WebSocket frames invalidate the react-query keys they change. The unit tests render without a
  // query client, and get none.
  const queryClient = useContext(QueryClientContext) ?? null;
  const queryClientRef = useRef(queryClient);
  queryClientRef.current = queryClient;

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    useStudioStore.getState().setPrefersReducedMotion(Boolean(mql.matches));
    const onChange = (e: MediaQueryListEvent) => {
      useStudioStore.getState().setPrefersReducedMotion(Boolean(e.matches));
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);

  // Story 8.8 review fix 1: a promote, a move to your own Cloudflare account, a rollback or a sandbox deploy sends no deploy
  // frame; the shell's `studio:environments-updated` event that ends each one makes the deploy-state hooks load again.
  useEffect(() => {
    if (!activeProjectId || typeof window === "undefined") return;
    const onUpdated = () => invalidateDeployStateOnUpdate(queryClientRef.current, activeProjectId);
    window.addEventListener(ENVIRONMENTS_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(ENVIRONMENTS_UPDATED_EVENT, onUpdated);
  }, [activeProjectId]);

  useEffect(() => {
    if (!enabled || !user || !activeProjectId) return;
    if (typeof window === "undefined" || typeof WebSocket === "undefined") return;
    // Skip real WebSocket connections in synthetic benchmark mode or non-http environments
    if (
      (import.meta.env.DEV && window.location.search.includes("benchmark=200")) ||
      (!window.location.protocol.startsWith("http") && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1")
    ) {
      return;
    }

    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let wsRevisionSeen = -1;
    // Whether a socket of this session has connected before: only a later `connected` is a reconnect.
    let connectedBefore = false;

    const loadLatest = () =>
      Promise.all([fetchProjectDetail(activeProjectId).catch(() => null), fetchProjectRevisions(activeProjectId).catch(() => [])]).then(([detail, revs]) => {
        if (disposed) return;
        const store = useStudioStore.getState();
        if (store.activeProjectId !== activeProjectId) return;
        const loaded = Boolean(detail && detail.state && Array.isArray(detail.state.bricks));
        onLoadRef.current?.({ ok: loaded || useStudioStore.getState().projectState?.project === activeProjectId });
        if (detail && detail.state && Array.isArray(detail.state.bricks)) {
          // Story 14.33: never older than what the page shows. A change seen meanwhile that it lacks loads it again.
          if (!store.projectState || detail.revision >= store.currentRevision) {
            store.setProjectData({
              project: detail.project,
              revision: detail.revision,
              state: detail.state,
              readiness: detail.readiness,
              revisions: Array.isArray(revs) ? revs : undefined,
            });
          }
        } else if (Array.isArray(revs) && revs.length > 0 && wsRevisionSeen < 0) {
          store.setRevisions(revs);
        }
        if (loadProposals) {
          void store.loadProjectProposals();
          void store.loadProjectActivity();
        }
      });
    const syncLatestFromHttp = () => void trackProjectLoad(activeProjectId, loadLatest);

    // Fetch latest project state & revisions on mount / project switch if server is available
    syncLatestFromHttp();

    const connect = () => {
      if (disposed) return;
      const sinceRev = wsRevisionSeen >= 0 ? wsRevisionSeen : 0;
      const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${wsProto}//${window.location.host}/api/projects/${encodeURIComponent(activeProjectId)}/ws?sinceRevision=${sinceRev}`;

      try {
        ws = new WebSocket(wsUrl);
      } catch {
        return;
      }

      ws.addEventListener("open", () => {
        if (disposed) return;
        attempt = 0;
        connection.socketOpened();
        const cursor = useStudioStore.getState().lastTelemetryCursor;
        fetchTelemetryEvents(activeProjectId, { after: cursor })
          .then((page) => {
            if (!disposed && Array.isArray(page.events) && page.events.length > 0) {
              useStudioStore.getState().reconcileTelemetryEvents(page.events);
            }
          })
          .catch(() => {
            // Ignore cursor reconciliation errors when offline
          });
      });

      ws.addEventListener("message", (event) => {
        if (disposed) return;
        // Story 7.9: any frame proves the server is reachable and the socket is up.
        connection.frame();
        try {
          const frame = JSON.parse(String(event.data)) as WsFrame;
          // Story 8.7 (AD-7): revision and deploy frames make History load its timeline again.
          invalidateTimelineOnFrame(queryClientRef.current, activeProjectId, frame);
          // Story 8.8: deploy outcome frames make Overview load the environments and the sandbox again.
          invalidateEnvironmentsOnFrame(queryClientRef.current, activeProjectId, frame);
          invalidateSandboxOnFrame(queryClientRef.current, activeProjectId, frame);
          // Story 8.11: a sandbox deploy's frames are its progress in the sandbox entry (Try your app).
          applySandboxDeployFrame(queryClientRef.current, activeProjectId, frame);
          if (frame.type === "connected") {
            const reconnect = connectedBefore;
            connectedBefore = true;
            if (typeof frame.currentRevision === "number" && frame.currentRevision > useStudioStore.getState().currentRevision) {
              syncLatestFromHttp();
            }
            // A socket that came back may have missed inbox frames while it was down: refetch. On the first connect
            // of this session, an inbox event may have landed between the first load and the socket opening: refetch
            // too, but join a first load still in flight rather than cancel it (one GET then, two only when the
            // first load had already finished; story 8.3 review).
            if (reconnect) {
              invalidateProposals(queryClientRef.current, activeProjectId);
              invalidateApprovals(queryClientRef.current, activeProjectId);
            } else {
              catchUpInbox(queryClientRef.current, activeProjectId);
            }
          } else if (frame.type === "revision") {
            wsRevisionSeen = Math.max(wsRevisionSeen, frame.revision);
            useStudioStore.getState().applyIncomingRevision(frame);
          } else if (frame.type === "catchup" && Array.isArray(frame.revisions)) {
            for (const rev of frame.revisions) {
              wsRevisionSeen = Math.max(wsRevisionSeen, rev.revision);
            }
            useStudioStore.getState().applyIncomingCatchup(frame.revisions);
          } else if (frame.type === "proposal" && frame.proposal) {
            // The legacy store only (until stories 8.5 and 8.13): the hooks follow the `inbox` frame of the same write.
            useStudioStore.getState().applyIncomingProposalFrame(frame);
          } else if (frame.type === "inbox") {
            applyInboxFrame(queryClientRef.current, activeProjectId, frame);
          } else if (frame.type === "telemetry") {
            useStudioStore.getState().applyIncomingTelemetryFrame(frame);
            // Story 9.8 (AD-7): a run that starts or ends changes the runs drawer's list.
            invalidateRunsOnFrame(queryClientRef.current, activeProjectId, frame);
          } else if (frame.type === "agent-connected") {
            // Story 11.14 (story 11.24's frame): a token's first use; the Agents list loads again, and the Connect an
            // agent sheet waiting for that token hears its name.
            applyAgentConnectedFrame(queryClientRef.current, activeProjectId, frame);
          } else if (frame.type === "log" && frame.entry) {
            // Story 11.8 (AD-7): a new line marks Monitor's logs stale; no polling.
            invalidateLogsOnFrame(queryClientRef.current, activeProjectId, frame);
          }
        } catch {
          // Ignore malformed frames
        }
      });

      ws.addEventListener("close", () => {
        if (disposed) return;
        attempt += 1;
        // Story 7.9: the monitor says Offline if the socket stays down for OFFLINE_AFTER_MS (sync-status.ts).
        connection.socketClosed();
        const delayMs = Math.min(250 * 2 ** Math.min(attempt, 4), 2_000);
        reconnectTimer = setTimeout(connect, delayMs);
      });
    };

    connect();

    return () => {
      disposed = true;
      forgetSeenRuns(activeProjectId);
      connection.socketGone();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        try {
          ws.close();
        } catch {
          // Ignore close error
        }
      }
    };
  }, [enabled, user, activeProjectId, loadProposals, reloadKey]);
}
