// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioShell } from "../src/components/StudioShell.tsx";
import { DriftCheck } from "../src/pages/deploys/drift-check.tsx";
import { useStudioStore } from "../src/store.ts";
import { openEnvironmentMenu } from "./top-bar-helpers.ts";

/** A ui Button that can't run stays focusable: it says so with aria-disabled. */
const isDisabled = (el: HTMLElement) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";

describe("Story 5.5 — Studio Web Drift Badge, Deployment History & Rollback Modal", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    useStudioStore.setState({
      user: {
        id: "user_1",
        name: "Ada Lovelace",
        email: "ada@example.com",
      },
      orgs: [
        {
          id: "org_default",
          slug: "default-org",
          name: "Default Org",
          role: "owner",
        },
      ],
      activeOrgId: "org_default",
      projects: [
        {
          project: "drift-ui-app",
          orgId: "org_default",
          revision: 2,
          semanticHash: "sem_r2",
          updatedAt: "2026-10-31T10:00:00Z",
        },
      ],
      activeProjectId: "drift-ui-app",
      currentRevision: 2,
      projectState: {
        project: "drift-ui-app",
        identity: "better-auth",
        bricks: [],
        entities: [],
        workflows: [],
        secretRefs: [],
        metadata: {},
      },
      readiness: {
        ready: true,
        needs: [],
      },
      // Story 11.10: the deploy history and Roll back live on the Deploys page (story 11.1), no longer on Connections.
      activeNav: "deploys",
      secrets: [],
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("displays topbar environment badge and Drift warning chip, lists v1/v2 history, and executes rollback; across a non-additive migration only with the confirmed data restore (story 6.4)", async () => {
    let previewRolledBack = false;
    const sentRollbacks: Array<{ dryRun?: boolean; restoreData?: boolean; confirmDataLoss?: string }> = [];

    const makeEnvironmentsPayload = () => ({
      project: "drift-ui-app",
      orgId: "org_default",
      currentRevision: 2,
      activeToken: {
        tokenRef: "cf_tok_ui_55",
        orgId: "org_default",
        accountId: "acc_ui_55",
        accountName: "Ada Cloudflare Account",
        tokenLast4: "9a8b",
        scopes: ["Workers Scripts:Edit", "D1:Edit", "Queues:Edit"],
        status: "active",
        createdAt: "2026-10-31T09:00:00Z",
        lastVerifiedAt: "2026-10-31T09:00:00Z",
      },
      environments: [
        {
          projectId: "drift-ui-app",
          orgId: "org_default",
          envName: "preview",
          target: {
            type: "byoc",
            accountId: "acc_ui_55",
            tokenRef: "cf_tok_ui_55",
            envName: "preview",
          },
          accountName: "Ada Cloudflare Account",
          deployedRev: previewRolledBack ? 1 : 2,
          currentRev: 2,
          buildHash: previewRolledBack ? "build_hash_r1_aaa111" : "build_hash_r2_bbb222",
          codeHash: previewRolledBack ? "code_hash_r1_aaa111" : "code_hash_r2_bbb222",
          graphHash: previewRolledBack ? "graph_hash_r1_aaa111" : "graph_hash_r2_bbb222",
          deployedAt: "2026-10-31T10:05:00Z",
          deployedBy: "user_1",
          status: "deployed",
          updatedAt: "2026-10-31T10:05:00Z",
          driftReport: {
            inSync: false,
            blueprintDrift: {
              hasCodeDrift: previewRolledBack,
              hasGraphDrift: true,
              deployedRev: previewRolledBack ? 1 : 2,
              currentRev: 2,
              deployedBuildHash: previewRolledBack ? "build_hash_r1_aaa111" : "build_hash_r2_bbb222",
              currentBuildHash: "build_hash_r2_bbb222",
              deployedCodeHash: previewRolledBack ? "code_hash_r1_aaa111" : "code_hash_r2_bbb222",
              currentCodeHash: "code_hash_r2_bbb222",
              deployedGraphHash: previewRolledBack ? "graph_hash_r1_aaa111" : "graph_hash_r2_bbb222",
              currentGraphHash: "graph_hash_r2_bbb222",
            },
            outOfBandDrift: previewRolledBack
              ? []
              : [
                  {
                    resource: "worker",
                    expected: "code_hash_r2_bbb222",
                    actual: "tampered_script_hash_xyz",
                    message: 'Worker script "px-drift-ui-app-preview" hash mismatch: expected code_hash_r2, found tampered_script',
                  },
                ],
            checkedAt: "2026-10-31T10:06:00Z",
          },
          deployments: previewRolledBack
            ? [
                {
                  deployId: "dep_v3_rb",
                  versionNumber: 3,
                  versionLabel: "v3",
                  projectId: "drift-ui-app",
                  orgId: "org_default",
                  envName: "preview",
                  revision: 1,
                  buildHash: "build_hash_r1_aaa111",
                  codeHash: "code_hash_r1_aaa111",
                  graphHash: "graph_hash_r1_aaa111",
                  action: "rollback",
                  status: "succeeded",
                  reusedCachedBuild: true,
                  liveWithoutRedeploy: false,
                  noChanges: false,
                  rollbackFromDeploymentId: "dep_v2_ second",
                  workerUrl: "https://px-drift-ui-app-preview.workers.dev",
                  versionId: "ver_r1",
                  databaseId: "db_1",
                  actorId: "user_1",
                  createdAt: "2026-10-31T10:10:00Z",
                },
                {
                  deployId: "dep_v2_second",
                  versionNumber: 2,
                  versionLabel: "v2",
                  projectId: "drift-ui-app",
                  orgId: "org_default",
                  envName: "preview",
                  revision: 2,
                  buildHash: "build_hash_r2_bbb222",
                  codeHash: "code_hash_r2_bbb222",
                  graphHash: "graph_hash_r2_bbb222",
                  action: "update",
                  status: "succeeded",
                  reusedCachedBuild: false,
                  liveWithoutRedeploy: false,
                  noChanges: false,
                  rollbackFromDeploymentId: null,
                  workerUrl: "https://px-drift-ui-app-preview.workers.dev",
                  versionId: "ver_r2",
                  databaseId: "db_1",
                  actorId: "user_1",
                  createdAt: "2026-10-31T10:05:00Z",
                },
                {
                  deployId: "dep_v1_first",
                  versionNumber: 1,
                  versionLabel: "v1",
                  projectId: "drift-ui-app",
                  orgId: "org_default",
                  envName: "preview",
                  revision: 1,
                  buildHash: "build_hash_r1_aaa111",
                  codeHash: "code_hash_r1_aaa111",
                  graphHash: "graph_hash_r1_aaa111",
                  action: "create",
                  status: "succeeded",
                  reusedCachedBuild: false,
                  liveWithoutRedeploy: false,
                  noChanges: false,
                  rollbackFromDeploymentId: null,
                  workerUrl: "https://px-drift-ui-app-preview.workers.dev",
                  versionId: "ver_r1",
                  databaseId: "db_1",
                  actorId: "user_1",
                  createdAt: "2026-10-31T10:00:00Z",
                },
              ]
            : [
                {
                  deployId: "dep_v2_second",
                  versionNumber: 2,
                  versionLabel: "v2",
                  projectId: "drift-ui-app",
                  orgId: "org_default",
                  envName: "preview",
                  revision: 2,
                  buildHash: "build_hash_r2_bbb222",
                  codeHash: "code_hash_r2_bbb222",
                  graphHash: "graph_hash_r2_bbb222",
                  action: "update",
                  status: "succeeded",
                  reusedCachedBuild: false,
                  liveWithoutRedeploy: false,
                  noChanges: false,
                  rollbackFromDeploymentId: null,
                  workerUrl: "https://px-drift-ui-app-preview.workers.dev",
                  versionId: "ver_r2",
                  databaseId: "db_1",
                  actorId: "user_1",
                  createdAt: "2026-10-31T10:05:00Z",
                },
                {
                  deployId: "dep_v1_first",
                  versionNumber: 1,
                  versionLabel: "v1",
                  projectId: "drift-ui-app",
                  orgId: "org_default",
                  envName: "preview",
                  revision: 1,
                  buildHash: "build_hash_r1_aaa111",
                  codeHash: "code_hash_r1_aaa111",
                  graphHash: "graph_hash_r1_aaa111",
                  action: "create",
                  status: "succeeded",
                  reusedCachedBuild: false,
                  liveWithoutRedeploy: false,
                  noChanges: false,
                  rollbackFromDeploymentId: null,
                  workerUrl: "https://px-drift-ui-app-preview.workers.dev",
                  versionId: "ver_r1",
                  databaseId: "db_1",
                  actorId: "user_1",
                  createdAt: "2026-10-31T10:00:00Z",
                },
              ],
        },
      ],
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/environments/preview/check-drift")) {
        const payload = makeEnvironmentsPayload();
        return new Response(
          JSON.stringify({
            ok: true,
            project: "drift-ui-app",
            orgId: "org_default",
            envName: "preview",
            driftReport: payload.environments[0]!.driftReport,
            environment: payload.environments[0]!,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/environments/preview/deployments")) {
        const payload = makeEnvironmentsPayload();
        return new Response(JSON.stringify({ project: "drift-ui-app", envName: "preview", deployments: payload.environments[0]!.deployments }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/health")) {
        return new Response(JSON.stringify({ error: { code: "REQUEST_FAILED", message: "no health here" } }), { status: 500 });
      }
      if (url.includes("/environments/preview/rollback")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          targetDeploymentId: string;
          dryRun?: boolean;
          restoreData?: boolean;
          confirmDataLoss?: string;
        };
        sentRollbacks.push(body);
        // Story 6.4: the one migration since v1 drops a column, so only the rollback with the data restore runs
        const rollback = {
          kind: body.restoreData ? "code_and_data" : "code",
          dataKept: !body.restoreData,
          summary: "Code only: the data is kept. A code-only rollback is refused: ...",
          schema: {
            codeOnlyAllowed: false,
            migrationsSinceTarget: [{ name: "0002_drop_legacy.sql", additive: false, reason: 'Drops column "legacy" from table "orders".' }],
            note: "A code-only rollback is refused: 0002_drop_legacy.sql is not purely additive.",
          },
          dataRestore: {
            available: true,
            restorePointDeploymentId: "dep_v2_second",
            takenAt: "2026-11-30T14:02:00.000Z",
            minutesAgo: 37,
            ago: "about 37 minutes ago",
            lossWindow: "Restoring data loses every write made since 14:02 UTC on 2026-11-30 (about 37 minutes ago).",
          },
        };
        const plan = {
          action: "update",
          worker: {
            scriptName: "px-drift-ui-app-preview",
            currentBuildHash: "build_hash_r2_bbb222",
            nextBuildHash: "build_hash_r1_aaa111",
            currentCodeHash: "code_hash_r2_bbb222",
            nextCodeHash: "code_hash_r1_aaa111",
            currentGraphHash: "graph_hash_r2_bbb222",
            nextGraphHash: "graph_hash_r1_aaa111",
            changed: true,
          },
          d1: {
            databaseName: "px-drift-ui-app-preview",
            createDatabase: false,
            pendingMigrations: [],
            destructiveWarnings: [],
          },
          queues: [],
          cronTriggers: {
            currentCrons: ["*/30 * * * *"],
            nextCrons: ["*/15 * * * *"],
            schedulesCount: 1,
            changed: true,
          },
          workflows: [
            {
              workflowName: "wf_orders",
              className: "GraphRunner",
              action: "update",
            },
          ],
          secrets: [],
          blockers: [],
        };

        if (body.dryRun) {
          return new Response(
            JSON.stringify({
              ok: true,
              dryRun: true,
              project: "drift-ui-app",
              orgId: "org_default",
              envName: "preview",
              targetDeploymentId: body.targetDeploymentId,
              rollbackFromDeploymentId: "dep_v2_second",
              currentRevision: 2,
              targetRevision: 1,
              reusedCachedBuild: true,
              assembleCount: 1,
              plan,
              rollback,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        previewRolledBack = true;
        const nextPayload = makeEnvironmentsPayload();
        return new Response(
          JSON.stringify({
            ok: true,
            deployId: "dep_v3_rb",
            rollbackFromDeploymentId: "dep_v2_second",
            targetDeploymentId: body.targetDeploymentId,
            project: "drift-ui-app",
            orgId: "org_default",
            envName: "preview",
            revision: 1,
            buildHash: "build_hash_r1_aaa111",
            codeHash: "code_hash_r1_aaa111",
            graphHash: "graph_hash_r1_aaa111",
            action: "rollback",
            statusMessage: "Rolled back to r1",
            reusedCachedBuild: true,
            assembleCount: 1,
            plan,
            rollback,
            restoreData: { restored: true, fromDeploymentId: "dep_v2_second", bookmark: "bm_1" },
            environment: nextPayload.environments[0]!,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/environments")) {
        return new Response(JSON.stringify(makeEnvironmentsPayload()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/secrets")) {
        return new Response(JSON.stringify({ secrets: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <StudioShell />
      </QueryClientProvider>,
    );

    // The environment chip shows Preview at r2, and its menu says drift was found (story 7.7)
    await waitFor(() => {
      expect(screen.getByTestId("env-chip").textContent).toContain("Preview · r2");
    });
    await openEnvironmentMenu();
    expect(screen.getByTestId("env-menu-drift").textContent).toContain("Drift found");
    await userEvent.setup().keyboard("{Escape}");

    // Story 11.10: the legacy Connections drift card (Drift Detected, the out-of-band items, Check Drift) is gone with the
    // legacy view; the environment chip's menu above still says drift was found. The Deploys page lists the history.
    await waitFor(() => {
      expect(screen.getByTestId("deploys-history").textContent).toContain("v2");
    });
    expect(screen.getByTestId("deploys-history").textContent).toContain("v1");

    // Roll back on the Preview card targets the deploy before the live one: v1 (story 11.5: in the rollback sheet)
    fireEvent.click(screen.getByTestId("deploys-env-rollback-preview"));

    await waitFor(() => {
      expect(screen.getByTestId("rollback-sheet")).toBeTruthy();
    });

    // Story 6.4: the migration since v1 is not additive: the code-only rollback is refused, with the reason
    await waitFor(() => {
      expect(screen.getByTestId("rollback-non-additive-migrations").textContent).toContain("0002_drop_legacy.sql");
    });
    expect(screen.getByTestId("rollback-data-loss-window").textContent).toContain("Restoring data loses every write made since 14:02 UTC");

    const confirmBtn = screen.getByTestId("confirm-rollback-button");
    expect(isDisabled(confirmBtn)).toBe(true);

    // the opt-in data restore: the checkbox, then the environment's name typed
    fireEvent.click(screen.getByRole("checkbox", { name: "Restore data too" }));
    expect(isDisabled(confirmBtn)).toBe(true);
    fireEvent.change(screen.getByTestId("rollback-confirm-data-input"), { target: { value: "prod" } });
    expect(isDisabled(confirmBtn)).toBe(true);
    fireEvent.change(screen.getByTestId("rollback-confirm-data-input"), { target: { value: "preview" } });
    expect(isDisabled(confirmBtn)).toBe(false);

    // Confirm rollback
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(screen.getByTestId("rollback-success-banner").textContent).toContain("Rolled back to r1");
    });
    expect(screen.getByTestId("rollback-success-data").textContent).toBe("The data was restored to the snapshot.");
    expect(sentRollbacks.filter((b) => !b.dryRun)).toEqual([expect.objectContaining({ restoreData: true, confirmDataLoss: "preview" })]);

    // Close the sheet and verify v3 is now in the deploy history
    fireEvent.click(screen.getByTestId("cancel-rollback-button"));
    await waitFor(() => {
      expect(screen.getByTestId("deploys-history").textContent).toContain("v3");
    });
  });
});

// Story 11.10: the drift check moved from the legacy Connections view to the Deploys page's cards (src/pages/deploys/
// drift-check.tsx); its status, flags, out-of-band items and Check drift keep their test ids.
describe("the drift check on the Deploys page", () => {
  const originalFetch = globalThis.fetch;
  const drifted = {
    projectId: "drift-ui-app",
    orgId: "org_default",
    envName: "preview" as const,
    target: { type: "byoc" as const, accountId: "acc_1", tokenRef: "tok_1", envName: "preview" },
    deployedRev: 2,
    currentRev: 3,
    buildHash: "build_hash_r2_bbb222",
    status: "deployed",
    updatedAt: "2026-10-31T10:05:00Z",
    driftReport: {
      inSync: false,
      blueprintDrift: { hasCodeDrift: true, hasGraphDrift: true, deployedRev: 2, currentRev: 3 },
      outOfBandDrift: [
        { resource: "worker" as const, expected: "a", actual: "b", message: 'Worker script "px-drift-ui-app-preview" hash mismatch: expected a, found b' },
      ],
      checkedAt: "2026-10-31T10:06:00Z",
    },
  };

  function signIn(role: "owner" | "viewer") {
    useStudioStore.setState({
      orgs: [{ id: "org_default", slug: "default-org", name: "Default Org", role }],
      activeOrgId: "org_default",
      activeProjectId: "drift-ui-app",
    });
  }

  function renderCheck(record: unknown) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <DriftCheck env="preview" record={record as never} />
      </QueryClientProvider>,
    );
  }

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  it("shows the recorded drift; with no report it says Not checked yet, and Check drift shows the answer it gets", async () => {
    signIn("owner");
    const sent: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(`${init?.method ?? "GET"} ${String(input)}`);
      return new Response(JSON.stringify({ ok: true, project: "drift-ui-app", envName: "preview", driftReport: drifted.driftReport, environment: drifted }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const updated = vi.fn();
    window.addEventListener("studio:environments-updated", updated);
    const { unmount } = renderCheck(drifted);
    expect(screen.getByTestId("env-drift-status-preview").textContent).toBe("Drift found");
    expect(screen.getByTestId("blueprint-drift-summary-preview").textContent).toContain("Deployed r2, latest r3");
    expect(screen.getByTestId("blueprint-code-drift-badge-preview")).toBeTruthy();
    expect(screen.getByTestId("blueprint-graph-drift-badge-preview")).toBeTruthy();
    expect(screen.getByTestId("out-of-band-drift-list-preview")).toBeTruthy();
    expect(screen.getByTestId("out-of-band-drift-item-preview-0").textContent).toContain("hash mismatch");
    unmount();

    // No report yet: never "In sync" without an answer.
    renderCheck({ ...drifted, driftReport: undefined });
    expect(screen.getByTestId("env-drift-status-preview").textContent).toBe("Not checked yet");
    expect(screen.queryByTestId("out-of-band-drift-list-preview")).toBeNull();

    // The check records nothing: the card shows the answer the check returned.
    fireEvent.click(screen.getByTestId("check-drift-button-preview"));
    await waitFor(() => expect(screen.getByTestId("env-drift-status-preview").textContent).toBe("Drift found"));
    expect(screen.getByTestId("out-of-band-drift-item-preview-0").textContent).toContain("hash mismatch");
    expect(screen.getByTestId("blueprint-code-drift-badge-preview")).toBeTruthy();
    expect(sent).toContain("POST /api/projects/drift-ui-app/environments/preview/check-drift");
    // The shell's deploy state loads again, so the environment chip's drift line matches
    expect(updated).toHaveBeenCalled();
    window.removeEventListener("studio:environments-updated", updated);
  });

  it("says In sync, Not deployed yet, and shows a refused check; a viewer reads it with no Check drift", async () => {
    signIn("owner");
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ error: { code: "REQUEST_FAILED", message: "down" } }), { status: 500 })) as typeof fetch;
    const { unmount } = renderCheck({
      ...drifted,
      driftReport: {
        ...drifted.driftReport,
        inSync: true,
        outOfBandDrift: [],
        blueprintDrift: { ...drifted.driftReport.blueprintDrift, hasCodeDrift: false, hasGraphDrift: false },
      },
    });
    expect(screen.getByTestId("env-drift-status-preview").textContent).toBe("In sync");
    expect(screen.queryByTestId("out-of-band-drift-list-preview")).toBeNull();
    expect(screen.queryByTestId("blueprint-drift-flags-preview")).toBeNull();
    fireEvent.click(screen.getByTestId("check-drift-button-preview"));
    expect((await screen.findByTestId("check-drift-error-preview")).textContent).toContain("Drift wasn't checked");
    unmount();

    renderCheck({ ...drifted, deployedRev: null, driftReport: undefined });
    expect(screen.getByTestId("env-drift-status-preview").textContent).toBe("Not deployed yet");
    cleanup();

    signIn("viewer");
    renderCheck(drifted);
    expect(screen.getByTestId("env-drift-status-preview").textContent).toBe("Drift found");
    expect(screen.queryByTestId("check-drift-button-preview")).toBeNull();
  });
});
