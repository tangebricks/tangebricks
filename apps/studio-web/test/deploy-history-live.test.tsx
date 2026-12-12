// @vitest-environment jsdom
// Story 13.4 (P0-5): when the newest deploy failed, it is never marked Live, on desktop or the phone; Live is the newest
// deploy that succeeded, Roll back is offered only on successful deploys before it, and a rollback starts from it.
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentDeploymentRecordPayload } from "../src/api.ts";
import { DeployHistory } from "../src/pages/deploys/deploy-history.tsx";
import { DeployHistoryPhone } from "../src/phone/deploys/history.tsx";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");

const dep = (version: number, revision: number, status: string, minutesAgo: number) =>
  ({
    deployId: `dep_${version}`,
    versionNumber: version,
    versionLabel: `v${version}`,
    revision,
    action: "deploy",
    status,
    actorId: "user_1",
    createdAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
    rollbackFromDeploymentId: null,
  }) as unknown as EnvironmentDeploymentRecordPayload;

/** Newest first: v4 failed, v3 succeeded (live), v2 cancelled, v1 succeeded (the rollback target). */
const LIST = [dep(4, 9, "failed", 5), dep(3, 8, "succeeded", 60), dep(2, 7, "cancelled", 120), dep(1, 6, "succeeded", 180)];
const read = { data: LIST, isPending: false, isError: false, error: null, isFetching: false, refetch: () => undefined };
const allowed = { allowed: true, reason: null };

afterEach(cleanup);

describe("Deploys history with a failed newest deploy (story 13.4)", () => {
  it("marks the newest successful deploy Live, offers Roll back only on the successful one before it, and starts from the live one", async () => {
    const onRollback = vi.fn();
    render(
      <DeployHistory
        env="production"
        deployments={read}
        userId="user_1"
        deployGate={allowed}
        rollbackGate={allowed}
        onDeploy={() => undefined}
        onRollback={onRollback}
        onOpenOverview={() => undefined}
        now={NOW}
      />,
    );
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(4);
    const live = rows.map((row) => within(row).queryByText("Live") !== null);
    expect(live).toEqual([false, true, false, false]);
    expect(within(rows[0]!).getByText("Failed")).toBeTruthy();
    expect(within(rows[2]!).getByText("Cancelled")).toBeTruthy();

    // No Roll back on the failed, the live or the cancelled deploy: only on v1, the last success before the live one.
    expect(screen.queryByRole("button", { name: "More actions for v4, r9" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More actions for v3, r8" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More actions for v2, r7" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "More actions for v1, r6" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Roll back to this" }));
    expect(onRollback).toHaveBeenCalledWith("production", LIST[3], LIST[1]);
  });

  it("the phone agrees: the failed newest deploy is not live, the newest success is", () => {
    render(<DeployHistoryPhone env="production" deployments={read} userId="user_1" now={NOW} />);
    expect(screen.getByTestId("phone-deploys-row-dep_4").getAttribute("data-live")).toBe("false");
    expect(screen.getByTestId("phone-deploys-row-dep_3").getAttribute("data-live")).toBe("true");
    expect(screen.getByTestId("phone-deploys-row-dep_2").getAttribute("data-live")).toBe("false");
    expect(within(screen.getByTestId("phone-deploys-row-dep_4")).getByText("Failed")).toBeTruthy();
    expect(within(screen.getByTestId("phone-deploys-row-dep_2")).getByText("Cancelled")).toBeTruthy();
  });

  it("with no successful deploy nothing is live and nothing can be rolled back to", () => {
    render(
      <DeployHistory
        env="production"
        deployments={{ ...read, data: [dep(2, 7, "failed", 5), dep(1, 6, "timed_out", 60)] }}
        userId="user_1"
        deployGate={allowed}
        rollbackGate={allowed}
        onDeploy={() => undefined}
        onRollback={() => undefined}
        onOpenOverview={() => undefined}
        now={NOW}
      />,
    );
    expect(screen.queryByText("Live")).toBeNull();
    expect(screen.queryByRole("button", { name: /More actions/ })).toBeNull();
    expect(screen.getByText("Timed out")).toBeTruthy();
  });
});
