// Story 11.14: the Connect an agent sheet on the Agents page. An owner chooses a name and scopes, sees what the agent may
// do without asking and what waits for them, and creates a token bound to the project (POST mcp-tokens). The token shows
// once, with a Claude Code command and an MCP configuration that carry it; it is kept nowhere else and goes when the
// sheet closes. The check waits for that token's agent-connected frame (another token's frame changes nothing), then
// shows the agent's name, and the notification ask shows; its button asks the browser once. A builder can't open it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApiError } from "../src/api.ts";
import type { AgentTokenSummary } from "../src/api.ts";
import { CONNECT_AGENT_COPY } from "../src/copy/agents.ts";
import { describeError } from "../src/copy/errors.ts";
import { applyAgentConnectedFrame } from "../src/data/agents.ts";
import { DEFAULT_VIEW, agentsSearchSchema, hrefForState, viewFromSearch } from "../src/navigation.ts";
import { forgetConnectionAsk } from "../src/notifications/connection-ask.tsx";
import { claudeCodeCommand, grantableScopes, mcpClientConfig, studioMcpUrl } from "../src/pages/agents/connect-commands.ts";
import { AgentsPage } from "../src/pages/agents/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioOrgRole } from "../src/types.ts";

const TOKEN = "px_mcp_test_secret_0123456789abcdef";
let list: AgentTokenSummary[] = [];
let calls: Array<{ method: string; path: string; body: unknown }> = [];
let issueAnswer: () => Response;
const fetchBefore = globalThis.fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function signIn(role: StudioOrgRole, connect = false) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [{ project: "acme", orgId: "org_1", revision: 3, semanticHash: "h", updatedAt: new Date().toISOString() }],
    activeProjectId: "acme",
    currentRevision: 3,
    activeNav: "agents",
    view: { ...DEFAULT_VIEW, agentsConnect: connect },
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    // StrictMode, as main.tsx renders: effects mount twice, and the issued token must still show.
    <StrictMode>
      <QueryClientProvider client={client}>
        <AgentsPage />
      </QueryClientProvider>
    </StrictMode>,
  );
  return client;
}

let requestPermission: ReturnType<typeof vi.fn>;
let clipboard: string[];

beforeEach(() => {
  list = [];
  calls = [];
  clipboard = [];
  forgetConnectionAsk();
  window.localStorage.clear();
  issueAnswer = () =>
    json({ token: TOKEN, id: "mcp_new", clientName: "Claude Code", projectId: "acme", scopes: ["read", "edit"], mcpToken: { id: "mcp_new" } }, 201);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: `${url.pathname}${url.search}`, body });
    if (method === "GET" && url.pathname === "/api/orgs/org_1/mcp-tokens") return json({ tokens: list });
    if (method === "POST" && url.pathname === "/api/orgs/org_1/mcp-tokens") return issueAnswer();
    return new Promise<Response>(() => {});
  }) as typeof fetch;
  requestPermission = vi.fn(async () => "granted" as NotificationPermission);
  const NotificationStub = Object.assign(function Notification() {}, { permission: "default" as NotificationPermission, requestPermission });
  Object.defineProperty(window, "Notification", { value: NotificationStub, configurable: true, writable: true });
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (text: string) => void clipboard.push(text) },
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
  Reflect.deleteProperty(window, "Notification");
});

const sheet = () => screen.getByTestId("connect-agent-sheet");
const frame = (id: string, name = "Claude Code", project = "acme") => ({
  type: "agent-connected" as const,
  project,
  id,
  name,
  invalidate: [["o", "org_1", "agents", project]],
});

async function issue() {
  fireEvent.click(await screen.findByTestId("connect-agent-issue"));
  await waitFor(() => expect(sheet().getAttribute("data-step")).toBe("waiting"));
}

describe("Connect an agent (story 11.14)", () => {
  it("opens from the page's button, issues a project token with the chosen scopes, and shows it once with the commands", async () => {
    signIn("owner");
    renderPage();
    fireEvent.click(await screen.findByTestId("agents-connect"));
    expect(useStudioStore.getState().view.agentsConnect).toBe(true);
    expect(sheet().getAttribute("data-step")).toBe("choose");
    // What it may do without asking, and what waits for you (PROPOSAL_REQUIRED and approval requests), from copy.
    expect(screen.getByTestId("connect-agent-can").textContent).toContain(CONNECT_AGENT_COPY.can[1]);
    expect(screen.getByTestId("connect-agent-cannot").textContent).toContain("always suggested changes");
    expect(screen.getByTestId("connect-agent-cannot").textContent).toContain("waits in Inbox for your approval");
    // Read and edit are on; deploy is added.
    const deploy = within(screen.getByTestId("connect-agent-scope-deploy")).getByRole("checkbox");
    expect(deploy.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(deploy);
    await issue();
    const post = calls.find((c) => c.method === "POST");
    expect(post).toEqual({
      method: "POST",
      path: "/api/orgs/org_1/mcp-tokens",
      body: { projectId: "acme", scopes: ["read", "edit", "deploy"], clientName: "Claude Code" },
    });
    // The token, and the commands that carry it.
    const url = studioMcpUrl(document.baseURI);
    expect(screen.getByRole("region", { name: CONNECT_AGENT_COPY.tokenLabel }).textContent).toBe(TOKEN);
    expect(screen.getByRole("region", { name: CONNECT_AGENT_COPY.claudeCodeLabel }).textContent).toBe(claudeCodeCommand(url, TOKEN));
    // (the block shows one line per span, so its text has no line breaks)
    expect(screen.getByRole("region", { name: CONNECT_AGENT_COPY.otherLabel }).textContent).toBe(mcpClientConfig(url, TOKEN).split("\n").join(""));
    fireEvent.click(screen.getByTestId("connect-agent-copy-claude-code"));
    await waitFor(() => expect(clipboard).toEqual([claudeCodeCommand(url, TOKEN)]));
    expect(screen.getByTestId("connect-agent-copied").textContent).toBe("Copied the Claude Code command.");
    // The list loads again after the token is created.
    expect(calls.filter((c) => c.method === "GET").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId("connect-agent-check").textContent).toContain(CONNECT_AGENT_COPY.waiting("Claude Code"));
  });

  it("turns connected only on its own token's frame, then shows the notification ask, which asks the browser once", async () => {
    signIn("owner", true);
    const client = renderPage();
    await issue();
    // Nothing asks on load or while waiting.
    expect(screen.queryByTestId("connection-notification-ask")).toBeNull();
    expect(requestPermission).not.toHaveBeenCalled();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    // Another token's frame (another agent connecting) refreshes the list but leaves this check waiting.
    act(() => applyAgentConnectedFrame(client, "acme", frame("mcp_other", "Cursor")));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["o", "org_1", "agents", "acme"] });
    expect(screen.getByTestId("connect-agent-check").getAttribute("data-connected")).toBe("false");

    // Its own frame: connected, with the agent's name, and the ask.
    act(() => applyAgentConnectedFrame(client, "acme", frame("mcp_new", "Claude Code")));
    await waitFor(() => expect(screen.getByTestId("connect-agent-check").getAttribute("data-connected")).toBe("true"));
    expect(sheet().getAttribute("data-step")).toBe("connected");
    expect(screen.getByTestId("connect-agent-check").textContent).toContain("Claude Code is connected.");
    expect(requestPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("connection-notification-allow"));
    await waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("connection-notification-ask")).toBeNull());
    // A second frame for it shows no second ask.
    act(() => applyAgentConnectedFrame(client, "acme", frame("mcp_new", "Claude Code")));
    expect(screen.queryByTestId("connection-notification-ask")).toBeNull();
    expect(requestPermission).toHaveBeenCalledTimes(1);
  });

  it("shows no ask when the browser already answered, or after Not now", async () => {
    (window.Notification as unknown as { permission: string }).permission = "granted";
    signIn("owner", true);
    const client = renderPage();
    await issue();
    act(() => applyAgentConnectedFrame(client, "acme", frame("mcp_new")));
    await waitFor(() => expect(screen.getByTestId("connect-agent-check").getAttribute("data-connected")).toBe("true"));
    expect(screen.queryByTestId("connection-notification-ask")).toBeNull();
    cleanup();

    (window.Notification as unknown as { permission: string }).permission = "default";
    signIn("owner", true);
    const second = renderPage();
    await issue();
    act(() => applyAgentConnectedFrame(second, "acme", frame("mcp_new")));
    fireEvent.click(await screen.findByTestId("connection-notification-decline"));
    expect(screen.queryByTestId("connection-notification-ask")).toBeNull();
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("also turns connected when the list shows the token used (a frame missed while the socket was down)", async () => {
    signIn("owner", true);
    const client = renderPage();
    await issue();
    list = [
      {
        id: "mcp_new",
        orgId: "org_1",
        clientName: "Claude Code",
        projectId: "acme",
        scopes: ["read", "edit"],
        userId: "usr_1",
        userName: "Asha",
        userRole: "owner",
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        revokedAt: null,
      },
    ];
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["o", "org_1", "agents", "acme"] });
    });
    await waitFor(() => expect(screen.getByTestId("connect-agent-check").getAttribute("data-connected")).toBe("true"));
  });

  it("keeps the token nowhere but the open sheet: not in the query cache or storage, and gone after closing", async () => {
    signIn("owner", true);
    const client = renderPage();
    await issue();
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(TOKEN);
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((m) => m.state.data),
      ),
    ).not.toContain(TOKEN);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(TOKEN);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(TOKEN);
    expect(JSON.stringify(useStudioStore.getState().view)).not.toContain(TOKEN);
    // Copied, so Done closes straight away.
    fireEvent.click(screen.getByTestId("connect-agent-copy-token"));
    await waitFor(() => expect(clipboard).toEqual([TOKEN]));
    fireEvent.click(screen.getByTestId("connect-agent-done"));
    await waitFor(() => expect(screen.queryByTestId("connect-agent-sheet")).toBeNull());
    expect(useStudioStore.getState().view.agentsConnect).toBe(false);
    expect(document.body.textContent).not.toContain(TOKEN);
    // Opened again, it starts over: no token.
    fireEvent.click(screen.getByTestId("agents-connect"));
    expect(sheet().getAttribute("data-step")).toBe("choose");
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("asks inline before closing when the token was never copied and the agent hasn't connected", async () => {
    const { closeUncopied } = CONNECT_AGENT_COPY;
    signIn("owner", true);
    const client = renderPage();
    await issue();
    // Done: the sheet's inline confirm, not a close; Keep it open goes back.
    fireEvent.click(screen.getByTestId("connect-agent-done"));
    const step = await screen.findByRole("group", { name: closeUncopied.title });
    expect(step.textContent).toContain(closeUncopied.consequence);
    expect(screen.getByTestId("connect-agent-sheet")).toBeDefined();
    fireEvent.click(within(step).getByRole("button", { name: closeUncopied.cancel }));
    await waitFor(() => expect(screen.queryByRole("group", { name: closeUncopied.title })).toBeNull());
    expect(useStudioStore.getState().view.agentsConnect).toBe(true);
    // Esc asks too; Close anyway closes.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    const again = await screen.findByRole("group", { name: closeUncopied.title });
    fireEvent.click(within(again).getByRole("button", { name: closeUncopied.confirm }));
    await waitFor(() => expect(screen.queryByTestId("connect-agent-sheet")).toBeNull());
    expect(useStudioStore.getState().view.agentsConnect).toBe(false);

    // Once the agent has connected, Done closes without asking (nothing was copied).
    fireEvent.click(screen.getByTestId("agents-connect"));
    await issue();
    act(() => applyAgentConnectedFrame(client, "acme", frame("mcp_new")));
    await waitFor(() => expect(screen.getByTestId("connect-agent-check").getAttribute("data-connected")).toBe("true"));
    fireEvent.click(screen.getByTestId("connect-agent-done"));
    await waitFor(() => expect(screen.queryByTestId("connect-agent-sheet")).toBeNull());
    expect(screen.queryByRole("group", { name: closeUncopied.title })).toBeNull();
  });

  it("asks the browser at most once in this browser, after a reload too", async () => {
    signIn("owner", true);
    const client = renderPage();
    await issue();
    act(() => applyAgentConnectedFrame(client, "acme", frame("mcp_new")));
    fireEvent.click(await screen.findByTestId("connection-notification-allow"));
    await waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(1));
    cleanup();
    // A reload: the page's memory is gone, the browser's storage isn't; the prompt was dismissed (still "default").
    forgetConnectionAsk();
    (window.Notification as unknown as { permission: string }).permission = "default";
    signIn("owner", true);
    const reloaded = renderPage();
    await issue();
    act(() => applyAgentConnectedFrame(reloaded, "acme", frame("mcp_new")));
    await waitFor(() => expect(screen.getByTestId("connect-agent-check").getAttribute("data-connected")).toBe("true"));
    expect(screen.queryByTestId("connection-notification-ask")).toBeNull();
    expect(requestPermission).toHaveBeenCalledTimes(1);
  });

  it("needs a name and a scope, and says a refusal in plain words", async () => {
    signIn("owner", true);
    renderPage();
    fireEvent.change(await screen.findByTestId("connect-agent-name"), { target: { value: "  " } });
    for (const scope of ["read", "edit"]) fireEvent.click(within(screen.getByTestId(`connect-agent-scope-${scope}`)).getByRole("checkbox"));
    fireEvent.click(screen.getByTestId("connect-agent-issue"));
    expect(await screen.findByText(CONNECT_AGENT_COPY.scopesRequired)).toBeDefined();
    expect(screen.getByText(CONNECT_AGENT_COPY.nameRequired)).toBeDefined();
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    fireEvent.change(screen.getByTestId("connect-agent-name"), { target: { value: "Cursor" } });
    fireEvent.click(within(screen.getByTestId("connect-agent-scope-read")).getByRole("checkbox"));
    issueAnswer = () => json({ error: { code: "FORBIDDEN_ROLE", message: "Only owner or admin can issue organization MCP tokens" } }, 403);
    fireEvent.click(screen.getByTestId("connect-agent-issue"));
    const alert = await screen.findByTestId("connect-agent-error");
    expect(alert.textContent).toContain(describeError(new StudioApiError(403, "FORBIDDEN_ROLE", "x")).text);
    expect(sheet().getAttribute("data-step")).toBe("choose");
  });

  it("is closed to a builder, even with connect=1 in the URL", async () => {
    signIn("builder", true);
    renderPage();
    expect(screen.queryByTestId("connect-agent-sheet")).toBeNull();
    const button = screen.getByTestId("agents-connect");
    expect(button.hasAttribute("disabled") || button.getAttribute("aria-disabled") === "true").toBe(true);
    expect(calls).toHaveLength(0);
    expect(grantableScopes("builder")).toEqual([]);
    expect(grantableScopes("admin")).toEqual(["read", "edit", "deploy", "connect"]);
  });
});

describe("Story 11.14: the frame and the URL", () => {
  it("refreshes only this project's Agents list, from the key the frame carries", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    applyAgentConnectedFrame(client, "acme", frame("mcp_x", "X", "other"));
    applyAgentConnectedFrame(client, "acme", { ...frame("mcp_x"), invalidate: [["o", "org_1", "agents", "other"]] });
    expect(invalidate).not.toHaveBeenCalled();
    applyAgentConnectedFrame(client, "acme", frame("mcp_x"));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["o", "org_1", "agents", "acme"] });
  });

  it("keeps the sheet in the URL as connect=1", () => {
    const view = viewFromSearch("agents", agentsSearchSchema.parse({ connect: "1" }), DEFAULT_VIEW);
    expect(view.agentsConnect).toBe(true);
    expect(viewFromSearch("agents", agentsSearchSchema.parse({ connect: "yes" }), DEFAULT_VIEW).agentsConnect).toBe(false);
    const href = hrefForState({
      activeOrgId: "org_1",
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeProjectId: "acme",
      activeNav: "agents",
      selection: null,
      activeWorkflowId: null,
      runHistoryDrawerOpen: false,
      activeProposalId: null,
      requestedProposalId: null,
      view: { ...DEFAULT_VIEW, agentsConnect: true },
    });
    expect(href).toBe("/p/acme/agents?connect=1");
  });
});
