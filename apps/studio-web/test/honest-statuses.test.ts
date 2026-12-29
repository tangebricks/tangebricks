// Story 13.4: every page reads its statuses from the one table, so History, Deploys, Overview, Monitor, Connections,
// the Inbox and the phone agree on each state, and a state Studio doesn't know reads "Unknown", never success or live.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEPLOY_AUDIT_STATUSES } from "../../studio-api/src/rollback-target.ts";
import type { ApprovalRequestRecord, EnvironmentHealthPayload, StudioSandboxSummaryPayload } from "../src/api.ts";
import { effectiveStatus } from "../src/data/approvals.ts";
import type { TimelineDeploy } from "../src/data/timeline.ts";
import { cloudflareFace } from "../src/pages/connections/secret-face.ts";
import { healthFromSummary, resultFace, sandboxHealth } from "../src/pages/_shared/deploy-face.ts";
import { deployOutcome, deployResult, deployTitle } from "../src/pages/_shared/history-items.ts";
import { statusFace } from "../src/pages/_shared/status-map.ts";
import { activityTitle } from "../src/pages/_shared/overview-state.ts";
import { runFace } from "../src/pages/_shared/run-words.ts";
import { approvalOutcome } from "../src/pages/inbox/approvals.ts";
import { healthCards } from "../src/pages/monitor/health-face.ts";
import { workflowName } from "../src/pages/monitor/runs-face.tsx";

const STUDIO_API_SRC = join(import.meta.dirname, "../../studio-api/src");

const deploy = (status: string, action = "environment.deploy"): TimelineDeploy => ({
  kind: "deploy",
  id: `deploy:d_${status}`,
  at: "2026-12-11T10:00:00.000Z",
  actor: { type: "human", id: "user:u1" },
  authorKey: "user:u1",
  deployId: `d_${status}`,
  revision: 4,
  env: "production",
  status,
  action,
});

describe("History's deploy titles and tags (P0-4)", () => {
  it.each([
    ["succeeded", "Deployed revision 4 to production", "Rolled back production to revision 4"],
    ["failed", "Deploying revision 4 to production failed", "Rolling back production to revision 4 failed"],
    ["errored", "Deploying revision 4 to production failed", "Rolling back production to revision 4 failed"],
    ["running", "Deploying revision 4 to production", "Rolling back production to revision 4"],
    ["pending", "Deploying revision 4 to production", "Rolling back production to revision 4"],
    ["cancelled", "Deploying revision 4 to production was cancelled", "Rolling back production to revision 4 was cancelled"],
    ["timed_out", "Deploying revision 4 to production timed out", "Rolling back production to revision 4 timed out"],
    ["rolled_sideways", "Deploying revision 4 to production ended in an unknown state", "Rolling back production to revision 4 ended in an unknown state"],
    ["", "Deploying revision 4 to production ended in an unknown state", "Rolling back production to revision 4 ended in an unknown state"],
    ["forbidden", "Deploying revision 4 to production was refused", "Rolling back production to revision 4 was refused"],
    ["validation_failed", "Deploying revision 4 to production was refused", "Rolling back production to revision 4 was refused"],
  ])("a %j deploy is titled for how it ended, in History and on Overview", (status, title, rollbackTitle) => {
    expect(deployTitle(deploy(status))).toBe(title);
    expect(activityTitle(deploy(status))).toBe(title);
    expect(deployTitle(deploy(status, "deploy.rollback"))).toBe(rollbackTitle);
  });

  it("only a deploy that succeeded is titled Deployed, and only it goes without a tag", () => {
    for (const status of ["failed", "cancelled", "timed_out", "running", "mystery", ""]) {
      expect(deployTitle(deploy(status)), status).not.toMatch(/^Deployed/);
      expect(deployOutcome(deploy(status)), status).not.toBeNull();
    }
    expect(deployOutcome(deploy("succeeded"))).toBeNull();
  });

  it("the detail tag is never a green Done for a deploy that did not succeed", () => {
    expect(deployResult(deploy("succeeded"))).toEqual({ status: "ok", word: "Succeeded" });
    expect(deployResult(deploy("cancelled"))).toEqual({ status: "neutral", word: "Cancelled" });
    expect(deployResult(deploy("timed_out"))).toEqual({ status: "warn", word: "Timed out" });
    expect(deployResult(deploy("mystery"))).toEqual({ status: "neutral", word: "Unknown" });
  });

  it.each([
    "succeeded",
    "success",
    "forbidden",
    "validation_failed",
    "failed",
    "error",
    "errored",
    "refused",
    "rejected",
    "running",
    "pending",
    "cancelled",
    "timed_out",
    "",
    "mystery",
  ])("History and Deploys agree on a %j deploy", (status) => {
    expect(deployResult(deploy(status))).toEqual(resultFace(status));
  });
});

describe("every status studio-api records for a deploy has a row (story 13.4)", () => {
  // The audit entries History shows as deploys (index.ts's history feed): environment.deploy, .promote and .rollback.
  const DEPLOY_ACTIONS = ["environment.deploy", "environment.promote", "environment.rollback"];

  it.each([...DEPLOY_AUDIT_STATUSES])("%j reads as a known deploy status, never live, a success only when it succeeded", (status) => {
    const face = statusFace("deploy", status);
    expect(face.known).toBe(true);
    expect(face.live).toBe(false);
    expect(face.success).toBe(status === "succeeded");
    expect(deployTitle(deploy(status))).not.toMatch(/unknown state/);
  });

  it("the list is every status studio-api writes for those actions", () => {
    const written = new Set<string>();
    // every source file: a route that moves out of index.ts is still read
    const files = readdirSync(STUDIO_API_SRC, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
    expect(files).toContain("index.ts");
    for (const file of files) {
      const source = readFileSync(join(STUDIO_API_SRC, file), "utf8");
      // each audit write, from its call to the end of its object
      for (const call of source.split(/recordStudioAuditLog\(|await record\(/).slice(1)) {
        const entry = call.slice(0, call.indexOf("});"));
        const action = /action:\s*([^,\n]+)/.exec(entry)?.[1] ?? "";
        if (!DEPLOY_ACTIONS.some((a) => action.includes(`"${a}"`))) continue;
        const status = /status:\s*"([a-z_]+)"/.exec(entry);
        expect(status, `a deploy audit write whose status is not a literal: ${entry.slice(0, 200)}`).not.toBeNull();
        written.add(status![1]!);
      }
    }
    expect([...written].sort()).toEqual([...DEPLOY_AUDIT_STATUSES].sort());
  });
});

describe("unknown states read Unknown (P1-11)", () => {
  const sandbox = { status: "active", remainingDays: 3 } as StudioSandboxSummaryPayload;

  it("an unknown sandbox status is not Running", () => {
    expect(sandboxHealth(sandbox)).toMatchObject({ word: "Running", status: "ok" });
    expect(sandboxHealth({ ...sandbox, status: "hibernating" as StudioSandboxSummaryPayload["status"] })).toMatchObject({
      word: "Health unknown",
      status: "neutral",
    });
  });

  it("an unknown Cloudflare token status is not Revoked", () => {
    expect(cloudflareFace({ status: "active" })).toEqual({ status: "ok", word: "Connected" });
    expect(cloudflareFace({ status: "revoked" })).toEqual({ status: "danger", word: "Revoked" });
    expect(cloudflareFace({ status: "suspended" as "active" })).toEqual({ status: "neutral", word: "Unknown" });
    expect(cloudflareFace(null)).toEqual({ status: "neutral", word: "Not connected" });
  });

  it("an unknown approval status is not pending, so no Approve or Reject is offered", () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const a = { approvalId: "a1", status: "paused", expiresAt: later, consumedAt: null } as unknown as ApprovalRequestRecord;
    expect(effectiveStatus(a, Date.now())).toBe("unknown");
    expect(approvalOutcome(a, Date.now())).toEqual({ status: "neutral", word: "Unknown" });
    expect(approvalOutcome({ ...a, status: "pending" }, Date.now())).toBeNull();
    expect(approvalOutcome({ ...a, status: "rejected" }, Date.now())).toEqual({ status: "neutral", word: "Rejected" });
  });

  it("an unknown run status is Unknown, not its raw word", () => {
    expect(runFace("succeeded")).toEqual({ status: "ok", word: "Succeeded" });
    expect(runFace("paused")).toEqual({ status: "neutral", word: "Unknown" });
  });
});

describe("Monitor never shows a missing number as 0 (P1-9) or a raw id (P1-7)", () => {
  const full: EnvironmentHealthPayload = {
    window: "24h",
    generatedAt: "2026-12-11T00:00:00.000Z",
    requestCount: 10,
    error5xxCount: 0,
    latencyP95Ms: 20,
    latencyP50Ms: 10,
    latencyP99Ms: 30,
    workflows: { totalRuns: 1, succeededRuns: 1, failedRuns: 0 },
    d1: { queryCount: 2, p50Ms: 1, p95Ms: 2, errorCount: 0 },
    queues: [],
  };

  it("a summary with no measures shows every card as an unknown dash, read out as Unknown", () => {
    const empty = { window: "24h", generatedAt: "2026-12-11T00:00:00.000Z" } as unknown as EnvironmentHealthPayload;
    for (const card of healthCards(empty)) {
      expect(card, card.id).toMatchObject({ value: "—", valueLabel: "Unknown", quiet: true });
      expect(card.status, card.id).toBeUndefined();
      expect(card.detail, card.id).not.toMatch(/^No /);
    }
    expect(healthFromSummary(empty)).toMatchObject({ word: "Health unknown", status: "neutral" });
  });

  it("only the missing measure is unknown; the rest keep their numbers", () => {
    const cards = Object.fromEntries(healthCards({ ...full, d1: undefined }).map((c) => [c.id, c]));
    expect(cards.database).toMatchObject({ value: "—", valueLabel: "Unknown" });
    expect(cards.requests).toMatchObject({ value: "10" });
    expect(cards.requests!.valueLabel).toBeUndefined();
    const noLatency = Object.fromEntries(healthCards({ ...full, latencyP95Ms: undefined }).map((c) => [c.id, c]));
    expect(noLatency.latency).toMatchObject({ value: "—", valueLabel: "Unknown" });
    // zero requests is a real zero: the dash for no latency there is the existing "nothing to time" one
    const quiet = Object.fromEntries(healthCards({ ...full, requestCount: 0, latencyP95Ms: undefined }).map((c) => [c.id, c]));
    expect(quiet.latency!.valueLabel).toBeUndefined();
  });

  it("a run's workflow is named, never shown by its wf_ id", () => {
    expect(workflowName([{ id: "wf_billing", name: "Billing" }], "wf_billing")).toBe("Billing");
    expect(workflowName([], "wf_e2e_workspace_seed")).toBe("Unknown workflow");
  });
});
