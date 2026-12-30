// Story 14.15: a live payment key is refused however it is written, and every statement that writes rows meets the
// sandbox's storage limit.
import { describe, expect, it } from "vitest";
import { isLivePaymentCredential, wrapSandboxD1WithStorageCap } from "../src/sandbox-dispatcher.ts";
import { addsToStorage } from "../src/storage-writes.ts";

const LIVE = ["live", "0123456789"].join("_");
const SECRET = ["sk", "live", "0123456789"].join("_");

describe("a live payment key", () => {
  it.each([
    ["a zero-width space in front", `\u200b${LIVE}`],
    ["a byte order mark in front", `\ufeff${LIVE}`],
    ["a control character in front", `\u0001${LIVE}`],
    ["a soft hyphen inside", `li\u00adve${LIVE.slice(4)}`],
    ["Bearer in front", `Bearer ${LIVE}`],
    ["bearer and an unseen character", `bearer \u2060${LIVE}`],
    ["a whole header", `Authorization: Bearer ${LIVE}`],
    ["another scheme in front", `ApiKey ${LIVE}`],
    ["a scheme twice", `Bearer Bearer ${LIVE}`],
    ["Basic encoding", `Basic ${btoa(`${LIVE}:`)}`],
    ["quotes", `"${LIVE}"`],
    ["full-width letters", `\uff4c\uff49\uff56\uff45${LIVE.slice(4)}`],
  ])("of a payment app is refused with %s", (_how, value) => {
    expect(isLivePaymentCredential("conn:stripe:Payments", value).blocked).toBe(true);
  });

  it.each([
    ["an unseen character inside", `sk_li\u200bve${SECRET.slice(7)}`],
    ["Bearer and an unseen character inside", `Bearer sk\u200b${SECRET.slice(2)}`],
    ["Basic encoding", `Basic ${btoa(`${SECRET}:`)}`],
    ["words in front and an unseen character inside", `the key is sk_li\u200bve${SECRET.slice(7)}`],
    ["Basic encoding after another such word", `{"plan":"Basic plan","auth":"Basic ${btoa(`${SECRET}:`)}"}`],
    ["Bearer and a line break inside", `Bearer sk_li\nve${SECRET.slice(7)}`],
    ["a line break inside", `sk_live\n${SECRET.slice(7)}`],
  ])("with its own prefix is refused under any name with %s", (_how, value) => {
    expect(isLivePaymentCredential("anything", value).blocked).toBe(true);
  });

  it("test keys and other values pass", () => {
    for (const value of [
      `Bearer ${["sk", "test", "0123456789"].join("_")}`,
      "Bearer delivery_0123456789",
      "\u200bplain text",
      "alive_0123",
      "tokenlive_0123",
      "mode: live_off",
      "https://x.test/?view=live_mode",
      "Basic not-encoded!",
      '{ "live_mode": false }',
    ]) {
      expect(isLivePaymentCredential("conn:stripe:Payments", value).blocked, value).toBe(false);
    }
  });
});

describe("what adds to a sandbox database", () => {
  const writes = [
    "INSERT INTO t VALUES (1)",
    "WITH a AS (SELECT 1 AS n) INSERT INTO t SELECT n FROM a",
    "with recursive a(n) as (select 1 union all select n + 1 from a where n < 9) insert into t select n from a",
    "WITH a AS (SELECT '--' AS n) UPDATE t SET n = (SELECT n FROM a)",
    "WITH a AS (SELECT 1) REPLACE/**/INTO t SELECT * FROM a",
    "/* note */ -- more\n WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a",
    "SELECT 1; INSERT INTO t VALUES (1)",
    "CREATE TABLE copy AS SELECT * FROM t",
  ];
  const others = [
    "SELECT * FROM t",
    "WITH a AS (SELECT replace(n, 'a', 'b') AS n FROM t) SELECT replace(n, 'INSERT', 'UPDATE') FROM a",
    'WITH a AS (SELECT 1 AS "insert") SELECT "insert" FROM a -- INSERT',
    "WITH a AS (SELECT 1 AS n) DELETE FROM t WHERE n IN (SELECT n FROM a)",
    "DELETE FROM t",
    "CREATE TABLE t (n INTEGER, note TEXT DEFAULT 'AS')",
    "CREATE TRIGGER keep AFTER DELETE ON t BEGIN INSERT INTO log VALUES (1); END",
  ];
  it.each(writes)("counts: %s", (sql) => expect(addsToStorage(sql)).toBe(true));
  it.each(others)("does not count: %s", (sql) => expect(addsToStorage(sql)).toBe(false));

  it("a full database refuses such a statement, alone and in a batch", async () => {
    const ran: string[] = [];
    const statement = (sql: string): any => ({
      bind: () => statement(sql),
      run: async () => ran.push(sql),
      all: async () => ran.push(sql),
      first: async () => null,
    });
    const db = wrapSandboxD1WithStorageCap({ prepare: statement, batch: async (all: unknown[]) => all.map(() => ({ results: [] })) } as any, {
      maxRows: 10,
      initialRows: 10,
      initialBytes: 0,
    });
    const sql = writes[1]!;
    const refused = { code: "SANDBOX_STORAGE_CAP_EXCEEDED" };
    await expect(db.prepare(sql).run()).rejects.toMatchObject(refused);
    await expect(db.prepare(sql).all()).rejects.toMatchObject(refused);
    await expect(db.batch([db.prepare("DELETE FROM t"), db.prepare(sql)])).rejects.toMatchObject(refused);
    await db.prepare(others[1]!).all();
    expect(ran).toEqual([others[1]]);
  });
});
