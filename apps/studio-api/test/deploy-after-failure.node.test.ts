import { describe, expect, test } from "vitest";
import { WORKER, studioWithApp } from "./after-failure-studio.ts";
import type { Answer } from "./after-failure-studio.ts";

// What the next deploy does and says after one that stopped halfway (after-failure-studio.ts).

describe("a deploy after a failed one", { timeout: 120_000 }, () => {
  test("an app that still does not answer is not recorded as deployed", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    s.control.code = "v2";
    s.control.healthy = false;
    expect((await s.deploy()).body.error?.code).toBe("SMOKE_CHECK_FAILED");
    const again = await s.deploy();
    expect(again.body.error?.code, JSON.stringify(again.body).slice(0, 300)).toBe("SMOKE_CHECK_FAILED");
    s.control.healthy = true;
    const checks = s.control.checks;
    await s.ok(s.deploy());
    expect(s.control.checks).toBeGreaterThan(checks);
  });

  test("a secret put back to its old value reaches the app", async () => {
    const s = await studioWithApp();
    await s.store("cred_my_key", "value-old");
    await s.ok(s.bind("MY_KEY", "cred_my_key"));
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBe("value-old");
    await s.store("cred_my_key", "value-new");
    s.control.healthy = false;
    expect((await s.deploy()).status).toBe(502);
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBe("value-new");
    await s.store("cred_my_key", "value-old");
    s.control.healthy = true;
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBe("value-old");
  });

  test("a secret only a failed deploy added is removed when it is no longer chosen", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    await s.store("cred_my_key", "value-1");
    await s.ok(s.bind("MY_KEY", "cred_my_key"));
    s.control.healthy = false;
    expect((await s.deploy()).status).toBe(502);
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBe("value-1");
    await s.ok(s.unbind("MY_KEY"));
    s.control.healthy = true;
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBeUndefined();
  });
});

describe("what the platform sets itself", { timeout: 120_000 }, () => {
  test.each(["POC_ACCESS_KEY", "PX_TELEMETRY_SECRET", "PX_TELEMETRY_WEBHOOK_SECRET", "PX_PROJECT_ID", "DB"])(
    "%s can't be bound to a secret of the project",
    async (name) => {
      const s = await studioWithApp();
      await s.store("cred_mine", "chosen-by-the-project");
      const bound = await s.bind(name, "cred_mine");
      await s.deploy();
      expect(s.fake.secretOf(WORKER, name)).not.toBe("chosen-by-the-project");
      expect(bound.status, JSON.stringify(bound.body).slice(0, 200)).not.toBe(200);
    },
  );
});

describe("two deploys of one environment", { timeout: 120_000 }, () => {
  test("the second is refused while the first runs", async () => {
    const s = await studioWithApp();
    let second: Answer | undefined;
    s.control.onBundle = async () => {
      s.control.onBundle = async () => {};
      second = await s.deploy();
    };
    await s.ok(s.deploy());
    expect(second?.status, JSON.stringify(second?.body).slice(0, 300)).toBe(409);
    await s.ok(s.deploy());
  });
});
