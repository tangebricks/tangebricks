import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectionsPage } from "../src/pages/connections/index.tsx";
import { DeployPlanSheet } from "../src/pages/deploys/plan-sheet.tsx";
import { useStudioStore } from "../src/store.ts";

/** Story 11.10: the Connections page, which holds the button in its header. */
function renderConnections() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConnectionsPage />
    </QueryClientProvider>,
  );
}

describe("Story 10.5 — Studio Web Download OpenAPI 3.1 Spec button", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "dev@example.com", name: "Developer" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "invoice-flow",
      currentRevision: 3,
      projectState: {
        schemaVersion: 2,
        project: "invoice-flow",
        identity: "stub",
        bricks: [
          { id: "multi-workspace", config: {} },
          { id: "credit-wallet", config: {} },
        ],
        entities: [],
        workflows: [],
        secretRefs: [],
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // Story 8.8 review fix 10: the Overview's backend map (which held this button) is gone; Connections holds it now, and it
  // still downloads the project's spec at the current revision.
  test("renders Download OpenAPI 3.1 Spec button in Connections and fetches /api/projects/:project/openapi.json", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("openapi.json")) {
        return new Response(JSON.stringify({ openapi: "3.1.0", info: { title: "invoice-flow", version: "0.0.0" }, paths: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const body = url.includes("/connections/requests")
        ? { requests: [] }
        : url.includes("/connections")
          ? { connections: [] }
          : { secrets: [], environments: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    renderConnections();

    const btn = screen.getByTestId("download-openapi-btn");
    expect(btn.getAttribute("data-openapi-url")).toBe("/api/projects/invoice-flow/openapi.json?rev=3");
    fireEvent.click(btn);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith("/api/projects/invoice-flow/openapi.json?rev=3", expect.objectContaining({ credentials: "include" }));
    });
  });

  // Story 11.4: the deploy plan sheet holds the download now (the legacy full plan is gone), at the plan's revision.
  test("renders Download OpenAPI 3.1 Spec button in the deploy plan sheet and the Connections page", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/connections/requests")) {
        return new Response(JSON.stringify({ requests: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/connections")) {
        return new Response(JSON.stringify({ connections: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/environments/preview/plan")) {
        return new Response(
          JSON.stringify({
            project: "invoice-flow",
            envName: "preview",
            revision: 3,
            action: "update",
            worker: { scriptName: "px-invoice-flow-preview", currentBuildHash: "a".repeat(64), nextBuildHash: "b".repeat(64), changed: true },
            d1: { databaseName: "db", createDatabase: false, pendingMigrations: [], pendingMigrationSql: {}, destructiveWarnings: [] },
            queues: [],
            cronTriggers: { currentCrons: [], nextCrons: [], schedulesCount: 0, changed: false },
            workflows: [],
            secrets: [],
            blockers: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/secrets")) {
        return new Response(JSON.stringify({ secrets: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          openapi: "3.1.0",
          info: { title: "invoice-flow", version: "0.0.0" },
          paths: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <DeployPlanSheet open project="invoice-flow" orgId="org_1" envName="preview" onClose={() => {}} onFix={() => {}} />
      </QueryClientProvider>,
    );

    const modalBtn = await screen.findByTestId("download-openapi-btn");
    expect(modalBtn).toBeDefined();
    expect(modalBtn.getAttribute("data-openapi-url")).toBe("/api/projects/invoice-flow/openapi.json?rev=3");
    fireEvent.click(modalBtn);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith("/api/projects/invoice-flow/openapi.json?rev=3", expect.objectContaining({ credentials: "include" }));
    });

    unmount();

    renderConnections();
    const cardBtn = screen.getByTestId("download-openapi-btn");
    expect(cardBtn).toBeDefined();
  });
});
