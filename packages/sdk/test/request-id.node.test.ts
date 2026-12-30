// Story 4.28: request IDs on every response, one redacted JSON line per failed request, bodies unchanged.
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyCorsHeaders, handleRequestError, REQUEST_ID_HEADER, requestIds } from "../src/index.ts";
import type { RequestFailedLine } from "../src/index.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The same routes, with or without the story's wiring (the "before" app has Hono's own handlers). */
function build(wired: boolean): Hono {
  const app = new Hono();
  if (wired) {
    app.use("*", requestIds());
    app.onError(handleRequestError);
  }
  app.use("/api/*", async (c, next) => {
    if (c.req.header("x-test-workspace")) c.set("workspace" as never, { id: "ws_123", role: "owner" } as never);
    await next();
  });
  app.get("/ok", (c) => c.json({ ok: true }));
  app.get("/seen", (c) => c.json({ seen: (c.get as (k: string) => unknown)("requestId") ?? null }));
  app.get("/api/workspaces/:id", (c) => c.json({ error: { code: "UNAUTHORIZED", message: `no session for ${c.req.param("id")}` } }, 401));
  app.post("/api/things/:id", async (c) => {
    const body = await c.req.text();
    throw new Error(`boom ${c.req.param("id")} ${c.req.query("token")} ${body} ${c.req.header("authorization")}`);
  });
  app.get("/api/flat", (c) => c.json({ code: "RATE_LIMITED", error: "slow down" }, 429));
  app.get("/api/lower", (c) => c.json({ code: "not a code", error: "x" }, 400));
  app.get(
    "/api/big",
    () =>
      new Response(new Blob([JSON.stringify({ code: "TOO_BIG", pad: "x".repeat(20_000) })]).stream(), {
        status: 413,
        headers: { "content-type": "application/json" },
      }),
  );
  app.get("/api/text", (c) => c.text("plain failure", 400));
  app.get("/api/teapot", () => new Response("teapot", { status: 418 }));
  app.get("/api/frozen", async () => {
    const r = Response.json({ code: "UPSTREAM_DOWN" }, { status: 502 });
    Object.defineProperty(r, "headers", { value: new Proxy(r.headers, immutable) });
    return r;
  });
  app.get("/api/explode", () => {
    throw new TypeError("secret in message");
  });
  return app;
}

const immutable: ProxyHandler<Headers> = {
  get(target, prop) {
    if (prop === "set" || prop === "append" || prop === "delete") {
      return () => {
        throw new TypeError("Can't modify immutable headers.");
      };
    }
    const value = Reflect.get(target, prop, target) as unknown;
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
  },
};

let out: string[] = [];
const methods = ["log", "error", "warn", "info", "debug", "trace"] as const;

beforeEach(() => {
  out = [];
  for (const m of methods) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      out.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}\n${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

function lines(): RequestFailedLine[] {
  return out.map((l) => JSON.parse(l) as RequestFailedLine);
}

describe("request IDs (story 4.28)", () => {
  test("a response carries a generated ID, stored on the request context", async () => {
    const res = await build(true).request("/seen");
    const id = res.headers.get(REQUEST_ID_HEADER);
    expect(id).toMatch(UUID);
    expect(((await res.json()) as { seen: string }).seen).toBe(id);
    expect(out).toEqual([]);
  });

  test("a well-formed inbound ID is echoed; a malformed or too-long one is replaced", async () => {
    const app = build(true);
    for (const good of ["abcd1234", "trace.ID_01:part-2", "x".repeat(128)]) {
      expect((await app.request("/ok", { headers: { "x-request-id": good } })).headers.get(REQUEST_ID_HEADER)).toBe(good);
    }
    for (const bad of ["short12", "x".repeat(129), "has space id", "<script>id</script>", "email@example.com", ""]) {
      const got = (await app.request("/ok", { headers: { "x-request-id": bad } })).headers.get(REQUEST_ID_HEADER);
      expect(got).toMatch(UUID);
    }
  });

  test("the bodies of a 200, a 401, a 404 and a thrown 500 are byte-for-byte what they were, and each has the header", async () => {
    const cases: Array<[string, RequestInit?]> = [["/ok"], ["/api/workspaces/abc"], ["/nowhere"], ["/api/things/1", { method: "POST", body: "x" }]];
    for (const [path, init] of cases) {
      const before = await build(false).request(path, init);
      const after = await build(true).request(path, init);
      expect(after.status, path).toBe(before.status);
      expect(after.headers.get("content-type"), path).toBe(before.headers.get("content-type"));
      const bytes = async (r: Response) => [...new Uint8Array(await r.arrayBuffer())];
      expect(await bytes(after), path).toEqual(await bytes(before));
      expect(after.headers.get(REQUEST_ID_HEADER), path).toMatch(UUID);
      expect(before.headers.get(REQUEST_ID_HEADER), path).toBeNull();
    }
  });

  test("an immutable passed-through response is copied to carry the header, its body intact", async () => {
    const res = await build(true).request("/api/frozen");
    expect(res.status).toBe(502);
    expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID);
    expect(await res.json()).toEqual({ code: "UPSTREAM_DOWN" });
  });

  test("browser callers on an allowed origin can read the header", async () => {
    const req = new Request("https://app.example/api/x", { headers: { origin: "https://ui.example" } });
    // Story 14.10: a response that is for its own origin only gets no CORS headers, whoever is allowed.
    const own = applyCorsHeaders(req, new Response("{}", { headers: { "cross-origin-resource-policy": "same-origin" } }), ["https://ui.example"]);
    expect([own.headers.get("access-control-allow-origin"), own.headers.get("access-control-expose-headers")]).toEqual([null, null]);
    const res = applyCorsHeaders(req, new Response("{}", { headers: { "x-request-id": "abcd1234" } }), ["https://ui.example"]);
    const exposed = (res.headers.get("access-control-expose-headers") ?? "").split(",").map((h) => h.trim());
    expect(exposed).toContain("x-request-id");
  });
});

describe("failure lines (story 4.28)", () => {
  test("a 4xx writes one warn line: the ID, the route pattern, the status and the body's code", async () => {
    const res = await build(true).request("/api/workspaces/abc", { headers: { "x-test-workspace": "1", "cf-ray": "8f1e2d3c4b5a6978-SIN" } });
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
    expect(lines()).toEqual([
      {
        level: "warn",
        event: "request_failed",
        requestId: res.headers.get(REQUEST_ID_HEADER),
        method: "GET",
        route: "/api/workspaces/:id",
        status: 401,
        errorCode: "UNAUTHORIZED",
        workspaceId: "ws_123",
        cfRay: "8f1e2d3c4b5a6978-SIN",
      },
    ]);
  });

  test("a top-level code is read too; a code that is not code-shaped, or a body that is not JSON, gives none", async () => {
    const app = build(true);
    await app.request("/api/flat");
    await app.request("/api/lower");
    await app.request("/api/text");
    await app.request("/api/teapot");
    const got = lines().map((l) => [l.status, l.errorCode, l.route]);
    expect(got).toEqual([
      [429, "RATE_LIMITED", "/api/flat"],
      [400, undefined, "/api/lower"],
      [400, undefined, "/api/text"],
      [418, undefined, "/api/teapot"],
    ]);
  });

  test("a JSON body past 16 KB is not read for its code, and reaches the caller whole", async () => {
    const res = await build(true).request("/api/big");
    expect(((await res.json()) as { pad: string }).pad.length).toBe(20_000);
    expect(lines()).toMatchObject([{ status: 413, route: "/api/big" }]);
    expect(lines()[0]!.errorCode).toBeUndefined();
  });

  test("a 404 with no route says unknown, never the path", async () => {
    await build(true).request("/api/users/someone@example.com/tokens/tk_live_abc");
    expect(lines()).toMatchObject([{ level: "warn", status: 404, route: "unknown" }]);
    expect(out.join("\n")).not.toContain("example.com");
  });

  test("a thrown error writes one error line with the error's name, and nothing else is printed", async () => {
    const res = await build(true).request("/api/explode");
    expect(res.status).toBe(500);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([
      {
        level: "error",
        event: "request_failed",
        requestId: res.headers.get(REQUEST_ID_HEADER),
        method: "GET",
        route: "/api/explode",
        status: 500,
        errorCode: "TypeError",
      },
    ]);
  });

  test("a 2xx writes no line", async () => {
    await build(true).request("/ok");
    expect(out).toEqual([]);
  });

  test("redaction: a token, an API key, a sign-in code and an email in headers, query, path, body and the thrown message appear nowhere", async () => {
    const TOKEN = "eyJhbGciOiJIUzI1NiJ9.planted-session-token";
    const API_KEY = "tbk_live_PLANTEDAPIKEY0123456789";
    const CODE = "482913";
    const EMAIL = "planted.person@example.org";
    const secrets = [TOKEN, API_KEY, CODE, EMAIL];
    const app = build(true);
    const res = await app.request(`/api/things/${encodeURIComponent(EMAIL)}?token=${TOKEN}&code=${CODE}&key=${API_KEY}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "x-api-key": API_KEY,
        cookie: `session=${TOKEN}`,
        "x-sign-in-code": CODE,
        "x-email": EMAIL,
        "x-request-id": EMAIL,
      },
      body: JSON.stringify({ email: EMAIL, code: CODE, apiKey: API_KEY, token: TOKEN }),
    });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Internal Server Error");
    // Also a 4xx whose body carries the same values in its message.
    await app.request(`/api/workspaces/${encodeURIComponent(EMAIL)}?code=${CODE}`, { headers: { authorization: `Bearer ${API_KEY}` } });
    expect(out.length).toBe(2);
    const everything = out.join("\n");
    for (const secret of secrets) expect(everything).not.toContain(secret);
    expect(everything).not.toContain("planted");
    for (const line of lines()) {
      expect(
        Object.keys(line).every((k) => ["level", "event", "requestId", "method", "route", "status", "errorCode", "workspaceId", "cfRay"].includes(k)),
      ).toBe(true);
    }
  });

  test("without handleRequestError, Hono's default handler would print the message (why the app replaces it)", async () => {
    const app = new Hono();
    app.get("/x", () => {
      throw new Error("planted-secret-message");
    });
    await app.request("/x");
    expect(out.join("\n")).toContain("planted-secret-message");
  });

  test("a thrown non-Error still writes one error line and goes on", async () => {
    const app = new Hono();
    app.use("*", requestIds());
    app.onError(handleRequestError);
    app.get("/x", () => {
      throw "planted-string";
    });
    await expect(app.request("/x")).rejects.toBe("planted-string");
    expect(lines()).toMatchObject([{ level: "error", status: 500, route: "/x" }]);
    expect(lines()[0]!.errorCode).toBeUndefined();
    expect(out.join("\n")).not.toContain("planted");
  });
});
