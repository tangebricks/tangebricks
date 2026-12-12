// @vitest-environment jsdom
// Story 11.8 review fix: a log frame that lands while the logs are loading joins that load (no restart), and the logs load
// once more when it settles, so a line stored during the load shows. Driven through the project socket: a `log` frame
// reaches useLiveProjectSync, which calls invalidateLogsOnFrame.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLogs } from "../src/data/logs.ts";
import { DEFAULT_LOGS_FILTERS } from "../src/navigation.ts";
import { useStudioStore } from "../src/store.ts";
import { useLiveProjectSync } from "../src/useLiveProjectSync.ts";

const PROJECT = "acme";

const stored = (logId: string, seq: number) => ({
  seq,
  logId,
  ts: "2026-12-10T10:00:00.000Z",
  level: "info",
  message: `line ${logId}`,
  runId: null,
  workflowId: null,
  nodeId: null,
  brickId: null,
  workspaceId: null,
  fields: {},
  fieldsJson: "{}",
  errorStack: null,
});

class FakeSocket {
  static sockets: FakeSocket[] = [];
  url: string;
  listeners: Record<string, Array<(event?: unknown) => void>> = {};
  close = vi.fn();
  constructor(url: string) {
    this.url = url;
    FakeSocket.sockets.push(this);
  }
  addEventListener(type: string, listener: (event?: unknown) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  emit(data: unknown) {
    for (const listener of this.listeners.message ?? []) listener({ data: JSON.stringify(data) });
  }
}

function Lines() {
  useLiveProjectSync(true, { proposals: false });
  const logs = useLogs(PROJECT, "preview", DEFAULT_LOGS_FILTERS).data?.logs ?? [];
  return (
    <ul data-testid="lines">
      {logs.map((l) => (
        <li key={l.logId}>{l.logId}</li>
      ))}
    </ul>
  );
}

beforeEach(() => {
  FakeSocket.sockets = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
    activeOrgId: "org_1",
    activeProjectId: PROJECT,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a log frame during a logs load", () => {
  it("joins the load, then loads once more, so the line stored during the load shows", async () => {
    const server = { logs: [stored("l_1", 1)] };
    const releases: Array<() => void> = [];
    let loads = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(`/api/projects/${PROJECT}/environments/preview/logs`)) {
        loads += 1;
        // What the server lists is read when the load starts; the first load is held open.
        const listed = [...server.logs];
        if (loads === 1) await new Promise<void>((resolve) => releases.push(resolve));
        return new Response(JSON.stringify({ ok: true, after: 0, limit: 200, nextCursor: 0, hasMore: false, logs: listed }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Lines />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(releases).toHaveLength(1));
    const socket = FakeSocket.sockets[0]!;

    // A line is stored during the first load, and its frame lands (twice: a burst) before that load answers.
    server.logs = [stored("l_2", 2), stored("l_1", 1)];
    act(() => {
      socket.emit({ type: "log", project: PROJECT, envName: "preview", entry: { logId: "l_2" } });
      socket.emit({ type: "log", project: PROJECT, envName: "preview", entry: { logId: "l_2" } });
    });
    expect(loads).toBe(1);
    act(() => releases[0]!());

    await waitFor(() => expect(screen.getByTestId("lines").textContent).toBe("l_2l_1"));
    // The burst cost one load after the joined one.
    expect(loads).toBe(2);
  });
});
