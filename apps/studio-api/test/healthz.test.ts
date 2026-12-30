import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "../src/blueprint-do.ts";
import { app as studioApp } from "../src/index.ts";
import { createHealthzRoutes } from "../src/routes/healthz.ts";

// Story 16.10: the page an uptime check asks. It must be true, say nothing else, and cost the database next to nothing.

const env = workerEnv as unknown as StudioApiEnv;

/** A database that counts how often it is asked, and answers as `first` says. */
function database(first: () => Promise<unknown>) {
  const asked = vi.fn(first);
  return { asked, env: { STUDIO_DB: { prepare: () => ({ first: asked }) } as unknown as D1Like } as StudioApiEnv };
}
const ask = async (app: { request: typeof studioApp.request }, settings: StudioApiEnv): Promise<Response> => app.request("/healthz", {}, settings);

describe("GET /healthz", () => {
  it("answers one word, to anybody, from the real database", async () => {
    const res = await ask(studioApp, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("answers 503 when the database fails, without the reason", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = database(() => Promise.reject(new Error("D1_ERROR: secret detail")));
    const res = await ask(studioApp, broken.env);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"status":"failing"}');
  });

  it("answers 503 when the database never answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const silent = database(() => new Promise(() => {}));
    expect((await ask(createHealthzRoutes(Date.now, 20), silent.env)).status).toBe(503);
  });

  it("asks the database once in five seconds however often it is called, and sees that it is back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 1_000_000;
    let works = true;
    const db = database(() => (works ? Promise.resolve({ n: 1 }) : Promise.reject(new Error("down"))));
    const app = createHealthzRoutes(() => now);
    for (let i = 0; i < 50; i++) expect((await ask(app, db.env)).status).toBe(200);
    expect(db.asked).toHaveBeenCalledTimes(1);

    works = false;
    now += 5_000;
    // One of these asks; the others do not wait for it.
    const statuses = (await Promise.all(Array.from({ length: 20 }, () => ask(app, db.env)))).map((r) => r.status);
    expect(statuses.filter((s) => s === 503)).toHaveLength(1);
    expect((await ask(app, db.env)).status).toBe(503);
    expect(db.asked).toHaveBeenCalledTimes(2);
    expect((await app.request("/healthz", { method: "HEAD" }, db.env)).status).toBe(503);

    works = true;
    now += 5_000;
    expect((await ask(app, db.env)).status).toBe(200);
  });

  it("does not give an old answer to those that come while one asks", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 1_000_000;
    let works = true;
    const db = database(() => (works ? Promise.resolve({ n: 1 }) : Promise.reject(new Error("down"))));
    const app = createHealthzRoutes(() => now);
    expect((await ask(app, db.env)).status).toBe(200);
    works = false;
    now += 3_600_000;
    const statuses = (await Promise.all(Array.from({ length: 5 }, () => ask(app, db.env)))).map((r) => r.status);
    expect(statuses).toEqual([503, 503, 503, 503, 503]);
  });
});
