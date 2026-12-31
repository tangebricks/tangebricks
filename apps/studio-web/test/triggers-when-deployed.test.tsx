// Story 14.52: what a trigger does in a deployed app is said once per place, in the words of one constant: the trigger
// chooser, the Workflows page of a deployed project and the deploy plan of a project with workflows.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { TRIGGERS_WHEN_DEPLOYED } from "@tangebricks/blueprint";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { PLAN_SHEET_COPY } from "../src/copy/deploys.ts";
import { TRIGGER_CHOOSER_COPY, TRIGGER_KINDS, WORKFLOWS_COPY } from "../src/copy/workflows.ts";
import { useStudioStore } from "../src/store.ts";
import type { WorkflowDefinition } from "../src/types.ts";

const steps: WorkflowDefinition["nodes"] = [{ id: "n-start", type: "core.webhook", label: "Payment received", data: {} }];

function show(deployedRev: number | null, nodes = steps) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = url.includes("/environments") ? { environments: [{ envName: "preview", deployedRev }], sandbox: null } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
    activeOrgId: "org_1",
    projects: [{ project: "acme-saas", orgId: "org_1", revision: 1, semanticHash: "h", updatedAt: "2026-12-01T00:00:00.000Z" }],
    activeProjectId: "acme-saas",
    projectState: {
      schemaVersion: 2,
      project: "acme-saas",
      identity: "core-auth",
      bricks: [{ id: "core-auth", config: {} }],
      entities: [],
      workflows: [{ id: "wf-billing", name: "Billing", trigger: { kind: "webhook", path: "/webhooks/stripe" }, nodes, edges: [] }],
      secretRefs: [],
    },
    activeNav: "workflows",
  });
  render(<StudioApp />);
}
const times = () => (screen.getByTestId("workflows-page").textContent ?? "").split(TRIGGERS_WHEN_DEPLOYED).length - 1;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("what a trigger does in a deployed app", () => {
  it("is said where a trigger is chosen, and no kind promises a start", () => {
    for (const text of [TRIGGER_CHOOSER_COPY.body, TRIGGER_CHOOSER_COPY.changeBody, WORKFLOWS_COPY.emptyBody, PLAN_SHEET_COPY.workflowsNote])
      expect(text.split(TRIGGERS_WHEN_DEPLOYED)).toHaveLength(2);
    for (const kind of TRIGGER_KINDS) expect(TRIGGER_CHOOSER_COPY.kinds[kind].line).not.toMatch(/^Starts/);
  });

  it("is said once on the Workflows page of a deployed project", async () => {
    show(3);
    await waitFor(() => expect(times()).toBe(1));
  });

  it("is not said there before the first deploy", async () => {
    show(null);
    await waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => String(url).includes("/environments"))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(times()).toBe(0);
  });

  it("is said once for a workflow without steps, by the trigger chooser", async () => {
    show(3, []);
    await waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => String(url).includes("/environments"))).toBe(true));
    await waitFor(() => expect(times()).toBe(1));
  });
});
