import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { addressGroup } from "../src/address.ts";
import { TIMING, waitUntilSteady } from "../src/deploy-template.ts";
import { TRIAL_TERMS_VERSION } from "../src/env.ts";
import { ORIGIN, nameOf, newKey, startBackend } from "./support/harness.ts";
import { SECRET } from "./support/fake-cloudflare.ts";

type Backend = Awaited<ReturnType<typeof startBackend>>;
let backend: Backend;
const boot = async (...args: Parameters<typeof startBackend>) => (backend = await startBackend(...args));
afterEach(() => backend?.dispose());

/** Every secret of the trial, those the app was given included. */
const secretsOf = (b: Backend) => [
  ...Object.values(SECRET),
  ...b.cloudflare.seen.uploads.flatMap((u) => u.bindings.flatMap((x) => (x.type === "secret_text" ? [x.text!] : []))),
];
const found = (text: string, secrets: string[]) => secrets.filter((s) => text.includes(s));

describe("a trial from start to ready", () => {
  it("makes one account, reports each step as it happens, and gives the app, the claim link and the codes to its session", async () => {
    const b = await boot();
    let release!: () => void;
    b.cloudflare.options.holdDatabase = new Promise((resolve) => (release = resolve));
    const key = newKey();
    const started = await b.start(key);
    expect(started.status).toBe(202);
    expect(started.json).toMatchObject({ state: "working", template: "reference-ai-saas" });
    expect(started.json.steps.map((s: { status: string }) => s.status)).toContain("waiting");

    // Held inside the database call: that step runs, the ones before are done, the ones after have not begun.
    const middle = await b.until(key, (v) => v.steps[2].status === "running");
    expect(middle.steps.map((s: { status: string }) => s.status)).toEqual(["done", "done", "running", "waiting", "waiting", "waiting", "waiting", "waiting"]);
    expect(middle.claim).toBeUndefined();
    expect((await b.call("GET", "/v1/trial/codes", { key })).status).toBe(409);
    expect((await b.call("POST", "/v1/trial/forget", { key })).status).toBe(409);
    release();

    const ready = await b.ended(key);
    expect(ready.state).toBe("ready");
    expect(ready.steps.every((s: { status: string; startedAt: string; finishedAt: string }) => s.status === "done" && s.startedAt <= s.finishedAt)).toBe(true);
    expect(ready.app).toEqual({ url: `https://tangebricks-trial.${SECRET.subdomain}.workers.dev`, aiAvailable: true });
    expect(ready.claim).toEqual({ url: SECRET.claimUrl });
    expect(ready.secondsLeft).toBeGreaterThan(3500);
    expect(ready.secondsLeft).toBeLessThanOrEqual(3600);
    expect((await b.call("GET", "/v1/trial/codes", { key })).json).toEqual({
      codes: [{ email: "visitor@example.test", code: SECRET.code, sentAt: "2026-12-29T00:00:00.000Z" }],
    });

    const { seen } = b.cloudflare;
    expect(seen.creates).toBe(1);
    expect(seen.createBody).toMatchObject({
      acceptTermsOfService: "yes",
      termsOfService: "https://www.cloudflare.com/terms/",
      privacyPolicy: "https://www.cloudflare.com/privacypolicy/",
    });
    expect(seen.sql[0]).toContain("CREATE TABLE a (id INTEGER);\nINSERT INTO d1_migrations (name) VALUES ('0001_a.sql');");
    expect(seen.uploads).toHaveLength(1);
    expect(seen.uploads[0]!.bindings.map((x) => x.name)).toEqual(["DB", "BETTER_AUTH_SECRET", "POC_ACCESS_KEY", "ASSETS", "AI"]);
    // The early 401s were asked again; nothing sets a Cron Trigger.
    expect(seen.calls.filter((c) => c === "POST /accounts/<account>/d1/database")).toHaveLength(3);
    expect(seen.calls.filter((c) => c.includes("schedules"))).toEqual([]);
  });

  it("is ready only after a full quiet period: the misses of a new address start the wait again", async () => {
    const b = await boot();
    const key = newKey();
    await b.start(key);
    const ready = await b.ended(key);
    const check = ready.steps.at(-1);
    expect(b.cloudflare.polls()).toBeGreaterThan(6);
    expect(Date.parse(check.finishedAt) - Date.parse(check.startedAt)).toBeGreaterThanOrEqual(400);
  });

  it("fails, and says so, when the address never settles", async () => {
    const b = await boot();
    b.cloudflare.options.neverSteady = true;
    const key = newKey();
    await b.start(key);
    const failed = await b.ended(key);
    expect(failed).toMatchObject({ state: "failed", error: { code: "address_not_ready" } });
    expect(failed.steps.at(-1).status).toBe("failed");
    expect(failed.claim ?? failed.app).toBeUndefined();
  });

  it("deploys without Workers AI, and says so, when the account refuses it", async () => {
    const b = await boot();
    b.cloudflare.options.refuseAi = true;
    const key = newKey();
    await b.start(key);
    expect((await b.ended(key)).app.aiAvailable).toBe(false);
    expect(b.cloudflare.seen.uploads.map((u) => u.bindings.some((x) => x.type === "ai"))).toEqual([true, false]);
  });
});

describe("secrets", () => {
  it("are in no log, no error, and no other session's answer, and at rest are sealed or absent", async () => {
    const b = await boot();
    const key = newKey();
    const other = newKey();
    await b.start(key);
    await b.start(other, { ip: "198.51.100.1" });
    await b.ended(key);
    const theirs = await b.ended(other); // the fake has one account only, so this one fails with an answer full of secrets
    expect(theirs.state).toBe("failed");
    await b.call("GET", "/v1/trial/codes", { key });
    const secrets = secretsOf(b);
    expect(secrets.length).toBeGreaterThanOrEqual(7);

    expect(found(JSON.stringify(theirs), secrets)).toEqual([]);
    const strangers: Array<Record<string, string>> = [
      {},
      { authorization: `Bearer ${newKey()}` },
      { authorization: `Bearer ${nameOf(key).slice(0, 43)}` },
      { authorization: `Bearer ${key}x` },
    ];
    for (const [method, path] of [
      ["GET", "/v1/trial"],
      ["GET", "/v1/trial/codes"],
      ["POST", "/v1/trial/forget"],
    ] as const) {
      for (const headers of strangers) {
        const answer = await b.call(method, path, { headers });
        expect([answer.status, answer.json.error.code]).toEqual([404, "not_found"]);
      }
    }
    // The page's own answers hold the claim link and the address, never the token, the account or the app's keys.
    const own = (await b.call("GET", "/v1/trial", { key })).text;
    expect(found(own, secrets).sort()).toEqual([SECRET.claimUrl, SECRET.subdomain].sort());

    const stored = await b.peek(key);
    expect(stored.stored.phase).toBe("ready");
    expect(found(JSON.stringify(stored), [...secrets, key])).toEqual([]);
    expect(b.logs.length).toBeGreaterThan(3);
    expect(found(b.logs.join("\n"), [...secrets, key, other, nameOf(key), "203.0.113.7"])).toEqual([]);
  });

  it.each([
    ["expiry, by the alarm", "expired", (b: Backend, key: string) => b.inside("TRIALS", "expire", nameOf(key), true)],
    ["expiry, by a read when the alarm is late", "expired", (b: Backend, key: string) => b.inside("TRIALS", "expire", nameOf(key), false)],
    ["a claim", "claimed", (b: Backend, key: string) => b.call("POST", "/v1/trial/forget", { key })],
  ])("are deleted at %s", async (_name, state, act) => {
    const b = await boot();
    const key = newKey();
    await b.start(key);
    await b.ended(key);
    expect((await b.peek(key)).stored.sealed).toBeTruthy();
    await act(b, key);
    const view = await b.until(key, (v) => v.state !== "ready");
    expect(view.state).toBe(state);
    expect(view.claim ?? view.app ?? view.expiresAt).toBeUndefined();
    const { stored } = await b.peek(key);
    expect(Object.keys(stored).sort()).toEqual(["createdAt", "phase", "steps", "template"]);
    expect((await b.call("GET", "/v1/trial/codes", { key })).status).toBe(409);
    // And later the rest goes too.
    await b.inside("TRIALS", "alarmNow", nameOf(key));
    await expect.poll(async () => (await b.call("GET", "/v1/trial", { key })).status).toBe(404);
    // Its key had its one trial: it never starts a second.
    expect((await b.start(key)).json.error.code).toBe("key_used");
    expect(b.cloudflare.seen.creates).toBe(1);
  });

  it("are gone after a failed deploy", async () => {
    const b = await boot();
    b.cloudflare.options.failUpload = true;
    const key = newKey();
    await b.start(key);
    expect(await b.ended(key)).toMatchObject({ state: "failed", error: { code: "deploy_failed" } });
    const peek = await b.peek(key);
    expect(Object.keys(peek.stored).sort()).toEqual(["createdAt", "error", "phase", "steps", "template"]);
    expect(found(JSON.stringify(peek) + b.logs.join("\n"), secretsOf(b))).toEqual([]);
    expect(b.logs.some((l) => l.includes('"step_failed"') && l.includes("10021"))).toBe(true);
  });
});

describe("limits, the switch and the bot check", () => {
  it("lets no more than the hourly limit through, however many arrive together", async () => {
    const b = await boot({ TRIALS_PER_HOUR: "3", TRIALS_PER_ADDRESS_PER_HOUR: "1" });
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => b.start(newKey(), { ip: `198.51.100.${i}` })));
    expect(answers.map((a) => a.status).sort()).toEqual([202, 202, 202, ...Array(9).fill(429)]);
    expect((await b.inside("GATE", "rows", "gate")).slots).toHaveLength(3);
  });

  it("lets no more than the address limit through, counting an IPv6 network as one address", async () => {
    const b = await boot();
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => b.start(newKey(), { ip: `2001:db8:1:${i}::1` })));
    expect(answers.filter((a) => a.status === 202)).toHaveLength(2);
    expect(answers.find((a) => a.status === 429)!.json.error.code).toBe("address_limit");
    expect((await b.start(newKey(), { ip: "2001:db8:2:3::1" })).status).toBe(202);
    // Once only acceptances are left the alarm is months away; the next slot still goes in an hour.
    await b.inside("GATE", "age", "gate", 3_600_001);
    expect((await b.inside("GATE", "rows", "gate")).alarm).toBeGreaterThan(Date.now() + 86_400_000);
    expect((await b.start(newKey(), { ip: "192.0.2.1" })).status).toBe(202);
    expect((await b.inside("GATE", "rows", "gate")).alarm).toBeLessThanOrEqual(Date.now() + 3_600_000);
    // An hour later the slots are free again, and the address hashes are deleted.
    await b.inside("GATE", "age", "gate", 3_600_001);
    expect((await b.inside("GATE", "rows", "gate")).slots).toEqual([]);
    expect((await b.start(newKey(), { ip: "2001:db8:1:2::1" })).status).toBe(202);
  });

  it("groups addresses", () => {
    expect(addressGroup("203.0.113.7")).toBe("203.0.113.7");
    expect(addressGroup("2001:DB8::1")).toBe("2001:db8:0");
    expect(addressGroup("2001:db8:0:0:9:9:9:9")).toBe("2001:db8:0");
    expect(addressGroup("::1")).toBe("0:0:0");
    expect(addressGroup("not an address")).toBeNull();
    expect(addressGroup(null)).toBeNull();
  });

  it.each([
    ["it is off", { TRIALS_ENABLED: "false" }],
    ["it is not exactly true", { TRIALS_ENABLED: "TRUE" }],
    ["it is not set", { TRIALS_ENABLED: "" }],
    ["there is no sealing key", { TRIAL_SEAL_KEY: "" }],
    ["there is no bot check secret", { TURNSTILE_SECRET_KEY: "" }],
    ["a limit is not a number", { TRIALS_PER_HOUR: "lots" }],
    ["a limit is missing", { TRIALS_PER_ADDRESS_PER_HOUR: "" }],
  ])("refuses every trial when %s", async (_name, vars) => {
    const b = await boot(vars);
    expect((await b.call("GET", "/v1/config")).json.enabled).toBe(false);
    const answer = await b.start(newKey());
    expect([answer.status, answer.json.error.code]).toEqual([503, "trials_off"]);
    expect(b.cloudflare.seen.urls).toEqual([]);
  });

  it("refuses when the visitor's address is unknown", async () => {
    const b = await boot();
    expect((await b.start(newKey(), { ip: "not-an-address" })).status).toBe(503);
    expect(b.cloudflare.seen.urls).toEqual([]);
  });

  it.each([
    ["fails", { success: false }],
    ["is for another site", { success: true, hostname: "evil.example", action: "start-trial" }],
    ["is for another action", { success: true, hostname: "try.example.test", action: "login" }],
    ["cannot be asked", 503],
  ])("starts nothing when the bot check %s", async (_name, turnstile) => {
    const b = await boot();
    b.cloudflare.options.turnstile = turnstile as never;
    const key = newKey();
    expect((await b.start(key)).json.error.code).toBe("bot_check_failed");
    expect((await b.call("GET", "/v1/trial", { key })).status).toBe(404);
    expect((await b.inside("GATE", "rows", "gate")).slots).toEqual([]);
    expect(b.cloudflare.seen.urls).toHaveLength(1);
  });
});

describe("the visitor's acceptance and input", () => {
  it("records the acceptance before the account is made, and makes none without it", async () => {
    const b = await boot();
    for (const acceptCloudflareTerms of [undefined, false, "true", 1]) {
      const answer = await b.start(newKey(), { body: { acceptCloudflareTerms } });
      expect([answer.status, answer.json.error.code]).toEqual([400, "terms_not_accepted"]);
    }
    for (const acceptTrialTerms of [undefined, true, null]) {
      const answer = await b.start(newKey(), { body: { acceptTrialTerms } });
      expect([answer.status, answer.json.error.code]).toEqual([400, "terms_not_accepted"]);
    }
    // A page that showed other terms than the ones in force: nothing is recorded that the visitor did not see.
    const old = await b.start(newKey(), { body: { acceptTrialTerms: "2020-01-01" } });
    expect([old.status, old.json.error.code]).toEqual([409, "terms_changed"]);
    expect((await b.inside("GATE", "rows", "gate")).acceptances).toEqual([]);
    expect(b.cloudflare.seen.urls).toEqual([]);
    let atCreate: unknown[] = [];
    b.cloudflare.options.onCreate = async () => void (atCreate = (await b.inside("GATE", "rows", "gate")).acceptances);
    const key = newKey();
    await b.start(key);
    await b.ended(key);
    expect(atCreate).toEqual([
      {
        trial: expect.any(String),
        at: expect.any(Number),
        terms_of_service: "https://www.cloudflare.com/terms/",
        privacy_policy: "https://www.cloudflare.com/privacypolicy/",
        trial_terms: TRIAL_TERMS_VERSION,
      },
    ]);
  });

  it("refuses anything but the fixed template and fields, and no input reaches an address or the app", async () => {
    const b = await boot();
    for (const body of [
      { template: "b2b-workspace-app" },
      { template: "../x" },
      { name: "my-app" },
      { turnstileToken: 5 },
      { turnstileToken: "x".repeat(5000) },
    ]) {
      expect((await b.start(newKey(), { body })).json.error.code).toBe("bad_request");
    }
    expect((await b.call("POST", "/v1/trial", { key: "short", body: {} })).status).toBe(400);
    expect(b.cloudflare.seen.urls).toEqual([]);

    const key = newKey();
    await b.start(key, { body: { turnstileToken: "good-marker-4242" } });
    await b.ended(key);
    const { siteverify, urls, uploads, sql } = b.cloudflare.seen;
    expect(siteverify[0]).toMatchObject({ response: "good-marker-4242", remoteip: "203.0.113.7" });
    expect(found(JSON.stringify([urls, uploads, sql]), ["marker-4242", key, "203.0.113.7"])).toEqual([]);
  });

  it("answers only the allowed page", async () => {
    const b = await boot();
    const evil = { origin: "https://evil.example" };
    expect((await b.call("GET", "/v1/config", { headers: evil })).status).toBe(403);
    const refused = await b.call("POST", "/v1/trial", { key: newKey(), body: {}, headers: evil });
    expect([refused.status, refused.headers.get("access-control-allow-origin")]).toEqual([403, null]);
    const preflight = await b.call("OPTIONS", "/v1/trial");
    expect([preflight.status, preflight.headers.get("access-control-allow-origin")]).toEqual([204, ORIGIN]);
    const config = await b.call("GET", "/v1/config");
    expect(config.headers.get("cache-control")).toBe("no-store");
    expect(config.json).toMatchObject({ enabled: true, templates: ["reference-ai-saas"], turnstile: { siteKey: "site-key", action: "start-trial" } });
  });
});

describe("crashes and retries", () => {
  it("gives a repeated start the trial that is there", async () => {
    const b = await boot();
    const key = newKey();
    const answers = await Promise.all(Array.from({ length: 5 }, () => b.start(key)));
    expect(answers.map((a) => a.status)).toEqual([202, 202, 202, 202, 202]);
    await b.ended(key);
    expect((await b.start(key)).json.state).toBe("ready");
    expect(b.cloudflare.seen.creates).toBe(1);
    expect((await b.inside("GATE", "rows", "gate")).slots).toHaveLength(1);
  });

  it("never asks for a second account after a crash while one was being made, and keeps no secret", async () => {
    const b = await boot();
    const key = newKey();
    b.cloudflare.options.onCreate = async () => void (await b.inside("TRIALS", "crash", nameOf(key)));
    await b.start(key);
    await expect.poll(() => b.cloudflare.seen.creates).toBe(1);
    // The next read finds the run dead; no alarm is needed for that. The step it died in does not stay "running".
    const failed = (await b.call("GET", "/v1/trial", { key })).json;
    expect(failed).toMatchObject({ state: "failed", error: { code: "interrupted" } });
    expect(failed.steps.map((s: { status: string }) => s.status)).toEqual(["done", "failed", ...Array(6).fill("waiting")]);
    expect((await b.peek(key)).alarm).toBeGreaterThan(Date.now());
    expect((await b.start(key)).json.state).toBe("failed");
    expect(b.cloudflare.seen.creates).toBe(1);
    expect(found(JSON.stringify(await b.peek(key)), [...secretsOf(b), key])).toEqual([]);
  });

  it.each([
    [429, "busy"],
    [403, "busy"],
    [502, "deploy_failed"],
  ])("asks for the account once when Cloudflare answers %i", async (createStatus, code) => {
    const b = await boot();
    b.cloudflare.options.createStatus = createStatus;
    const key = newKey();
    await b.start(key);
    expect((await b.ended(key)).error.code).toBe(code);
    expect(b.cloudflare.seen.creates).toBe(1);
  });

  it("ends a run that takes too long", async () => {
    const b = await boot({ TEST_RUN_MS: "600" });
    b.cloudflare.options.holdDatabase = new Promise(() => {});
    const key = newKey();
    await b.start(key);
    expect(await b.ended(key)).toMatchObject({ state: "failed", error: { code: "deploy_failed" } });
    expect(Object.keys((await b.peek(key)).stored)).not.toContain("sealed");
  });

  it("makes no account when the template is missing or the challenge is above the ceiling", async () => {
    const missing = await boot({}, { template: false });
    const key = newKey();
    await missing.start(key);
    expect((await missing.ended(key)).error.code).toBe("deploy_failed");
    expect(missing.cloudflare.seen.urls).toHaveLength(1);
    await missing.dispose();

    const b = await boot();
    b.cloudflare.options.challenge = { k: 32_001, g: 2_000 };
    await b.start(key);
    expect((await b.ended(key)).error.code).toBe("busy");
    expect(b.cloudflare.seen.creates).toBe(0);
  });
});

describe("what ships", () => {
  it("is switched off, logs no requests, and waits 10 seconds without a miss", () => {
    const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    expect(config).toMatch(/^\s*"TRIALS_ENABLED": "false",$/m);
    expect(config).toContain('"invocation_logs": false');
    expect(config).toMatch(/"cpu_ms": 300000\b/);
    expect(TIMING.quietMs).toBeGreaterThanOrEqual(10_000);
    expect(TIMING.runWithinMs).toBeLessThan(15 * 60_000);
    // Only behind the domain that the rate limiting rule protects.
    expect(config).toContain('"workers_dev": false');
    expect(config).toContain('"preview_urls": false');
  });

  it("leaves a slow address four minutes and more, and the visitor most of the hour", () => {
    expect(TIMING.readyWithinMs - TIMING.quietMs).toBeGreaterThanOrEqual(240_000);
    // The steps before the address take about 20 s, and up to about a minute at the puzzle's ceiling.
    expect(TIMING.runWithinMs - TIMING.readyWithinMs).toBeGreaterThanOrEqual(240_000);
    expect(3_600_000 - TIMING.runWithinMs).toBeGreaterThanOrEqual(45 * 60_000);
    // One run may not make more than 1,000 requests, whatever plan it runs on.
    expect(TIMING.readyWithinMs / TIMING.pollMs).toBeLessThan(900);
  });
});

describe("a new address, with the waits that ship", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  /** The address refuses TLS (the request throws) until `answersAfter`, then answers 200. */
  const wait = async (answersAfter: number, deadline = TIMING.runWithinMs) => {
    vi.useFakeTimers();
    const began = Date.now();
    vi.stubGlobal("fetch", async () => {
      if (Date.now() - began < answersAfter) throw new TypeError("TLS handshake failed");
      return new Response("ok");
    });
    const end = waitUntilSteady("https://app.example.test/readyz", TIMING, began + deadline).then(
      () => ["ready", Date.now() - began] as const,
      (error: { code?: string }) => [error.code, Date.now() - began] as const,
    );
    await vi.advanceTimersByTimeAsync(TIMING.runWithinMs);
    return end;
  };

  it("is waited for when it refuses TLS for over two minutes and then works", async () => {
    const [result, took] = await wait(150_000);
    expect(result).toBe("ready");
    expect(took).toBeGreaterThanOrEqual(150_000 + TIMING.quietMs);
    expect(took).toBeLessThan(150_000 + TIMING.quietMs + 5_000);
  });

  it("is given up when it never answers, and at the end of the run if that comes first", async () => {
    const [result, took] = await wait(Infinity);
    expect(result).toBe("address_not_ready");
    expect(took).toBeGreaterThanOrEqual(TIMING.readyWithinMs);
    expect(took).toBeLessThan(TIMING.readyWithinMs + 1_000);
    vi.useRealTimers();
    expect(await wait(Infinity, 60_000)).toEqual(["address_not_ready", 60_000]);
  });

  it("is given up in time even when requests hang instead of failing", async () => {
    const waits: number[] = [];
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      waits.push(ms);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    vi.stubGlobal(
      "fetch",
      (_url: string, { signal }: { signal: AbortSignal }) => new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("timeout")))),
    );
    const began = Date.now();
    const end = waitUntilSteady("https://app.example.test/readyz", TIMING, began + TIMING.runWithinMs).catch(() => Date.now() - began);
    await vi.advanceTimersByTimeAsync(TIMING.runWithinMs);
    expect(await end).toBeLessThan(TIMING.readyWithinMs + 1_000);
    expect(Math.max(...waits)).toBe(8_000);
  });
});

describe("the proof of work", () => {
  it("gives the documented answer, across the points where it lets other requests in", async () => {
    const b = await boot();
    const seed = createHash("sha256").update("another").digest();
    const [k, g] = [3, 110_000];
    let hash = createHash("sha256").update(seed).digest();
    const checkpoints = [hash];
    for (let s = 0; s < k; s++) {
      for (let i = 0; i < g; i++) hash = createHash("sha256").update(hash).digest();
      checkpoints.push(hash);
    }
    const answer = await b.call("POST", "/__solve", { body: { seed: seed.toString("base64url"), k, g } });
    expect(answer.json.checkpoints).toBe(Buffer.concat(checkpoints).toString("base64"));
    for (const bad of [
      { k: 0, g: 1 },
      { k: 1.5, g: 1 },
      { k: 1, g: -1 },
      { k: 64_001, g: 1_000 },
      { k: 100_001, g: 1 },
      { k: 1, g: 1, seed: "c2hvcnQ" },
      { k: 1, g: 1, seed: "***" },
    ]) {
      expect((await b.call("POST", "/__solve", { body: { seed: seed.toString("base64url"), ...bad } })).json.checkpoints).toBeNull();
    }
  });
});
