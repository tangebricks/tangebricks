// @vitest-environment jsdom
// Story 11.5: the rollback sheet. The dry run comes first; the rollback is code only by default; "Restore data too" needs
// the environment's name typed; the confirm says why it can't run; a refusal is worded by the copy module and offers the
// dry run again; a sheet closed mid-rollback and opened again shows it running and sends no second one.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TIMED_JOBS_COPY } from "../src/copy/timed-jobs.ts";
import { DONE_NOT_RECORDED } from "../src/copy/deploys.ts";
import type { EnvironmentDeploymentRecordPayload, RollbackReviewPayload } from "../src/api.ts";
import { rollbackBlockedReason } from "../src/pages/deploys/rollback-face.ts";
import { RollbackSheet } from "../src/pages/deploys/rollback-sheet.tsx";
import { environmentsKey } from "../src/data/environments.ts";
import { useCloudflareConnect } from "../src/data/cloudflare-sign-in.ts";
import { useStudioStore } from "../src/store.ts";

const isDisabled = (el: HTMLElement) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const deployment = (id: string, version: string, revision: number) =>
  ({
    deployId: id,
    versionLabel: version,
    revision,
    buildHash: `${id}_build`.padEnd(64, "b"),
    codeHash: "c".repeat(64),
    graphHash: "g".repeat(64),
  }) as unknown as EnvironmentDeploymentRecordPayload;
const TARGET = deployment("dep_v1", "v1", 1);
const CURRENT = deployment("dep_v2", "v2", 2);
const OLDER = deployment("dep_v0", "v0", 0);

const plan = {
  worker: { scriptName: "px-acme-preview", currentCodeHash: "c2".repeat(32), nextCodeHash: "c1".repeat(32), currentGraphHash: null, nextGraphHash: null },
  d1: { databaseName: "px-acme-preview-db" },
  workflows: [{ workflowName: "Billing", action: "update" }],
  cronTriggers: { currentCrons: ["0 * * * *"], nextCrons: [] },
};

function review(over: Partial<RollbackReviewPayload["schema"]> = {}, restore = true): RollbackReviewPayload {
  return {
    kind: "code",
    dataKept: true,
    summary: "Code only: the data is kept.",
    schema: { migrationsSinceTarget: [], codeOnlyAllowed: true, note: "No database change since v1: older code runs on the current schema.", ...over },
    dataRestore: restore
      ? {
          available: true,
          restorePointDeploymentId: "dep_v1",
          takenAt: "2026-12-10T09:00:00.000Z",
          minutesAgo: 60,
          ago: "about 60 minutes ago",
          lossWindow: "Restoring data loses every write made since 09:00 UTC.",
        }
      : { available: false, code: "NO_RESTORE_POINT", reason: "No copy of the data was saved for that deploy." },
  };
}

const dryRun = (r: RollbackReviewPayload = review()) => ({
  ok: true,
  dryRun: true,
  rollbackFromDeploymentId: "dep_v2",
  targetDeploymentId: "dep_v1",
  project: "acme",
  orgId: "org_1",
  envName: "preview",
  reusedCachedBuild: true,
  assembleCount: 0,
  plan,
  rollback: r,
});

const rolledBack = (restored = false) => ({
  ...dryRun(),
  dryRun: undefined,
  deployId: "dep_v3",
  revision: 1,
  statusMessage: "Rolled back to r1",
  ...(restored ? { restoreData: { restored: true, fromDeploymentId: "dep_v1" } } : {}),
});

function sheet(client: QueryClient, open = true, target: EnvironmentDeploymentRecordPayload = TARGET) {
  return (
    <QueryClientProvider client={client}>
      <RollbackSheet open={open} project="acme" orgId="org_1" envName="preview" target={target} current={CURRENT} onClose={() => {}} />
    </QueryClientProvider>
  );
}
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function signIn(role: "owner" | "viewer" = "owner") {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
  });
}

beforeEach(() => signIn());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TIMED_JOBS = [{ id: "cron-alarms/due-schedules", does: "Calls the web addresses of the schedules saved in the app." }];
describe("the rollback sheet (story 11.5)", () => {
  it.each(["dry run", "answer"])("story 14.54: timed jobs that the %s names start only with the box ticked", async (from) => {
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.dryRun) return json({ ...dryRun(), timedJobs: { jobs: TIMED_JOBS, confirm: from === "dry run" } });
      sent.push(body);
      if (!body.confirmTimedJobs) return json({ ok: false, error: { code: "TIMED_JOBS_CONFIRMATION_REQUIRED", message: "m", timedJobs: TIMED_JOBS } }, 422);
      return json(rolledBack());
    });
    render(sheet(newClient()));
    const confirm = await screen.findByTestId("confirm-rollback-button");
    if (from === "answer") {
      await waitFor(() => expect(isDisabled(confirm)).toBe(false));
      expect(screen.queryByTestId("timed-jobs-confirm")).toBeNull();
      fireEvent.click(confirm);
    }
    const step = await screen.findByRole("group", { name: TIMED_JOBS_COPY.titles.rollback });
    expect(step.textContent).toContain(TIMED_JOBS[0]!.does);
    await waitFor(() => expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe(TIMED_JOBS_COPY.reason));
    expect(isDisabled(confirm)).toBe(true);
    if (from === "answer") expect(document.activeElement).toBe(step);
    fireEvent.click(screen.getByTestId("timed-jobs-confirm-checkbox"));
    fireEvent.click(confirm);
    await screen.findByTestId("rollback-success-banner");
    expect(sent.at(-1)).toMatchObject({ targetDeploymentId: "dep_v1", confirmTimedJobs: ["cron-alarms/due-schedules"] });
    expect(sent).toHaveLength(from === "answer" ? 2 : 1);
  });

  it("story 11.20: says the cached build is reused only when the dry run says so", async () => {
    // what the API sends: true when it found the target's stored build, false otherwise; an older answer may leave it out
    const { reusedCachedBuild: _sent, ...withoutField } = dryRun();
    for (const answer of [
      { ...dryRun(), reusedCachedBuild: false },
      withoutField,
      { ...dryRun(), reusedCachedBuild: false, plan: { ...plan, reusedCachedBuild: true } },
    ]) {
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(answer));
      const { unmount } = render(sheet(newClient()));
      const card = await screen.findByTestId("rollback-worker-diff-card");
      expect(card.textContent).not.toContain("Cached build reused");
      unmount();
      vi.restoreAllMocks();
    }
  });

  it("names each secret the rollback leaves as the app has it, before the confirm", async () => {
    const secretsLeft = [
      { name: "MAIL_KEY", ref: "sec_mail", savedFor: "production" },
      { name: "SMS_KEY", ref: "sec_sms", savedFor: null },
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ ...dryRun(), secretsLeft }));
    render(sheet(newClient()));
    const left = await screen.findByTestId("rollback-secrets-left");
    expect(left.textContent).toContain("MAIL_KEY: sec_mail is saved for production only");
    expect(left.textContent).toContain("SMS_KEY: sec_sms is no longer saved");
  });

  it("story 16.6: when the access to the account ended, the dry run offers Connect again", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ ok: false, error: { code: "CLOUDFLARE_ACCESS_ENDED", message: "x" } }, 403));
    const client = newClient();
    client.setQueryData(environmentsKey("acme"), {
      activeToken: null,
      environments: [{ envName: "preview", accountName: "Acme", target: { tokenRef: "tok_old" } }],
    });
    render(sheet(client));
    fireEvent.click(await screen.findByRole("button", { name: "Connect again" }));
    expect(useCloudflareConnect.getState().view).toMatchObject({ kind: "connect", replacing: { tokenRef: "tok_old" } });
    useCloudflareConnect.setState({ view: null });
  });

  it("shows the dry run before the confirm, then rolls the code back only, with the data kept", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let releaseDry: () => void = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      if (body.dryRun) {
        await new Promise<void>((resolve) => (releaseDry = resolve));
        return json(dryRun());
      }
      return json(rolledBack());
    });
    render(sheet(newClient()));
    // while the dry run runs, the confirm waits for it and says so
    await screen.findByTestId("rollback-plan-loading");
    expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("The dry run is still running");
    expect(screen.getByTestId("rollback-target-summary").textContent).toBe(`v1 · r1 (${TARGET.buildHash.slice(0, 10)})`);
    releaseDry();

    await screen.findByTestId("rollback-worker-diff-card");
    expect(screen.getByTestId("rollback-worker-diff-card").textContent).toContain("Cached build reused");
    expect(screen.getByTestId("rollback-workflows-diff-card").textContent).toContain("Billing (update)");
    expect(screen.getByTestId("rollback-code-only-card").textContent).toContain("the data is kept");
    expect(screen.getByRole("checkbox", { name: "Restore data too" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("Puts Preview back on v1 (r1). The data is kept.");

    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-success-banner").textContent).toContain("Rolled back to r1."));
    expect(screen.getByTestId("rollback-success-banner").textContent).toContain("rolled back from dep_v2");
    expect(screen.getByTestId("rollback-success-data").textContent).toBe("Code only: the data was kept.");
    expect(sent.filter((b) => !b.dryRun)).toEqual([{ targetDeploymentId: "dep_v1", orgId: "org_1", expectedCurrentDeploymentId: "dep_v2" }]);
    expect(screen.getByTestId("cancel-rollback-button").textContent).toBe("Close");
  });

  it("a rollback that worked but was not fully recorded says so, and says not to run it again", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      json((JSON.parse(String(init?.body ?? "{}")) as { dryRun?: boolean }).dryRun ? dryRun() : { ...rolledBack(), notRecorded: true }),
    );
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-success-banner").textContent).toContain("Rolled back to r1."));
    expect(document.body.textContent).toContain(DONE_NOT_RECORDED);
  });

  it("Restore data too stays disabled until the environment's name is typed, then sends the confirmation", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      return json(body.dryRun ? dryRun() : rolledBack(true));
    });
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    expect(screen.getByTestId("rollback-data-loss-window").textContent).toContain("Restoring data loses every write made since 09:00 UTC on 10 Dec 2026");
    fireEvent.click(screen.getByRole("checkbox", { name: "Restore data too" }));
    const confirm = screen.getByTestId("confirm-rollback-button");
    expect(confirm.textContent).toContain("Roll back and restore data to v1 (r1)");
    expect(isDisabled(confirm)).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("Type preview to confirm.");
    fireEvent.change(screen.getByLabelText("Type preview to confirm the data restore"), { target: { value: "production" } });
    expect(isDisabled(confirm)).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("That doesn't match. Type preview exactly to confirm.");
    fireEvent.change(screen.getByLabelText("Type preview to confirm the data restore"), { target: { value: "preview" } });
    expect(isDisabled(confirm)).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.getByTestId("rollback-success-data").textContent).toBe("The data was restored to the snapshot."));
    expect(sent.filter((b) => !b.dryRun)).toEqual([
      { targetDeploymentId: "dep_v1", restoreData: true, confirmDataLoss: "preview", orgId: "org_1", expectedCurrentDeploymentId: "dep_v2" },
    ]);
  });

  it("a refusal is worded by the copy module and offers the dry run again", async () => {
    let dryRuns = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.dryRun) {
        dryRuns += 1;
        return json(dryRun());
      }
      return json({ error: { code: "BUILD_NOT_FOUND", message: "artifact gone" } }, 404);
    });
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("failed"));
    expect(screen.getByTestId("rollback-progress").textContent).toContain("That build no longer exists.");
    expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("The last rollback didn't finish. Run the dry run again first");
    fireEvent.click(screen.getByRole("button", { name: "Run the dry run again" }));
    await waitFor(() => expect(dryRuns).toBe(2));
    await waitFor(() => expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(false));
  });

  it("closed mid-rollback and opened again, it shows the rollback running and sends no second one", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let release: () => void = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      if (body.dryRun) return json(dryRun());
      await new Promise<void>((resolve) => (release = resolve));
      return json(rolledBack());
    });
    const client = newClient();
    const first = render(sheet(client));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("rolling-back"));
    first.unmount();

    render(sheet(client));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("rolling-back"));
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("The rollback is running");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    release();
    // the sheet opened since follows that rollback to its answer, and offers no second one
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("rolled-back"));
    expect(screen.getByTestId("rollback-success-banner").textContent).toContain("rolled back from dep_v2");
    expect(screen.getByTestId("cancel-rollback-button").textContent).toBe("Close");
    expect(screen.queryByTestId("confirm-rollback-button")).toBeNull();
    expect(sent.filter((b) => !b.dryRun)).toHaveLength(1);
  });

  it("a rollback refused at the confirm for a major is sent again with the acknowledgement, with no new dry run", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const majorRefusal = {
      ok: false,
      error: {
        code: "UPGRADE_MAJOR_REQUIRES_ACK",
        message: "brick-a major upgrade needs acknowledgement",
        refusals: [{ code: "UPGRADE_MAJOR_REQUIRES_ACK", brick: "brick-a", from: "1.4.0", to: "2.0.0", acknowledge: "brick-a@2", message: "x" }],
        requiresAcknowledgement: ["brick-a@2"],
      },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      if (body.dryRun) return json(dryRun());
      return Array.isArray(body.acknowledgeUpgrades) ? json(rolledBack()) : json(majorRefusal, 422);
    });
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    const panel = await screen.findByTestId("rollback-upgrade-ack");
    expect(panel.textContent).toContain("brick-a: 1.4.0 → 2.0.0 (major)");
    expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).not.toBe("failed");
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("Acknowledge the major upgrades above first");
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-checkbox-brick-a"));
    expect(screen.getByTestId("rollback-upgrade-ack-confirm").textContent).toBe("Acknowledge and roll back");
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-confirm"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("rolled-back"));
    expect(sent.map((b) => [b.dryRun === true, b.acknowledgeUpgrades])).toEqual([
      [true, undefined],
      [false, undefined],
      [false, ["brick-a@2"]],
    ]);
  });

  it("says why it can't roll back: a refused target, and code only refused with no data to restore", async () => {
    let next = review({ rollbackAllowed: false, targetMigrationsMissing: ["0003_add.sql"] });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(dryRun(next)));
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toMatch(/needs database changes this environment doesn't have/);
    cleanup();

    next = review({ codeOnlyAllowed: false, migrationsSinceTarget: [{ name: "0002_drop.sql", additive: false, reason: "drops a column" }] }, false);
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    expect(screen.getByTestId("rollback-non-additive-migrations").textContent).toContain("0002_drop.sql: drops a column");
    expect(screen.getByTestId("rollback-data-restore-unavailable").textContent).toContain("No copy of the data was saved for that deploy.");
    expect(screen.queryByRole("checkbox", { name: "Restore data too" })).toBeNull();
    expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe(
      "The code can't go back on its own here, and the data can't be restored. Deploy a fix forward instead",
    );
  });

  it("after a failure the confirm waits for the fresh dry run, not the one it had", async () => {
    let releaseSecond: () => void = () => {};
    let dryRuns = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.dryRun) {
        dryRuns += 1;
        if (dryRuns === 2) await new Promise<void>((resolve) => (releaseSecond = resolve));
        return json(dryRun());
      }
      return json({ error: { code: "BUILD_NOT_FOUND", message: "gone" } }, 404);
    });
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("failed"));
    fireEvent.click(screen.getByRole("button", { name: "Run the dry run again" }));
    await waitFor(() => expect(dryRuns).toBe(2));
    expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("The dry run is still running");
    releaseSecond();
    await waitFor(() => expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(false));
  });

  it("a viewer's sheet asks for no dry run and says why it can't roll back", async () => {
    signIn("viewer");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(dryRun()));
    render(sheet(newClient()));
    expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toMatch(/.+/);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

const majorRefusal = {
  ok: false,
  error: {
    code: "UPGRADE_MAJOR_REQUIRES_ACK",
    message: "brick-a major upgrade needs acknowledgement",
    refusals: [{ code: "UPGRADE_MAJOR_REQUIRES_ACK", brick: "brick-a", from: "1.4.0", to: "2.0.0", acknowledge: "brick-a@2", message: "x" }],
    requiresAcknowledgement: ["brick-a@2"],
  },
};

describe("the rollback sheet: review fixes (story 11.5)", () => {
  it("opened on another target while a rollback runs, it names the one running, blocks the confirm, and adopts nothing", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let release: () => void = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      if (body.dryRun) return json({ ...dryRun(), targetDeploymentId: body.targetDeploymentId });
      await new Promise<void>((resolve) => (release = resolve));
      return json(majorRefusal, 422);
    });
    const client = newClient();
    const first = render(sheet(client));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("rolling-back"));
    first.unmount();

    // the history row of another deploy: its sheet describes that one, and names the rollback that runs
    render(sheet(client, true, OLDER));
    await screen.findByTestId("rollback-worker-diff-card");
    expect(screen.getByTestId("rollback-other-running").textContent).toBe("A rollback of Preview to v1 (r1) is running. This one can start when it finishes.");
    expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).not.toBe("rolling-back");
    expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(true);
    expect(screen.getByTestId("rollback-confirm-reason").textContent).toBe("Another rollback of this environment is running");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    release();
    // the other target's refusal for a major is not this sheet's: no panel to acknowledge it with
    await waitFor(() => expect(screen.queryByTestId("rollback-other-running")).toBeNull());
    expect(screen.queryByTestId("rollback-upgrade-ack")).toBeNull();
    await waitFor(() => expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(false));
    expect(sent.filter((b) => !b.dryRun).map((b) => b.targetDeploymentId)).toEqual(["dep_v1"]);
  });

  it("acknowledging a refused rollback resends that request as it was; a data choice ticked since goes through the confirm again", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      if (body.dryRun) return json(dryRun());
      return Array.isArray(body.acknowledgeUpgrades) ? json(rolledBack(body.restoreData === true)) : json(majorRefusal, 422);
    });
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await screen.findByTestId("rollback-upgrade-ack");
    // refused code only; the data restore ticked and typed since
    fireEvent.click(screen.getByRole("checkbox", { name: "Restore data too" }));
    fireEvent.change(screen.getByTestId("rollback-confirm-data-input"), { target: { value: "preview" } });
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-checkbox-brick-a"));
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-confirm"));
    await screen.findByTestId("rollback-choice-changed");
    // nothing sent at the acknowledgement: the dry run runs with it, then the confirm (the normal gate) sends it
    await waitFor(() => expect(sent.filter((b) => b.dryRun && Array.isArray(b.acknowledgeUpgrades))).toHaveLength(1));
    expect(sent.filter((b) => !b.dryRun)).toHaveLength(1);
    await waitFor(() => expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(false));
    expect(screen.getByTestId("confirm-rollback-button").textContent).toContain("Roll back and restore data to v1 (r1)");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("rolled-back"));
    expect(sent.filter((b) => !b.dryRun)).toEqual([
      { targetDeploymentId: "dep_v1", orgId: "org_1", expectedCurrentDeploymentId: "dep_v2" },
      {
        targetDeploymentId: "dep_v1",
        restoreData: true,
        confirmDataLoss: "preview",
        orgId: "org_1",
        acknowledgeUpgrades: ["brick-a@2"],
        expectedCurrentDeploymentId: "dep_v2",
      },
    ]);
  });

  it("a refused data restore unticked since is not sent again with the data: the confirm sends the code only", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push(body);
      if (body.dryRun) return json(dryRun());
      return Array.isArray(body.acknowledgeUpgrades) ? json(rolledBack(body.restoreData === true)) : json(majorRefusal, 422);
    });
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByRole("checkbox", { name: "Restore data too" }));
    fireEvent.change(screen.getByTestId("rollback-confirm-data-input"), { target: { value: "preview" } });
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await screen.findByTestId("rollback-upgrade-ack");
    fireEvent.click(screen.getByRole("checkbox", { name: "Restore data too" }));
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-checkbox-brick-a"));
    fireEvent.click(screen.getByTestId("rollback-upgrade-ack-confirm"));
    await screen.findByTestId("rollback-choice-changed");
    await waitFor(() => expect(isDisabled(screen.getByTestId("confirm-rollback-button"))).toBe(false));
    expect(sent.filter((b) => !b.dryRun)).toHaveLength(1);
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("rolled-back"));
    expect(screen.getByTestId("rollback-success-data").textContent).toBe("Code only: the data was kept.");
    expect(sent.filter((b) => !b.dryRun)).toEqual([
      { targetDeploymentId: "dep_v1", restoreData: true, confirmDataLoss: "preview", orgId: "org_1", expectedCurrentDeploymentId: "dep_v2" },
      { targetDeploymentId: "dep_v1", orgId: "org_1", acknowledgeUpgrades: ["brick-a@2"], expectedCurrentDeploymentId: "dep_v2" },
    ]);
  });

  it("shows what the dry run found live, and runs the dry run again when another deploy went live since (409)", async () => {
    let dryRuns = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.dryRun) {
        dryRuns += 1;
        return json(dryRuns === 1 ? dryRun() : { ...dryRun(), rollbackFromDeploymentId: "dep_v9", currentRevision: 3 });
      }
      return json({ ok: false, error: { code: "ROLLBACK_LIVE_CHANGED", message: "newer deploy", currentDeploymentId: "dep_v9" } }, 409);
    });
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    expect(screen.getByTestId("rollback-current-summary").textContent).toBe(`v2 · r2 (${CURRENT.buildHash.slice(0, 10)})`);
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("failed"));
    expect(screen.getByTestId("rollback-progress").textContent).toContain("Another deploy went live since this rollback's dry run.");
    await waitFor(() => expect(dryRuns).toBe(2));
    // the deploy live now is the dry run's answer, not the page's history
    await waitFor(() => expect(screen.getByTestId("rollback-current-summary").textContent).toBe("dep_v9 · r3"));
  });

  it("a rollback whose code went back but whose data restore failed or is unknown says so, and refreshes what is live", async () => {
    let answer: Record<string, unknown> = {
      ok: false,
      error: { code: "DATA_RESTORE_FAILED", message: "x", codeRolledBack: true, dataRestored: false, deployId: "dep_v3" },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return body.dryRun ? json(dryRun()) : json(answer, 502);
    });
    const updated = vi.fn();
    window.addEventListener("studio:environments-updated", updated);
    try {
      render(sheet(newClient()));
      await screen.findByTestId("rollback-worker-diff-card");
      fireEvent.click(screen.getByRole("checkbox", { name: "Restore data too" }));
      fireEvent.change(screen.getByTestId("rollback-confirm-data-input"), { target: { value: "preview" } });
      fireEvent.click(screen.getByTestId("confirm-rollback-button"));
      await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("failed"));
      expect(screen.getByTestId("rollback-progress").textContent).toContain("Rolled back to r1; the data was not restored.");
      expect(updated).toHaveBeenCalledTimes(1);
      cleanup();

      answer = {
        ok: false,
        error: {
          code: "DATA_RESTORE_STATE_UNKNOWN",
          message: "x",
          codeRolledBack: true,
          dataRestored: "unknown",
          previous_bookmark: "bm-before",
          deployId: "dep_v3",
        },
      };
      render(sheet(newClient()));
      await screen.findByTestId("rollback-worker-diff-card");
      fireEvent.click(screen.getByRole("checkbox", { name: "Restore data too" }));
      fireEvent.change(screen.getByTestId("rollback-confirm-data-input"), { target: { value: "preview" } });
      fireEvent.click(screen.getByTestId("confirm-rollback-button"));
      await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("failed"));
      expect(screen.getByTestId("rollback-progress").textContent).toContain("Rolled back to r1; whether the data was restored is unknown.");
      expect(screen.getByTestId("rollback-progress").textContent).toContain("bm-before");
      expect(screen.getByTestId("rollback-progress").textContent).toContain("Run the rollback's dry run again");
      expect(updated).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("studio:environments-updated", updated);
    }
  });

  it("a rollback whose data restore failed and whose code was put back does not say the code went back", async () => {
    const error = { code: "DATA_RESTORE_FAILED", message: "x", codeRolledBack: false, dataRestored: false };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return body.dryRun ? json(dryRun()) : json({ ok: false, error }, 502);
    });
    render(sheet(newClient()));
    await screen.findByTestId("rollback-worker-diff-card");
    fireEvent.click(screen.getByTestId("confirm-rollback-button"));
    await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("failed"));
    expect(screen.getByTestId("rollback-progress").textContent).toContain("was put back");
    expect(screen.getByTestId("rollback-progress").textContent).not.toContain("rollback stands");
  });

  it("a rollback that was not recorded says what was made, does not tell to deploy, and refreshes what is live", async () => {
    const message = "The app was changed in the Cloudflare account Acme (acc).";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return body.dryRun ? json(dryRun()) : json({ ok: false, error: { code: "DEPLOYMENT_SAVE_FAILED", message } }, 500);
    });
    const updated = vi.fn();
    window.addEventListener("studio:environments-updated", updated);
    try {
      render(sheet(newClient()));
      await screen.findByTestId("rollback-worker-diff-card");
      fireEvent.click(screen.getByTestId("confirm-rollback-button"));
      await waitFor(() => expect(screen.getByTestId("rollback-sheet").getAttribute("data-state")).toBe("failed"));
      const shown = screen.getByTestId("rollback-progress").textContent;
      expect(shown).toContain(message);
      expect(shown).toContain("deployments first");
      expect(shown).not.toContain("Deploy again");
      expect(updated).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("studio:environments-updated", updated);
    }
  });
});

describe("rollbackBlockedReason", () => {
  const base = {
    roleReason: null,
    dryRunPending: false,
    dryRunFailed: false,
    running: false,
    failed: false,
    review: review(),
    pendingMajors: 0,
    restoreData: false,
    typed: "",
    envName: "preview",
  };
  it("says why in the order a person fixes things, and nothing when the rollback can run", () => {
    expect(rollbackBlockedReason(base)).toBeNull();
    expect(rollbackBlockedReason({ ...base, roleReason: "Only owners can roll back" })).toBe("Only owners can roll back");
    expect(rollbackBlockedReason({ ...base, otherRunning: true })).toBe("Another rollback of this environment is running");
    expect(rollbackBlockedReason({ ...base, review: review({ rollbackAllowed: false }) })).toMatch(/needs database changes/);
    expect(rollbackBlockedReason({ ...base, pendingMajors: 1 })).toBe("Acknowledge the major upgrades above first");
    expect(rollbackBlockedReason({ ...base, review: review({ codeOnlyAllowed: false }) })).toMatch(/Tick Restore data too/);
    expect(rollbackBlockedReason({ ...base, review: review({ codeOnlyAllowed: false }), restoreData: true, typed: "preview" })).toBeNull();
    expect(rollbackBlockedReason({ ...base, restoreData: true, typed: "preview " })).toBe("That doesn't match. Type preview exactly to confirm.");
  });
});
