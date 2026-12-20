import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration from "../migrations/0001_audit_trail.sql?raw";
import { AuditTrailService } from "../src/index.ts";

// Story 4.29 (issue #177): the audit listing (the audit route and the CSV export read through it) retries a temporary
// D1 error; a permanent one is thrown as before.
const db = env.DB as D1Like;
const WS = "ws_aud_retry";

/** The real database, except that the next `times` reads of audit_events throw `message`. */
function flakyAuditReads(message: string, times: number): { db: D1Like; thrown: () => number } {
  let left = times;
  let thrown = 0;
  const failing = (stmt: object): object =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "bind") return (...args: unknown[]) => failing((value as (...a: unknown[]) => object).apply(target, args));
        return (...args: unknown[]) => {
          if (left > 0) {
            left--;
            thrown++;
            return Promise.reject(new Error(`D1_ERROR: ${message}`));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const flaky: D1Like = {
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return /^\s*select\b/i.test(sql) && /\bfrom\s+audit_events\b/i.test(sql) ? (failing(stmt) as typeof stmt) : stmt;
    },
    batch: (statements) => db.batch(statements),
    exec: (sql) => db.exec(sql),
  };
  return { db: flaky, thrown: () => thrown };
}

beforeEach(async () => {
  await db.prepare("DROP TABLE IF EXISTS audit_events").run();
  await applyMigration(db, migration);
  const service = new AuditTrailService(db);
  for (const action of ["member.invited", "role.updated"])
    await service.record({ workspaceId: WS, actorId: "usr_a", actorType: "user", action, targetType: "member", targetId: "usr_b" });
});

describe("audit listing on a temporary D1 error", () => {
  it("returns the events after one temporary error", async () => {
    const flaky = flakyAuditReads("Internal error in D1 DB storage caused object to be reset.", 1);
    const events = await new AuditTrailService(flaky.db).list(WS);
    expect(flaky.thrown()).toBe(1);
    expect(events.map((e) => e.action).sort()).toEqual(["member.invited", "role.updated"]);
  });

  it("the CSV export, which lists through it, recovers too", async () => {
    const flaky = flakyAuditReads("Network connection lost.", 1);
    const csv = await new AuditTrailService(flaky.db).exportCsv(WS);
    expect(flaky.thrown()).toBe(1);
    expect(csv).toContain("role.updated");
  });

  it("throws a permanent error after one read, unchanged", async () => {
    const flaky = flakyAuditReads("no such table: audit_events: SQLITE_ERROR", 5);
    await expect(new AuditTrailService(flaky.db).list(WS)).rejects.toThrow("no such table: audit_events");
    expect(flaky.thrown()).toBe(1);
  });
});
