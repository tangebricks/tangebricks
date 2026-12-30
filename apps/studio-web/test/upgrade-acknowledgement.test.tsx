import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequestRecord, DeployPlanPayload, EnvironmentDeploymentRecordPayload } from "../src/api.ts";
import { majorUpgradesOf, mergeAcknowledgements } from "../src/components/UpgradeAcknowledgement.tsx";
import { DeployPlanSheet } from "../src/pages/deploys/plan-sheet.tsx";
import { RollbackSheet } from "../src/pages/deploys/rollback-sheet.tsx";
import { ApprovalDetail } from "../src/pages/inbox/approval-detail.tsx";
import { useStudioStore } from "../src/store.ts";
import { PRESET_BLUEPRINTS } from "../src/types.ts";

// Story 6.2: Studio refuses a major brick upgrade nobody acknowledged (UPGRADE_MAJOR_REQUIRES_ACK). The deploy plan,
// deploy, promote and rollback UIs show each brick's move and send the refused action again with the acknowledgements;
// the approval UI (story 8.5: the request's Inbox detail) shows the majors an agent's request acknowledges. Story 11.4:
// the deploy plan's acknowledgement is in the deploy plan sheet (the legacy full plan is gone).

/** Story 8.5: renders an approval request's Inbox detail (it replaced the approvals bar). */
function renderApproval(approval: ApprovalRequestRecord) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  useStudioStore.setState({ activeProjectId: "acme-saas" });
  return render(
    <QueryClientProvider client={client}>
      <ApprovalDetail project="acme-saas" approval={approval} now={Date.now()} />
    </QueryClientProvider>,
  );
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const MAJORS = [
  { brick: "brick-a", from: "1.4.0", to: "2.0.0", acknowledge: "brick-a@2" },
  { brick: "brick-b", from: "3.1.2", to: "4.0.0", acknowledge: "brick-b@4" },
];

/** The refusal Studio answers for every major not in `acks` (null when all are acknowledged). */
function refusalFor(acks: readonly string[]) {
  const open = MAJORS.filter((m) => !acks.includes(m.acknowledge));
  if (open.length === 0) return null;
  return {
    ok: false,
    error: {
      code: "UPGRADE_MAJOR_REQUIRES_ACK",
      message: `${open.map((m) => `brick "${m.brick}" major upgrade from ${m.from} to ${m.to} requires explicit acknowledgement ("${m.acknowledge}")`).join("; ")}. Nothing was deployed.`,
      refusals: open.map((m) => ({
        code: "UPGRADE_MAJOR_REQUIRES_ACK" as const,
        brick: m.brick,
        from: m.from,
        to: m.to,
        acknowledge: m.acknowledge,
        message: "x",
      })),
      requiresAcknowledgement: open.map((m) => m.acknowledge),
    },
  };
}

function plan(envName: "preview" | "production"): DeployPlanPayload {
  return {
    project: "acme-saas",
    envName,
    revision: 7,
    // As Studio answers it: Production is planned from what Preview runs.
    ...(envName === "production" ? { promotedFromEnv: "preview" as const } : {}),
    action: "update",
    worker: { scriptName: `px-acme-saas-${envName}`, currentBuildHash: "a".repeat(64), nextBuildHash: "b".repeat(64), changed: true },
    d1: { databaseName: `px-acme-saas-${envName}-db`, createDatabase: false, pendingMigrations: [], pendingMigrationSql: {}, destructiveWarnings: [] },
    queues: [],
    cronTriggers: { currentCrons: [], nextCrons: [], schedulesCount: 0, changed: false },
    workflows: [],
    secrets: [],
    blockers: [],
  };
}

function deployed(envName: "preview" | "production") {
  return {
    ok: true,
    deployId: "dep_7",
    project: "acme-saas",
    envName,
    revision: 7,
    buildHash: "b".repeat(64),
    codeHash: "c".repeat(64),
    graphHash: "d".repeat(64),
    action: "update",
    statusMessage: "deployed",
    reusedCachedBuild: false,
    assembleCount: 1,
    liveWithoutRedeploy: false,
    noChanges: false,
    steps: [],
    deployment: { url: `https://px-acme-saas-${envName}.example.dev`, buildHash: "b".repeat(64) },
    plan: plan(envName),
  };
}

/** A Studio that refuses each action until both majors are acknowledged; it records every request body it gets. */
function mockStudio(opts: { planRefuses: boolean }) {
  const calls: Array<{ route: string; body: Record<string, unknown> }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const acks = Array.isArray(body.acknowledgeUpgrades) ? (body.acknowledgeUpgrades as string[]) : [];
    const m = /\/environments\/(preview|production)\/(plan|deploy|promote)$/.exec(url);
    if (!m) return json({});
    const [, envName, route] = m as unknown as [string, "preview" | "production", string];
    calls.push({ route, body });
    const refused = refusalFor(acks);
    if (route === "plan") return opts.planRefuses && refused ? json(refused, 422) : json(plan(envName));
    if (refused) return json(refused, 422);
    return json({ ...deployed(envName), ...(route === "promote" ? { promotedFromEnv: "preview" } : {}) });
  });
  return calls;
}

/** Story 11.5: the rollback sheet (which replaced the rollback dialog), with its own query client. */
function rollbackSheet(target: EnvironmentDeploymentRecordPayload, client: QueryClient) {
  return (
    <QueryClientProvider client={client}>
      <RollbackSheet open project="acme-saas" orgId="org_acme" envName="preview" target={target} current={null} onClose={() => {}} />
    </QueryClientProvider>
  );
}
/** Story 11.4: the deploy plan sheet of one environment, with its own query client (a key per opening, as the shell). */
function planSheet(envName: "preview" | "production", project = "acme-saas", key: string = envName) {
  return (
    <QueryClientProvider client={sheetClient()} key={key}>
      <DeployPlanSheet open project={project} orgId="org_acme" envName={envName} onClose={() => {}} onFix={() => {}} />
    </QueryClientProvider>
  );
}

/** A ui Button that can't run stays focusable: it says so with aria-disabled. */
const isDisabled = (el: HTMLElement) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
const sheetClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

describe("major upgrade acknowledgement (story 6.2)", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_owner", email: "owner@example.com", name: "Owner" },
      orgs: [{ id: "org_acme", slug: "acme", name: "Acme Labs", role: "owner" }],
      activeOrgId: "org_acme",
      activeProjectId: "acme-saas",
      currentRevision: 7,
      projectState: PRESET_BLUEPRINTS["b2b-workspace-app"]!,
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("reads the per-brick details of a refusal, and merges acknowledgements once each", () => {
    expect(majorUpgradesOf(refusalFor([])!.error)).toEqual(MAJORS);
    // only a bare list: still one row per brick
    expect(majorUpgradesOf({ code: "UPGRADE_MAJOR_REQUIRES_ACK", requiresAcknowledgement: ["brick-a@2"] })).toEqual([
      { brick: "brick-a", from: "?", to: "2", acknowledge: "brick-a@2" },
    ]);
    // a downgrade or any other refusal is not an acknowledgement matter
    expect(majorUpgradesOf({ code: "BRICK_DOWNGRADE_REFUSED", refusals: [] })).toEqual([]);
    expect(mergeAcknowledgements(["brick-b@4"], ["brick-a@2", "brick-b@4"])).toEqual(["brick-a@2", "brick-b@4"]);
  });

  it("a refused plan shows each major; one acknowledgement leaves the other refused; both let the plan and the deploy through", async () => {
    const calls = mockStudio({ planRefuses: true });
    render(planSheet("preview"));

    const panel = await screen.findByTestId("deploy-plan-upgrade-ack");
    expect(panel.textContent).toContain("brick-a: 1.4.0 → 2.0.0 (major)");
    expect(panel.textContent).toContain("brick-b: 3.1.2 → 4.0.0 (major)");
    expect(screen.queryByTestId("deploy-plan-counts")).toBeNull(); // nothing to deploy yet
    expect(isDisabled(screen.getByTestId("deploy-plan-upgrade-ack-confirm"))).toBe(true); // nothing checked

    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-a"));
    expect(isDisabled(screen.getByTestId("deploy-plan-upgrade-ack-confirm"))).toBe(false);
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    // still refused for the other brick: only brick-b is left, brick-a shows as already acknowledged
    await waitFor(() => expect(calls.at(-1)).toEqual({ route: "plan", body: { orgId: "org_acme", acknowledgeUpgrades: ["brick-a@2"] } }));
    await waitFor(() => expect(screen.queryByTestId("deploy-plan-upgrade-ack-row-brick-a")).toBeNull());
    expect(screen.getByTestId("deploy-plan-upgrade-ack-row-brick-b")).toBeTruthy();
    expect(screen.getByTestId("deploy-plan-upgrade-ack-sent").textContent).toContain("brick-a@2");

    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-b"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await screen.findByTestId("deploy-plan-counts");
    expect(screen.queryByTestId("deploy-plan-upgrade-ack")).toBeNull();
    expect(screen.getByTestId("deploy-plan-acknowledged-upgrades").textContent).toContain("brick-a@2, brick-b@4");

    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-sheet").getAttribute("data-state")).toBe("deployed"));
    const deploy = calls.find((c) => c.route === "deploy");
    expect(deploy?.body.acknowledgeUpgrades).toEqual(["brick-a@2", "brick-b@4"]);
  });

  it("a refused deploy is sent again with the acknowledgement, and another environment's sheet starts with none", async () => {
    const calls = mockStudio({ planRefuses: false });
    render(planSheet("preview"));
    await screen.findByTestId("deploy-plan-counts");
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));

    await screen.findByTestId("deploy-plan-upgrade-ack");
    expect(screen.queryByTestId("deploy-plan-progress")).toBeNull(); // nothing deployed
    expect(screen.getByTestId("deploy-plan-upgrade-ack-confirm").textContent).toBe("Acknowledge and deploy to Preview");
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-a"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-b"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-sheet").getAttribute("data-state")).toBe("deployed"));
    expect(calls.filter((c) => c.route === "deploy").map((c) => c.body.acknowledgeUpgrades)).toEqual([undefined, ["brick-a@2", "brick-b@4"]]);
    cleanup();

    // production: the acknowledgements given for preview do not carry over; the promotion is refused, then acknowledged
    render(planSheet("production"));
    await screen.findByTestId("deploy-plan-counts");
    expect(screen.queryByTestId("deploy-plan-acknowledged-upgrades")).toBeNull();
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await screen.findByTestId("deploy-plan-upgrade-ack");
    expect(calls.filter((c) => c.route === "promote").at(-1)?.body.acknowledgeUpgrades).toBeUndefined();
    expect(screen.getByTestId("deploy-plan-upgrade-ack-confirm").textContent).toBe("Acknowledge and deploy to Production");
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-a"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-b"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("deploy-plan-progress").textContent).toContain("Production now runs revision r7, promoted from Preview's build"),
    );
    expect(calls.filter((c) => c.route === "promote").at(-1)?.body.acknowledgeUpgrades).toEqual(["brick-a@2", "brick-b@4"]);
  });

  it("a rollback forward across a major uses the same acknowledgement, then rolls back with it", async () => {
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/environments/preview/rollback")) return json({});
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push(body);
      const refused = refusalFor(Array.isArray(body.acknowledgeUpgrades) ? (body.acknowledgeUpgrades as string[]) : []);
      if (refused) return json(refused, 422);
      return json({
        ok: true,
        ...(body.dryRun ? { dryRun: true } : { deployId: "dep_9", statusMessage: "Rolled back to r5" }),
        rollbackFromDeploymentId: "dep_8",
        targetDeploymentId: "dep_5",
        project: "acme-saas",
        orgId: "org_acme",
        envName: "preview",
        reusedCachedBuild: true,
        assembleCount: 0,
        plan: plan("preview"),
      });
    });
    const target = {
      deployId: "dep_5",
      versionLabel: "v5",
      revision: 5,
      buildHash: "e".repeat(64),
      codeHash: "f".repeat(64),
      graphHash: "0".repeat(64),
    } as unknown as EnvironmentDeploymentRecordPayload;
    render(rollbackSheet(target, sheetClient()));

    const panel = await screen.findByTestId("rollback-upgrade-ack");
    expect(panel.textContent).toContain("brick-a: 1.4.0 → 2.0.0 (major)");
    expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(true);
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-checkbox-brick-a"));
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-checkbox-brick-b"));
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-confirm"));
    await screen.findByTestId("rollback-acknowledged-upgrades");
    await waitFor(() => expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(false));
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await screen.findByTestId("rollback-success-banner");
    expect(calls.map((c) => [c.dryRun === true, c.acknowledgeUpgrades])).toEqual([
      [true, undefined],
      [true, ["brick-a@2", "brick-b@4"]],
      [false, ["brick-a@2", "brick-b@4"]],
    ]);
  });

  it("the approval of an agent's deploy shows the majors it acknowledges", () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ approvals: [] }));
    const approval = {
      approvalId: "apr_6_2",
      action: "deploy",
      env: "preview",
      status: "pending",
      blueprintRev: 7,
      createdAt: new Date().toISOString(),
      requestedBy: { tokenId: "tok_1", clientName: "claude-code", userId: null },
      summary: {
        planAction: "update",
        revision: 7,
        acknowledgeUpgrades: ["brick-a@2", "brick-z@9"],
        acknowledgedMajors: [{ acknowledge: "brick-a@2", brick: "brick-a", from: "1.4.0", to: "2.0.0" }, { acknowledge: "brick-z@9" }],
      },
    } as unknown as ApprovalRequestRecord;
    renderApproval(approval);
    const block = screen.getByTestId("approval-acknowledged-majors");
    expect(block.textContent).toContain("brick-a: 1.4.0 → 2.0.0 (major)");
    expect(block.textContent).toContain("brick-z@9 (no major in this plan)");
  });

  it("an older approval that recorded only the list shows each acknowledgement once, as it is", () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ approvals: [] }));
    const approval = {
      approvalId: "apr_6_2_old",
      action: "deploy",
      env: "preview",
      status: "pending",
      blueprintRev: 7,
      createdAt: new Date().toISOString(),
      requestedBy: { tokenId: "tok_1", clientName: "claude-code", userId: null },
      summary: { acknowledgeUpgrades: ["brick-a@2", "brick-a@2", "brick-b@4"] },
    } as unknown as ApprovalRequestRecord;
    renderApproval(approval);
    const items = Array.from(screen.getByTestId("approval-acknowledged-majors").querySelectorAll("li")).map((li) => li.textContent);
    expect(items).toEqual(["brick-a@2 (details not recorded)", "brick-b@4 (details not recorded)"]);
  });

  it("focus follows the acknowledgement: the panel heading while a brick is still refused, then the acknowledged banner", async () => {
    mockStudio({ planRefuses: true });
    render(planSheet("preview"));
    await screen.findByTestId("deploy-plan-upgrade-ack");
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-a"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() => expect(screen.queryByTestId("deploy-plan-upgrade-ack-row-brick-a")).toBeNull());
    await waitFor(() => expect(document.activeElement?.tagName).toBe("H4"));
    expect(screen.getByTestId("deploy-plan-upgrade-ack").contains(document.activeElement)).toBe(true);
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-b"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("deploy-plan-acknowledged-upgrades")));
  });

  it("acknowledgements do not survive a switch to another project (the shell opens a new sheet)", async () => {
    const calls = mockStudio({ planRefuses: true });
    const { rerender } = render(planSheet("preview"));
    await screen.findByTestId("deploy-plan-upgrade-ack");
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-a"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await screen.findByTestId("deploy-plan-upgrade-ack-sent");

    rerender(planSheet("preview", "other-app", "other"));
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(3));
    await screen.findByTestId("deploy-plan-upgrade-ack-row-brick-a"); // asked again, nothing acknowledged
    expect(screen.queryByTestId("deploy-plan-upgrade-ack-sent")).toBeNull();
    expect(calls.at(-1)?.body.acknowledgeUpgrades).toBeUndefined();
  });

  it("a deploy refusal stays to be acknowledged when the plan loads again, and blocks Deploy", async () => {
    mockStudio({ planRefuses: false });
    const client = sheetClient();
    render(
      <QueryClientProvider client={client}>
        <DeployPlanSheet open project="acme-saas" orgId="org_acme" envName="preview" onClose={() => {}} onFix={() => {}} />
      </QueryClientProvider>,
    );
    await screen.findByTestId("deploy-plan-counts");
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await screen.findByTestId("deploy-plan-upgrade-ack");
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
    await client.refetchQueries({ queryKey: ["p", "acme-saas", "deploy-plan"] });
    expect(screen.getByTestId("deploy-plan-upgrade-ack")).toBeTruthy();
    expect(screen.getByTestId("deploy-plan-upgrade-ack-confirm").textContent).toBe("Acknowledge and deploy to Preview");
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
  });

  it("an answer to an older dry run is dropped (the deploy plan's answers are kept per acknowledgement set by its query key)", async () => {
    // the rollback: the first target's review answers late with a refusal, after the second target's review
    let releaseDry: (r: Response) => void = () => {};
    let dryCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/rollback")) return json({});
      dryCalls += 1;
      if (dryCalls === 1) return new Promise<Response>((resolve) => (releaseDry = resolve));
      return json({
        ok: true,
        dryRun: true,
        rollbackFromDeploymentId: "dep_8",
        targetDeploymentId: "dep_4",
        project: "acme-saas",
        orgId: "org_acme",
        envName: "preview",
        reusedCachedBuild: true,
        assembleCount: 0,
        plan: plan("preview"),
      });
    });
    const target = (id: string) =>
      ({
        deployId: id,
        versionLabel: id,
        revision: 5,
        buildHash: "e".repeat(64),
        codeHash: "f".repeat(64),
        graphHash: "0".repeat(64),
      }) as unknown as EnvironmentDeploymentRecordPayload;
    const client = sheetClient();
    const { rerender } = render(rollbackSheet(target("dep_5"), client));
    await waitFor(() => expect(dryCalls).toBe(1));
    rerender(rollbackSheet(target("dep_4"), client));
    await screen.findByTestId("rollback-worker-diff-card");
    releaseDry(json(refusalFor([]), 422));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("rollback-upgrade-ack")).toBeNull();
    expect(screen.queryByTestId("rollback-error-banner")).toBeNull();
  });
});
