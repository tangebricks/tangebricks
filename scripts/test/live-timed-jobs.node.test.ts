import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { OUT_DIR } from "../../test/support/emitted.ts";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { memoryStore } from "../../packages/deploy/src/provisioner/index.ts";
import type { TailSocket } from "../lib/auth-profile-drill.ts";
import { analyticsRuns, summary } from "../lib/cron-runs.ts";
import { TARGET_PATH, TIMED_JOBS_RESULT_FILE, runTimedJobsDrill } from "../lib/timed-jobs-drill-run.ts";
import { nodeBundler } from "../live-studio-deploy.ts";
import { deployedApp } from "./deployed-app.ts";

// The timed-jobs drill, rehearsed: Studio, the drill and the uploaded Workers are the real ones. The fake Cloudflare has no
// cron, so here time only passes when the drill sleeps, and each minute that passes fires the triggers that Studio set.

const TOKEN = "cfut_TimedJobsRehearsalTokenaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ROOT_SECRET = "offline-root-secret-timed-jobs-0123456789";
const credentials = { token: TOKEN, accountId: ACCOUNT };
const MINUTE = 60_000;

const clean: Array<() => void> = [];
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-06-15T10:20:20.000Z") }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const run of clean.splice(0)) run();
});

function world(options: { cron?: boolean } = {}) {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
  const app = deployedApp(fake, credentials);
  const root = mkdtempSync(join(tmpdir(), "timed-jobs-"));
  const store = memoryStore();
  const lines: string[] = [];
  const called: string[] = [];
  const fired: Array<{ script: string; at: number; outcome: string }> = [];
  const listeners: Array<(event: { data: unknown }) => void> = [];
  clean.push(() => {
    app.remove();
    rmSync(root, { recursive: true, force: true });
    for (const env of ["preview", "production"])
      rmSync(join(OUT_DIR, "live-studio", `tangebricks-test-${store.snapshot()?.suffix}-${env}`), { recursive: true, force: true });
  });
  // What a schedule calls: the name is looked up first, then the app's own address.
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") return Response.json({ Status: 0, Answer: [{ type: 1, data: "104.16.0.1" }] });
    called.push(`${request.method} ${url.pathname}`);
    const response = await app.fetch(request);
    const seen = { outcome: "ok", event: { request: { url: request.url, method: request.method }, response: { status: response.status } } };
    for (const hear of listeners) hear({ data: JSON.stringify(seen) });
    return response;
  });
  const sleep = async (ms: number) => {
    const from = Date.now();
    vi.setSystemTime(from + ms);
    if (options.cron === false) return;
    for (let at = Math.floor(from / MINUTE) * MINUTE + MINUTE; at <= from + ms; at += MINUTE)
      for (const { name } of fake.state().scripts) {
        if (!fake.requests.some((r) => r.method === "PUT" && r.path.endsWith(`/${name}/schedules`))) continue;
        const outcome = await app.cron(name, at);
        fired.push({ script: name, at, outcome });
        const event = { outcome: outcome === "ok" ? "ok" : "exception", cpuTime: 4, event: { cron: "* * * * *", scheduledTime: at }, script: name };
        for (const hear of listeners) hear({ data: JSON.stringify(event) });
      }
  };
  const connectTail = (): TailSocket => ({
    addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
      if (type === "message") listeners.push(listener);
      if (type === "open") queueMicrotask(() => listener({ data: "" }));
    },
    close: () => {},
  });
  const analytics = {
    data: {
      viewer: {
        accounts: [{ runs: [{ scriptName: "somebody-elses", status: "success", cpuTimeUs: 12_000, scheduledDatetime: "2026-06-15T10:22:00Z" }], database: [] }],
      },
    },
  };
  const deps = {
    stateDir: join(root, "state"),
    credentials,
    rootSecret: ROOT_SECRET,
    cloudflareFetch: async (request: Request) => (request.url.endsWith("/graphql") ? Response.json(analytics) : fake.fetch(request)),
    workerFetch: app.fetch,
    bundle: nodeBundler,
    ledgerStore: store,
    foreignResources: [],
    randomHex: (n: number) => randomBytes(n).toString("hex"),
    root,
    log: (line: string) => lines.push(line),
    sleep,
    connectTail,
    pollTimeoutMs: 60_000,
    pollIntervalMs: 1_000,
  };
  return { fake, root, deps, lines, called, fired };
}
const nothingIsLeft = (fake: ReturnType<typeof createFakeCloudflare>) =>
  expect([fake.state().scripts, fake.state().databases, fake.state().workflows].map((list) => list.length)).toEqual([0, 0, 0]);

describe("the timed-jobs drill, rehearsed with the real app on the fake Cloudflare", () => {
  test("both steps pass, no secret is written, and everything is removed", { timeout: 600_000 }, async () => {
    const { fake, root, deps, lines, called, fired } = world();
    const first = await runTimedJobsDrill({ ...deps, resume: false });
    expect(first.stoppedBecause, lines.join("\n")).toBeNull();
    expect(first).toMatchObject({ completed: true, paused: true });
    expect(fake.state().scripts).toHaveLength(2);
    const ofProduction = fired.filter((f) => f.script.endsWith("-production"));
    expect(ofProduction.length).toBeGreaterThan(2);
    expect(ofProduction.every((f) => f.outcome === "none")).toBe(true);
    // A new run may not start over it.
    await expect(runTimedJobsDrill({ ...deps, resume: false })).rejects.toThrow(/--resume or --teardown/);

    const second = await runTimedJobsDrill({ ...deps, resume: true });
    expect(second.stoppedBecause, lines.join("\n")).toBeNull();
    expect(second).toMatchObject({
      completed: true,
      paused: false,
      commandStartedAt: first.commandStartedAt,
      steps: {
        refused: { status: 422, code: "TIMED_JOBS_CONFIRMATION_REQUIRED", writes: 0 },
        freshApp: { slotsTwice: 0, answers: [expect.stringMatching(/^success: Called URL https:\/\/\S+sign-out$/)] },
        freshAppLater: { targetCalls: expect.arrayContaining([{ method: "POST", path: TARGET_PATH, status: 200, outcome: "ok" }]) },
        whileOld: { clock: null, slots: [] },
        atCloudflare: { preview: { runs: 0 } },
      },
    });
    expect(new Set(called)).toEqual(new Set([`POST ${TARGET_PATH}`]));
    expect(second.teardown!.removed.length).toBeGreaterThanOrEqual(4);
    nothingIsLeft(fake);
    expect(existsSync(join(root, "state", "timed-jobs"))).toBe(false);
    const written = readdirSync(join(root, "evidence", "deployed")).filter((name) => name.startsWith("studio-timed-jobs"));
    expect(written).toHaveLength(2);
    for (const name of written) {
      const text = readFileSync(join(root, "evidence", "deployed", name), "utf8");
      for (const secret of [TOKEN, ACCOUNT, ROOT_SECRET, "fake-subdomain"]) expect(text).not.toContain(secret);
    }
  });

  test("when no cron ever comes the second step fails, and everything is removed", { timeout: 300_000 }, async () => {
    const { fake, root, deps } = world({ cron: false });
    expect(await runTimedJobsDrill({ ...deps, resume: false })).toMatchObject({ paused: true });
    const second = await runTimedJobsDrill({ ...deps, resume: true });
    expect(second.completed).toBe(false);
    expect(second.stoppedBecause).toContain("real cron runs happened on preview");
    nothingIsLeft(fake);
    expect(readdirSync(join(root, "evidence", "deployed"))).not.toContain(TIMED_JOBS_RESULT_FILE);
  });

  test("--resume without a first step sends nothing", async () => {
    const { fake, deps } = world();
    await expect(runTimedJobsDrill({ ...deps, resume: true })).rejects.toThrow(/no first step/);
    expect(fake.requests).toEqual([]);
  });
});

test("runs over the Free plan's limits are counted", () => {
  const run = (cpuMs: number, queries: number | null, status = "success") => ({ at: "2026-06-15T10:22Z", status, cpuMs, queries });
  expect(summary([run(4, 8), run(12, 51), run(6, null, "exceededCpu")])).toMatchObject({
    runs: 3,
    outcomes: { success: 2, exceededCpu: 1 },
    cpuMs: { min: 4, median: 6, max: 12 },
    overFreeCpu: 1,
    queriesInAMinute: { min: 8, max: 51 },
    minutesOverFreeQueries: 1,
  });
});

test("a run whose Worker has no name in the analytics is told by its second, and another Worker's is never taken", async () => {
  const run = (scriptName: string, scheduledDatetime: string) => ({ scriptName, status: "success", cpuTimeUs: 5_000, scheduledDatetime });
  const runs = [
    run("__unknown__", "2026-06-15T10:23:44Z"),
    run("__unknown__", "2026-06-15T10:22:32Z"),
    run("other", "2026-06-15T10:22:44Z"),
    run("mine", "2026-06-15T10:22:44Z"),
  ];
  const database = [{ sum: { readQueries: 4, writeQueries: 5 }, dimensions: { datetimeMinute: "2026-06-15T10:22:00Z" } }];
  const read = (second: number | undefined) =>
    analyticsRuns({
      fetch: async () => Response.json({ data: { viewer: { accounts: [{ runs, database }] } } }),
      token: "t",
      accountId: "a",
      script: "mine",
      second,
      databaseId: "d",
      since: "s",
    });
  expect((await read(44)).map((r) => [r.at, r.queries])).toEqual([
    ["2026-06-15T10:22Z", 9],
    ["2026-06-15T10:23Z", null],
  ]);
  expect(await read(undefined)).toHaveLength(1);
});
