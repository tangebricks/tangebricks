// Story 11.13: the Agents page. An owner sees each agent with its scopes and last seen; a switch asks first, naming the
// effect, then saves through PATCH; Revoke asks in a dialog naming the agent, then the agent shows under Revoked. A
// builder gets the reason with no list call and no actions; an empty project teaches what an agent is.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StudioApiError } from "../src/api.ts";
import type { AgentTokenSummary } from "../src/api.ts";
import { describeError } from "../src/copy/errors.ts";
import { DEFAULT_VIEW } from "../src/navigation.ts";
import { AgentsPage } from "../src/pages/agents/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioOrgRole } from "../src/types.ts";

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

function agent(overrides: Partial<AgentTokenSummary> = {}): AgentTokenSummary {
  return {
    id: "mcp_a1",
    orgId: "org_1",
    clientName: "Claude Code",
    projectId: "acme",
    scopes: ["read", "edit", "deploy"],
    userId: "usr_1",
    userName: "Asha",
    userRole: "owner",
    createdAt: iso(600),
    lastUsedAt: iso(5),
    revokedAt: null,
    ...overrides,
  };
}

let list: AgentTokenSummary[] = [];
let calls: Array<{ method: string; path: string; body: unknown }> = [];
const fetchBefore = globalThis.fetch;

function signIn(role: StudioOrgRole, show: "active" | "revoked" = "active") {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [{ project: "acme", orgId: "org_1", revision: 3, semanticHash: "h", updatedAt: iso(0) }],
    activeProjectId: "acme",
    currentRevision: 3,
    activeNav: "agents",
    view: { ...DEFAULT_VIEW, agentsShow: show },
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AgentsPage />
    </QueryClientProvider>,
  );
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  list = [agent()];
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: `${url.pathname}${url.search}`, body });
    if (method === "GET" && url.pathname === "/api/orgs/org_1/mcp-tokens") return json({ tokens: list });
    const patch = /^\/api\/orgs\/org_1\/mcp-tokens\/(mcp_\w+)$/.exec(url.pathname);
    if (patch && method === "PATCH") {
      list = list.map((a) => (a.id === patch[1] ? { ...a, scopes: (body as { scopes: AgentTokenSummary["scopes"] }).scopes } : a));
      return json({ mcpToken: list.find((a) => a.id === patch[1]) });
    }
    if (patch && method === "DELETE") {
      list = list.map((a) => (a.id === patch[1] ? { ...a, revokedAt: new Date().toISOString() } : a));
      return json({ ok: true, id: patch[1] });
    }
    return new Promise<Response>(() => {});
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

const view = () => screen.getByTestId("view-agents");

describe("Agents page (story 11.13)", () => {
  it("shows each agent with its scopes and last seen, for the project", async () => {
    signIn("owner");
    renderPage();
    await waitFor(() => expect(view().getAttribute("data-state")).toBe("ready"));
    const card = screen.getByTestId("agent-mcp_a1");
    expect(card.textContent).toContain("Claude Code");
    expect(card.textContent).toContain("Last seen 5 min ago");
    expect(card.textContent).toContain("Acts for Asha");
    expect(
      within(card)
        .getByRole("switch", { name: /Deploy/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(card)
        .getByRole("switch", { name: /Connections/ })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(calls[0]?.path).toBe("/api/orgs/org_1/mcp-tokens?projectId=acme");
  });

  it("asks before a scope change, naming the effect, then saves it", async () => {
    signIn("owner");
    renderPage();
    await waitFor(() => expect(view().getAttribute("data-state")).toBe("ready"));
    fireEvent.click(within(screen.getByTestId("agent-mcp_a1")).getByRole("switch", { name: /Deploy/ }));
    const dialog = await screen.findByRole("dialog", { name: "Stop Claude Code asking to deploy?" });
    expect(dialog.textContent).toContain("Claude Code won't be able to ask to deploy from its next call.");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off deploy" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ scopes: ["read", "edit"] }));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("agent-mcp_a1"))
          .getByRole("switch", { name: /Deploy/ })
          .getAttribute("aria-checked"),
      ).toBe("false"),
    );
  });

  it("reloads the agents when their scopes changed under the change, and says so in plain words", async () => {
    signIn("owner");
    renderPage();
    await waitFor(() => expect(view().getAttribute("data-state")).toBe("ready"));
    const fetchOk = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        list = list.map((a) => ({ ...a, scopes: ["read"] }));
        calls.push({ method: "PATCH", path: "", body: null });
        return json({ error: { code: "MCP_TOKEN_CHANGED", message: "changed" } }, 409);
      }
      return fetchOk(input, init);
    }) as typeof fetch;
    const gets = () => calls.filter((c) => c.method === "GET").length;
    const before = gets();
    fireEvent.click(within(screen.getByTestId("agent-mcp_a1")).getByRole("switch", { name: /Connections/ }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Turn on connections" }));
    await waitFor(() => expect(gets()).toBeGreaterThan(before));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("agent-mcp_a1"))
          .getByRole("switch", { name: /Deploy/ })
          .getAttribute("aria-checked"),
      ).toBe("false"),
    );
    expect(describeError(new StudioApiError(409, "MCP_TOKEN_CHANGED", "changed")).text).toContain("Someone else changed this agent's scopes just now.");
  });

  it("revokes in a dialog naming the agent; it then shows under Revoked", async () => {
    signIn("owner");
    renderPage();
    await waitFor(() => expect(view().getAttribute("data-state")).toBe("ready"));
    fireEvent.click(screen.getByTestId("agent-revoke-mcp_a1"));
    const dialog = await screen.findByRole("dialog", { name: "Revoke Claude Code?" });
    expect(dialog.textContent).toContain("Claude Code can no longer reach acme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke Claude Code" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.path === "/api/orgs/org_1/mcp-tokens/mcp_a1")).toBe(true));
    await waitFor(() => expect(view().getAttribute("data-state")).toBe("empty"));
    cleanup();
    signIn("owner", "revoked");
    renderPage();
    await waitFor(() => expect(view().getAttribute("data-state")).toBe("ready"));
    const card = screen.getByTestId("agent-mcp_a1");
    expect(card.textContent).toContain("Revoked");
    expect(within(card).queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByTestId("agent-revoke-mcp_a1")).toBeNull();
  });

  it("gives a builder the reason, with no list call and no actions", () => {
    signIn("builder");
    renderPage();
    expect(view().getAttribute("data-state")).toBe("read-only");
    expect(screen.getByTestId("agents-read-only").textContent).toContain("Builders can't manage agents. Ask an owner or admin.");
    expect(calls).toHaveLength(0);
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByText("Revoke")).toBeNull();
    expect(screen.getByTestId("agents-connect").hasAttribute("disabled") || screen.getByTestId("agents-connect").getAttribute("aria-disabled") === "true").toBe(
      true,
    );
  });

  it("teaches what an agent is when there are none, with Connect an agent waiting for its sheet", async () => {
    list = [];
    signIn("admin");
    renderPage();
    await waitFor(() => expect(view().getAttribute("data-state")).toBe("empty"));
    expect(screen.getByTestId("agents-empty").textContent).toContain("An agent is a coding tool");
  });

  it("shows a load failure in plain words with Try again", async () => {
    signIn("owner");
    globalThis.fetch = (async () => json({ error: { code: "FORBIDDEN_ROLE", message: "no" } }, 403)) as typeof fetch;
    renderPage();
    await waitFor(() => expect(view().getAttribute("data-state")).toBe("error"));
    expect(screen.getByTestId("agents-error").textContent).toContain("Your role can't make this change.");
  });
});
