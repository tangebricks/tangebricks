// Story 14.55: a data restore whose answer is lost, through Studio's real Cloudflare client (Cloudflare is the fake). The live and
// the target migrations are the same, so only the row Studio writes just before the restore shows what happened.
import { describe, expect, it } from "vitest";
import { ACCOUNT, TOKEN, studioWithApp } from "./after-failure-studio.ts";

const RESTORE = { restoreData: true, confirmDataLoss: "preview" };
const ADDS = { name: "9950_invoices.sql", sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY);" };

describe("a data restore whose answer is lost", () => {
  it.each([
    ["it happened", true],
    ["it did not happen", false],
  ])("%s: said so, although the migrations are the same", async (_what, happened) => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    s.control.code = "v2";
    await s.ok(s.deploy("preview", { migrations: [ADDS] }));
    await s.ok(s.rollback(1, RESTORE));
    s.fake.fail({
      when: (method, path) => method === "POST" && path.endsWith("/time_travel/restore"),
      times: 1,
      respond: "network-error",
      afterHandling: happened,
    });
    const again = await s.rollback(2, RESTORE);
    if (happened) {
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toMatchObject({ restoreData: { restored: true, answerLost: true }, previous_bookmark: expect.any(String) });
    } else {
      expect(again.status, JSON.stringify(again.body)).toBe(502);
      expect(again.body.error).toMatchObject({ code: "DATA_RESTORE_FAILED", dataRestored: false });
    }
  });

  it("it lands a moment later: Studio looks again before it says anything", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    s.control.code = "v2";
    await s.ok(s.deploy("preview", { migrations: [ADDS] }));
    const isRestore = (method: string, path: string) => method === "POST" && path.endsWith("/time_travel/restore");
    let late: Request | undefined;
    s.fake.fail({
      when: (method, path) => isRestore(method, path) && late === undefined,
      times: 1,
      respond: "network-error",
    });
    s.control.onSleep = async () => {
      const asked = s.fake.requests.findLast((r) => isRestore(r.method, r.path));
      if (!asked || late) return;
      late = new Request(`https://api.cloudflare.com${asked.path.replace("{account}", ACCOUNT)}${asked.query}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect((await s.fake.fetch(late)).status).toBe(200);
    };
    const back = await s.rollback(1, RESTORE);
    expect(late).toBeDefined();
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body).toMatchObject({ restoreData: { restored: true, answerLost: true } });
  });
});
