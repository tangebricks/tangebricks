// Story 14.14: the optional error-reporter hook. Off by default, told only allow-listed fields, and unable to touch the response.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { REPORT_TIME_LIMIT_MS } from "../src/error-report.ts";
import { handleRequestError, REQUEST_ID_HEADER, requestIds } from "../src/index.ts";
import type { ReportError, RequestErrorReport } from "../src/index.ts";

const TOKEN = "eyJhbGciOiJIUzI1NiJ9.planted-session-token";
const API_KEY = "tbk_live_PLANTEDAPIKEY0123456789";
const EMAIL = "planted.person@example.org";
const CODE = "482913";
const PLANTED = [TOKEN, API_KEY, EMAIL, CODE, "planted", "PLANTED"];

class Ctx {
  readonly waited: Promise<unknown>[] = [];
  readonly props = {};
  waitUntil(p: Promise<unknown>): void {
    this.waited.push(p);
  }
  passThroughOnException(): void {}
}

function build(reportError?: ReportError): Hono {
  const app = new Hono();
  app.use("*", reportError ? requestIds({ reportError }) : requestIds());
  app.onError(handleRequestError);
  app.use("/api/*", async (c, next) => {
    c.set("workspace" as never, { id: "ws_123", name: EMAIL } as never);
    await next();
  });
  app.post("/api/things/:id", async (c) => {
    const err = new TypeError(`boom ${c.req.param("id")} ${c.req.url} ${await c.req.text()} ${c.req.header("authorization")}`);
    err.stack = `${err.message}\n    at ${EMAIL} (${API_KEY}:1:1)`;
    throw Object.assign(err, { cause: new Error(TOKEN), code: API_KEY, email: EMAIL });
  });
  app.all("/api/named", () => {
    throw Object.assign(new Error("x"), { name: API_KEY });
  });
  app.get("/api/getter", () => {
    const err = new Error("x");
    Object.defineProperty(err, "name", {
      get() {
        throw new Error(TOKEN);
      },
    });
    throw err;
  });
  app.get("/api/number", () => {
    throw Object.assign(new Error("x"), { name: "Someone9876543210Error" });
  });
  app.get("/api/answered", (c) => c.json({ code: "UPSTREAM_DOWN" }, 502));
  app.get("/api/refused", () => {
    throw new HTTPException(403, { message: EMAIL });
  });
  app.get("/api/unavailable", () => {
    throw new HTTPException(503, { message: EMAIL });
  });
  app.get("/api/string", () => {
    throw EMAIL;
  });
  app.get("/ok", (c) => c.text("ok"));
  return app;
}

/** One request, then every waitUntil promise settled. */
async function run(app: Hono, path: string, init?: RequestInit, env: Record<string, unknown> = {}) {
  const ctx = new Ctx();
  const res = await app.request(path, init, env, ctx);
  await Promise.all(ctx.waited);
  return { res, ctx };
}

let out: string[] = [];
beforeEach(() => {
  out = [];
  for (const m of ["log", "error", "warn", "info", "debug"] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the error-reporter hook (story 14.14)", () => {
  test("off by default: nothing is scheduled, and only the failure line is written", async () => {
    const { res, ctx } = await run(build(), "/api/things/1", { method: "POST" });
    expect(res.status).toBe(500);
    expect(ctx.waited).toEqual([]);
    expect(out.length).toBe(1);
  });

  test("an unhandled error is reported once, with the response's request ID and only the listed fields", async () => {
    const got: RequestErrorReport[] = [];
    const { res } = await run(
      build((r) => got.push(r)),
      "/api/things/1",
      { method: "POST", headers: { "cf-ray": "8f1e2d3c4b5a6978-SIN" } },
    );
    expect(got).toEqual([
      { requestId: res.headers.get(REQUEST_ID_HEADER), method: "POST", route: "/api/things/:id", status: 500, errorName: "TypeError", workspaceId: "ws_123" },
    ]);
    expect(JSON.parse(out[0]!)).toMatchObject({ event: "request_failed", requestId: got[0]!.requestId });
  });

  test("private data in the error, URL, headers, cookies and body does not reach the hook", async () => {
    const seen: unknown[][] = [];
    const env = { MARK: "mine" };
    await run(
      build((...args) => void seen.push(args)),
      `/api/things/${encodeURIComponent(EMAIL)}?token=${TOKEN}&code=${CODE}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, cookie: `s=${TOKEN}`, "x-api-key": API_KEY, "x-request-id": EMAIL, "cf-ray": "PLANTED-RAY" },
        body: JSON.stringify({ email: EMAIL, key: API_KEY }),
      },
      env,
    );
    expect(seen.length).toBe(1);
    const [report, context] = seen[0] as [RequestErrorReport, Record<string, unknown>];
    expect(seen[0]!.length).toBe(2);
    expect(Object.keys(report).sort()).toEqual(["errorName", "method", "requestId", "route", "status", "workspaceId"]);
    expect(Object.keys(context).sort()).toEqual(["env", "signal"]);
    expect(context.env).toBe(env);
    for (const secret of PLANTED) expect(JSON.stringify(report)).not.toContain(secret);
  });

  test("a token set as the error's name, a throwing name and a made-up method are not passed on", async () => {
    const got: RequestErrorReport[] = [];
    const app = build((r) => got.push(r));
    await run(app, "/api/named", { method: "PLANTEDTOKEN" });
    await run(app, "/api/getter");
    expect(out.length).toBe(2);
    await run(app, "/api/number");
    expect(got.map((r) => [r.method, r.errorName])).toEqual([
      ["OTHER", "Error"],
      ["GET", "Error"],
      ["GET", "Error"],
    ]);
  });

  test("reported: a thrown 5xx and a thrown non-Error. Not reported: a thrown 4xx, an answered 5xx, a 404, a success", async () => {
    const got: RequestErrorReport[] = [];
    const app = build((r) => got.push(r));
    for (const path of ["/api/unavailable", "/api/refused", "/api/answered", "/nowhere", "/ok"]) await run(app, path);
    const ctx = new Ctx();
    await expect(app.request("/api/string", {}, {}, ctx)).rejects.toBe(EMAIL);
    await Promise.all(ctx.waited);
    expect(got.map((r) => [r.route, r.status, r.errorName])).toEqual([
      ["/api/unavailable", 503, "Error"],
      ["/api/string", 500, "Error"],
    ]);
    expect(JSON.stringify(got)).not.toContain("planted");
  });

  const broken: Array<[string, ReportError]> = [
    [
      "throws",
      () => {
        throw new Error(API_KEY);
      },
    ],
    ["rejects", () => Promise.reject(new Error(API_KEY))],
  ];
  test.each(broken)("a hook that %s leaves the response as it was and writes one line without its error", async (_name, hook) => {
    const init = { method: "POST", headers: { "x-request-id": "same-id-01" } };
    const plain = await run(build(), "/api/things/1", init);
    out = [];
    const { res } = await run(build(hook), "/api/things/1", init);
    expect(res.status).toBe(plain.res.status);
    expect([...res.headers]).toEqual([...plain.res.headers]);
    expect(await res.text()).toBe(await plain.res.text());
    expect(out.slice(1).map((l) => JSON.parse(l))).toEqual([{ level: "warn", event: "error_report_failed", requestId: "same-id-01", reason: "failed" }]);
    expect(out.join()).not.toContain("PLANTED");
  });

  test("the hook starts only after the response is returned", async () => {
    let started = false;
    const ctx = new Ctx();
    const res = await build(() => void (started = true)).request("/api/things/1", { method: "POST" }, {}, ctx);
    expect(await res.text()).toBe("Internal Server Error");
    expect(started).toBe(false);
    await Promise.all(ctx.waited);
    expect(started).toBe(true);
  });

  test("a sub-app's own handler decides: its 4xx is not reported, its 5xx is; a failing app.onError is reported once", async () => {
    const got: RequestErrorReport[] = [];
    const app = build((r) => got.push(r));
    for (const status of [422, 500] as const) {
      const sub = new Hono();
      sub.onError((_e, c) => c.text("mine", status));
      sub.get("/x", () => {
        throw new TypeError("planted");
      });
      app.route(`/sub${status}`, sub);
    }
    expect(await (await run(app, "/sub422/x")).res.text()).toBe("mine");
    expect(await (await run(app, "/sub500/x")).res.text()).toBe("mine");
    expect(got.map((r) => r.route)).toEqual(["/sub500/x"]);
    app.onError(() => {
      throw new RangeError("planted");
    });
    const ctx = new Ctx();
    await expect(app.request("/api/things/1", { method: "POST" }, {}, ctx)).rejects.toThrow("planted");
    await Promise.all(ctx.waited);
    expect(got.slice(1).map((r) => r.errorName)).toEqual(["RangeError"]);
  });

  test("a hook that never ends: the response does not wait, and at the limit its signal aborts and waitUntil is released", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const ctx = new Ctx();
    const hook: ReportError = (_r, context) => {
      signal = context.signal;
      return new Promise(() => undefined);
    };
    // No timer has run yet, so an answer here proves that the response waited for none.
    const res = await build(hook).request("/api/things/1", { method: "POST" }, {}, ctx);
    expect(res.status).toBe(500);
    let released = false;
    void ctx.waited[0]!.then(() => (released = true));
    await vi.advanceTimersByTimeAsync(REPORT_TIME_LIMIT_MS - 1);
    expect([signal?.aborted, released]).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(2);
    expect([signal?.aborted, released]).toEqual([true, true]);
    expect(JSON.parse(out[1]!)).toMatchObject({ event: "error_report_failed", reason: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("without an ExecutionContext, or with a waitUntil that throws, the response is the same and the hook still runs", async () => {
    let calls = 0;
    const app = build(() => void calls++);
    expect((await app.request("/api/things/1", { method: "POST" })).status).toBe(500);
    const bad = {
      props: {},
      passThroughOnException() {},
      waitUntil() {
        throw new Error("closed");
      },
    };
    expect((await app.request("/api/things/1", { method: "POST" }, {}, bad)).status).toBe(500);
    await vi.waitFor(() => expect(calls).toBe(2));
  });
});

describe("the Sentry example in docs/runbooks/observability.md", () => {
  const doc = readFileSync(new URL("../../../docs/runbooks/observability.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const source = /```ts\n(\/\/ src\/report-error\.ts\n[\s\S]*?)```/.exec(doc)?.[1];

  async function example(): Promise<ReportError> {
    const js = stripTypeScriptTypes(source!);
    const mod = (await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(js)}`)) as { reportError: ReportError };
    return mod.reportError;
  }

  test("sends one envelope to the DSN's project, with the report's fields and nothing else", async () => {
    const calls: Array<[string, RequestInit]> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response("{}");
    });
    const { res } = await run(
      build(await example()),
      "/api/things/1",
      { method: "POST" },
      { SENTRY_DSN: "https://publickey@o1.ingest.sentry.example/42", OTHER: API_KEY },
    );
    expect(calls.length).toBe(1);
    const [url, init] = calls[0]!;
    expect(url).toBe("https://o1.ingest.sentry.example/api/42/envelope/");
    expect(new Headers(init.headers).get("x-sentry-auth")).toContain("sentry_key=publickey");
    const [envelope, item, event, ...rest] = (init.body as string).split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rest).toEqual([]);
    expect(item).toEqual({ type: "event" });
    expect(event!.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(envelope!.event_id).toBe(event!.event_id);
    expect(event).toMatchObject({
      platform: "javascript",
      level: "error",
      transaction: "POST /api/things/:id",
      tags: { request_id: res.headers.get(REQUEST_ID_HEADER) },
    });
    expect(init.body).not.toContain("PLANTED");
    expect(out.length).toBe(1);
  });

  test("reads a DSN with a path in front of the project, or a slash after it", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response("{}");
    });
    const app = build(await example());
    for (const dsn of ["https://k@h.example/42/", "https://k@h.example:9000/sentry/42"])
      await run(app, "/api/things/1", { method: "POST" }, { SENTRY_DSN: dsn });
    expect(urls).toEqual(["https://h.example/api/42/envelope/", "https://h.example:9000/sentry/api/42/envelope/"]);
  });

  test("does nothing without a DSN, and a refusal by the service is logged as a failed report", async () => {
    const fetcher = vi.fn(async () => new Response("no", { status: 403 }));
    vi.stubGlobal("fetch", fetcher);
    const app = build(await example());
    await run(app, "/api/things/1", { method: "POST" });
    expect(fetcher).not.toHaveBeenCalled();
    await run(app, "/api/things/1", { method: "POST" }, { SENTRY_DSN: "https://publickey@o1.ingest.sentry.example/42" });
    expect(out.filter((l) => l.includes("error_report_failed")).length).toBe(1);
    expect(out.join()).not.toContain("publickey");
  });
});
