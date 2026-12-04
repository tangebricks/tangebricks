// The legacy session-token sweep runs at most once per isolate, but only the fact that it finished is kept across
// requests, never the sweep's promise. On Workers a promise belongs to the request that created it: when that request
// is cancelled mid-sweep (a browser reload), its promise can never settle, and a shared one failed every later request
// in the isolate with "This promise was created by a request that has since ended" (HTTP 500 from studio-api).
import { describe, expect, test } from "vitest";
import { hashLegacySessionTokensOnce } from "../src/session-token-hash.ts";
import type { D1Like } from "../src/index.ts";

type Answer = "hang" | "fail" | "ok";

/** A database whose sweep SELECT answers as told, one answer per call; counts the SELECTs. */
function fakeDb(answers: Answer[]) {
  let selects = 0;
  const db = {
    prepare(sql: string) {
      const statement = {
        bind: () => statement,
        run: async () => ({ success: true, meta: { changes: 0 } }),
        all: () => {
          if (!sql.startsWith("SELECT")) return Promise.resolve({ results: [] });
          const answer = answers[selects] ?? "ok";
          selects += 1;
          if (answer === "hang") return new Promise<never>(() => {});
          if (answer === "fail") return Promise.reject(new Error("D1 unavailable"));
          return Promise.resolve({ results: [] });
        },
      };
      return statement;
    },
  };
  return { db: db as unknown as D1Like, selects: () => selects };
}

const settlesWithin = (p: Promise<unknown>, ms = 500) =>
  Promise.race([p.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

describe("hashLegacySessionTokensOnce: no promise shared across requests", () => {
  test("a sweep that never settles (its request ended) is not handed to the next caller, which runs its own", async () => {
    const { db, selects } = fakeDb(["hang", "ok"]);
    const abandoned = hashLegacySessionTokensOnce(db);
    const next = hashLegacySessionTokensOnce(db);
    expect(next).not.toBe(abandoned);
    expect(await settlesWithin(next)).toBe(true);
    expect(selects()).toBe(2);
  });

  test("after a sweep finishes, later calls in the isolate run no query", async () => {
    const { db, selects } = fakeDb(["ok"]);
    await hashLegacySessionTokensOnce(db);
    await hashLegacySessionTokensOnce(db);
    await hashLegacySessionTokensOnce(db);
    expect(selects()).toBe(1);
  });

  test("a failed sweep does not throw and is tried again on the next call", async () => {
    const { db, selects } = fakeDb(["fail", "ok"]);
    await expect(hashLegacySessionTokensOnce(db)).resolves.toBeUndefined();
    await hashLegacySessionTokensOnce(db);
    await hashLegacySessionTokensOnce(db);
    expect(selects()).toBe(2);
  });
});
