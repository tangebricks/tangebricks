import { describe, expect, it } from "vitest";
import type { AgentTokenSummary } from "../src/api.ts";
import { agentView, agentsShown, nextScopes } from "../src/pages/agents/agents-face.ts";

// Story 11.13: the Agents page's face: which agents a filter shows, an agent's facts, and why a scope switch can't move.

const NOW = Date.parse("2026-12-10T12:00:00Z");

function agent(overrides: Partial<AgentTokenSummary> = {}): AgentTokenSummary {
  return {
    id: "mcp_1",
    orgId: "org_1",
    clientName: "Claude Code",
    projectId: "acme",
    scopes: ["read", "edit", "deploy"],
    userId: "usr_1",
    userName: "Asha",
    userRole: "owner",
    createdAt: "2026-12-09T12:00:00Z",
    lastUsedAt: "2026-12-10T11:55:00Z",
    revokedAt: null,
    ...overrides,
  };
}

describe("agentsShown", () => {
  it("shows active agents, or revoked ones under Revoked", () => {
    const list = [agent(), agent({ id: "mcp_2", revokedAt: "2026-12-10T10:00:00Z" })];
    expect(agentsShown(list, "active").map((a) => a.id)).toEqual(["mcp_1"]);
    expect(agentsShown(list, "revoked").map((a) => a.id)).toEqual(["mcp_2"]);
  });
});

describe("agentView", () => {
  it("places an agent: project, who it acts for, last seen; scopes as switches", () => {
    const view = agentView(agent(), { viewerRole: "owner", saving: false, now: NOW });
    expect(view.facts).toEqual(["Project acme", "Acts for Asha", "Last seen 5 min ago"]);
    expect(view.status).toEqual({ status: "info", word: "Active" });
    expect(view.scopes?.map((s) => [s.label, s.checked, s.disabledReason])).toEqual([
      ["Read", true, null],
      ["Edit", true, null],
      ["Deploy", true, null],
      ["Connections", false, null],
    ]);
    expect(view.revocable).toBe(true);
  });

  it("says an agent was never seen, and keeps its last scope", () => {
    const view = agentView(agent({ lastUsedAt: null, scopes: ["read"] }), { viewerRole: "owner", saving: false, now: NOW });
    expect(view.facts[2]).toBe("Not seen yet");
    expect(view.scopes?.[0]?.disabledReason).toBe("An agent keeps at least one scope. Revoke it to stop it.");
  });

  it("lets an admin narrow an owner's agent but not widen it", () => {
    const view = agentView(agent(), { viewerRole: "admin", saving: false, now: NOW });
    expect(view.scopes?.find((s) => s.scope === "deploy")?.disabledReason).toBeNull();
    expect(view.scopes?.find((s) => s.scope === "connect")?.disabledReason).toBe("Only an owner can turn this on for an agent that acts for an owner.");
    const adminsOwn = agentView(agent({ userRole: "admin" }), { viewerRole: "admin", saving: false, now: NOW });
    expect(adminsOwn.scopes?.find((s) => s.scope === "connect")?.disabledReason).toBeNull();
  });

  it("holds every switch while a change saves", () => {
    const view = agentView(agent(), { viewerRole: "owner", saving: true, now: NOW });
    expect(view.scopes?.every((s) => s.disabledReason === "Saving the change")).toBe(true);
  });

  it("shows a revoked agent read only, with the scopes it held", () => {
    const view = agentView(agent({ revokedAt: "2026-12-10T10:00:00Z" }), { viewerRole: "owner", saving: false, now: NOW });
    expect(view.status).toEqual({ status: "neutral", word: "Revoked" });
    expect(view.facts[2]).toBe("Revoked 2 h ago");
    expect(view.scopes).toBeNull();
    expect(view.held).toEqual(["Read", "Edit", "Deploy"]);
    expect(view.revocable).toBe(false);
  });

  it("names a member who left the org", () => {
    expect(agentView(agent({ userName: null, userRole: null }), { viewerRole: "owner", saving: false, now: NOW }).facts[1]).toBe(
      "Acts for a member who left this organization",
    );
  });
});

describe("nextScopes", () => {
  it("moves one switch and keeps the API's order", () => {
    expect(nextScopes(["read", "edit", "deploy"], "deploy", false)).toEqual(["read", "edit"]);
    expect(nextScopes(["edit", "read"], "connect", true)).toEqual(["read", "edit", "connect"]);
  });
});
