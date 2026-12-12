// Story 13.4: the one status table. Every status of every kind has its row here, with its word, its tone and whether it
// counts as live or a success; anything else is neutral "Unknown", never live, never a success.
import { describe, expect, it } from "vitest";
import { STATUS_TABLE, deploySucceeded, liveDeployIndex, rollbackTarget, statusFace } from "../src/pages/_shared/status-map.ts";
import type { StatusKind } from "../src/pages/_shared/status-map.ts";

type Expected = [raw: string, status: string, word: string, live: boolean, success: boolean];

const CASES: Record<StatusKind, Expected[]> = {
  deploy: [
    ["pending", "info", "Waiting", false, false],
    ["queued", "info", "Waiting", false, false],
    ["running", "info", "Running", false, false],
    ["started", "info", "Running", false, false],
    ["in_progress", "info", "Running", false, false],
    ["succeeded", "ok", "Succeeded", false, true],
    ["failed", "danger", "Failed", false, false],
    ["error", "danger", "Failed", false, false],
    ["errored", "danger", "Failed", false, false],
    ["refused", "danger", "Failed", false, false],
    ["rejected", "danger", "Failed", false, false],
    ["forbidden", "danger", "Not allowed", false, false],
    ["validation_failed", "danger", "Refused", false, false],
    ["cancelled", "neutral", "Cancelled", false, false],
    ["canceled", "neutral", "Cancelled", false, false],
    ["timed_out", "warn", "Timed out", false, false],
    ["timeout", "warn", "Timed out", false, false],
  ],
  sandbox: [
    ["active", "ok", "Running", true, false],
    ["expired", "warn", "Expired", false, false],
    ["promoted", "neutral", "Moved to your account", false, false],
    ["destroyed", "neutral", "Deleted", false, false],
  ],
  token: [
    ["active", "ok", "Connected", true, false],
    ["expired", "warn", "Expired", false, false],
    ["revoked", "danger", "Revoked", false, false],
  ],
  approval: [
    ["pending", "info", "Waiting", false, false],
    ["approved", "ok", "Approved", false, true],
    ["consumed", "ok", "Used", false, true],
    ["rejected", "neutral", "Rejected", false, false],
    ["expired", "warn", "Expired", false, false],
  ],
  run: [
    ["queued", "neutral", "Queued", false, false],
    ["running", "info", "Running", true, false],
    ["succeeded", "ok", "Succeeded", false, true],
    ["failed", "danger", "Failed", false, false],
  ],
  step: [
    ["queued", "neutral", "Queued", false, false],
    ["running", "info", "Running", true, false],
    ["succeeded", "ok", "Ran", false, true],
    ["failed", "danger", "Failed", false, false],
    ["skipped", "neutral", "Skipped", false, false],
  ],
};

const UNKNOWN = { key: "unknown", status: "neutral", word: "Unknown", known: false, live: false, success: false };

describe("the status table (story 13.4)", () => {
  for (const kind of Object.keys(CASES) as StatusKind[]) {
    describe(kind, () => {
      it.each(CASES[kind])("%s reads %s %s (live %s, success %s)", (raw, status, word, live, success) => {
        expect(statusFace(kind, raw)).toEqual({ key: raw, status, word, known: true, live, success });
      });

      it("has a test for every row of its table", () => {
        expect(Object.keys(STATUS_TABLE[kind]).sort()).toEqual(CASES[kind].map(([raw]) => raw).sort());
      });

      it.each(["", "  ", "paused", "SOMETHING_NEW", "constructor", "__proto__"])("an unrecognised status %j is neutral Unknown", (raw) => {
        expect(statusFace(kind, raw)).toEqual(UNKNOWN);
      });

      it("a missing status is neutral Unknown", () => {
        expect(statusFace(kind, null)).toEqual(UNKNOWN);
        expect(statusFace(kind, undefined)).toEqual(UNKNOWN);
      });
    });
  }

  it("reads a status in any case, with spaces around it", () => {
    expect(statusFace("deploy", " Failed ")).toMatchObject({ key: "failed", word: "Failed", status: "danger" });
    expect(statusFace("token", "ACTIVE")).toMatchObject({ word: "Connected", live: true });
  });
});

describe("live deploys and rollback targets (story 13.4)", () => {
  const d = (id: string, status: string) => ({ deployId: id, status });

  it("only a deploy that succeeded counts as a success, as studio-api's rollback target check says", () => {
    expect(deploySucceeded("succeeded")).toBe(true);
    for (const status of ["success", "live", "failed", "forbidden", "validation_failed", "cancelled", "timed_out", "running", "pending", "", "weird"])
      expect(deploySucceeded(status), status).toBe(false);
  });

  it("live is the newest deploy that succeeded, never a newer failed, cancelled, running or unknown one", () => {
    expect(liveDeployIndex([d("a", "succeeded"), d("b", "succeeded")])).toBe(0);
    expect(liveDeployIndex([d("c", "failed"), d("b", "succeeded"), d("a", "succeeded")])).toBe(1);
    expect(liveDeployIndex([d("e", "cancelled"), d("d", "timed_out"), d("c", "running"), d("x", "mystery"), d("b", "succeeded")])).toBe(4);
    expect(liveDeployIndex([d("c", "failed")])).toBe(-1);
    expect(liveDeployIndex([])).toBe(-1);
  });

  it("Roll back goes to the last successful deploy before the live one, never a failed one", () => {
    // the newest failed: live is b, the target a
    expect(rollbackTarget([d("c", "failed"), d("b", "succeeded"), d("a", "succeeded")])?.deployId).toBe("a");
    // a failed deploy between the live one and the last success is skipped
    expect(rollbackTarget([d("d", "succeeded"), d("c", "failed"), d("b", "cancelled"), d("a", "succeeded")])?.deployId).toBe("a");
    // nothing to go back to
    expect(rollbackTarget([d("b", "succeeded"), d("a", "failed")])).toBeNull();
    expect(rollbackTarget([d("b", "failed"), d("a", "failed")])).toBeNull();
    expect(rollbackTarget([d("a", "succeeded")])).toBeNull();
    expect(rollbackTarget(undefined)).toBeNull();
  });
});
