// Story 11.1: what the Deploys page shows for each environment, from the API's answers.
import { describe, expect, it } from "vitest";
import type { EnvironmentDeploymentRecordPayload, ProjectDeployEnvironmentRecord } from "../src/api.ts";
import {
  actionWord,
  environmentHealth,
  environmentMeta,
  healthFromSummary,
  liveDeployment,
  previousDeployment,
  relativeAge,
  resultFace,
  sandboxHealth,
  sandboxMeta,
} from "../src/pages/deploys/deploy-face.ts";

const summary = (requestCount: number, error5xxCount: number, totalRuns = 0, failedRuns = 0) => ({
  requestCount,
  error5xxCount,
  workflows: { totalRuns, succeededRuns: totalRuns - failedRuns, failedRuns },
});

const record = (patch: Partial<ProjectDeployEnvironmentRecord> = {}): ProjectDeployEnvironmentRecord => ({
  projectId: "p1",
  orgId: "org_1",
  envName: "production",
  target: { type: "byoc", accountId: "acct", tokenRef: "tok", envName: "production" },
  accountName: "Acme",
  deployedRev: 12,
  buildHash: "b",
  codeHash: "c",
  graphHash: "g",
  status: "active",
  updatedAt: "2026-12-09T10:00:00.000Z",
  ...patch,
});

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

describe("deploy face (story 11.1)", () => {
  it("words health from the summary: quiet, healthy, degraded, failing", () => {
    expect(healthFromSummary(summary(0, 0)).word).toBe("No traffic yet");
    expect(healthFromSummary(summary(200, 0)).word).toBe("Healthy");
    expect(healthFromSummary(summary(200, 1))).toMatchObject({ word: "Degraded", status: "warn" });
    expect(healthFromSummary(summary(200, 10))).toMatchObject({ word: "Failing", status: "danger" });
    expect(healthFromSummary(summary(0, 0, 10, 1)).word).toBe("Degraded");
    expect(healthFromSummary(summary(0, 0, 10, 2)).word).toBe("Failing");
  });

  it("says Not deployed without a revision, and checking, unknown or the summary's word with one", () => {
    expect(environmentHealth(undefined, { isError: false, isPending: true }).word).toBe("Not deployed");
    expect(environmentHealth(record({ deployedRev: null }), { isError: false, isPending: true }).word).toBe("Not deployed");
    expect(environmentHealth(record(), { isError: false, isPending: true }).word).toBe("Checking health");
    expect(environmentHealth(record(), { isError: true, isPending: false }).word).toBe("Health unknown");
    expect(environmentHealth(record(), { data: { window: "24h", generatedAt: "", ...summary(5, 0) }, isError: false, isPending: false }).word).toBe("Healthy");
  });

  it("words the sandbox's state as its health and meta", () => {
    const base = {
      sandboxId: "s",
      projectId: "p1",
      orgId: "org_1",
      previewUrl: "",
      buildHash: "",
      codeHash: "",
      graphHash: "",
      revision: 3,
      createdAt: "",
      expiresAt: "",
      remainingDays: 6.4,
      dailyRequestCount: 0,
      dailyRequestLimit: 0,
      d1RowCount: 0,
      d1RowLimit: 0,
    };
    expect(sandboxHealth(null).word).toBe("Not deployed");
    expect(sandboxHealth({ ...base, status: "active" })).toMatchObject({ word: "Running", status: "ok" });
    expect(sandboxHealth({ ...base, status: "expired" }).word).toBe("Expired");
    expect(sandboxHealth({ ...base, status: "promoted" }).word).toBe("Moved to your account");
    expect(sandboxMeta({ ...base, status: "active" })).toEqual(["Expires in 6 days"]);
    expect(sandboxMeta(null)).toEqual(["Try your app from Overview to start one."]);
  });

  it("builds the meta line: when it was deployed, and what is not live yet", () => {
    expect(environmentMeta(record({ deployedAt: "2026-12-09T11:55:00.000Z" }), 15, NOW)).toEqual(["Deployed 5 min ago", "3 changes not live"]);
    expect(environmentMeta(record({ deployedAt: "2026-12-09T09:00:00.000Z" }), 12, NOW)).toEqual(["Deployed 3 h ago", "Up to date"]);
    expect(environmentMeta(record({ deployedAt: "2026-12-09T09:00:00.000Z" }), 13, NOW)).toEqual(["Deployed 3 h ago", "1 change not live"]);
    expect(environmentMeta(undefined, 3, NOW)).toEqual(["Nothing is deployed here yet."]);
    expect(relativeAge("2026-12-07T12:00:00.000Z", NOW)).toBe("2 d ago");
  });

  it("rolls a card back to the deploy before the live one, and words actions and results", () => {
    const dep = (deployId: string, status = "succeeded") => ({ deployId, status }) as EnvironmentDeploymentRecordPayload;
    expect(previousDeployment([dep("d2"), dep("d1")])?.deployId).toBe("d1");
    expect(previousDeployment([dep("d2")])).toBeNull();
    expect(previousDeployment(undefined)).toBeNull();
    // story 13.4: a failed newest deploy is not live; the target is the last success before the live one, never a failure
    expect(previousDeployment([dep("d4", "failed"), dep("d3"), dep("d2", "cancelled"), dep("d1")])?.deployId).toBe("d1");
    expect(liveDeployment([dep("d4", "failed"), dep("d3"), dep("d1")])?.deployId).toBe("d3");
    expect(previousDeployment([dep("d2"), dep("d1", "failed")])).toBeNull();
    expect(actionWord("")).toBe("Deploy");
    expect(actionWord("promote")).toBe("Promote");
    expect(actionWord("promote_to_byoc")).toBe("Moved to your account");
    expect(actionWord("re_deploy")).toBe("Re deploy");
    expect(resultFace("succeeded")).toEqual({ status: "ok", word: "Succeeded" });
    expect(resultFace("failed")).toEqual({ status: "danger", word: "Failed" });
  });

  it("calls only a status that says it worked a success; an unknown or empty one is neutral Unknown (story 13.4)", () => {
    expect(resultFace("success")).toEqual({ status: "ok", word: "Succeeded" });
    expect(resultFace("live")).toEqual({ status: "ok", word: "Succeeded" });
    expect(resultFace("cancelled")).toEqual({ status: "neutral", word: "Cancelled" });
    expect(resultFace("timed_out")).toEqual({ status: "warn", word: "Timed out" });
    // the same failures History counts as failed (P0-4: they read neutral here before)
    for (const status of ["error", "errored", "refused"]) expect(resultFace(status)).toEqual({ status: "danger", word: "Failed" });
    expect(resultFace("rolled_back")).toEqual({ status: "neutral", word: "Unknown" });
    expect(resultFace("")).toEqual({ status: "neutral", word: "Unknown" });
  });
});
