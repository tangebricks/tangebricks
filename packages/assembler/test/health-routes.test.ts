import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { SECRET_VALUE_PATTERNS } from "@tangebricks/telemetry";
import { assemble, sha256Sync } from "../src/index.ts";
import { catalog } from "../catalog.generated.ts";

interface App {
  fetch(request: Request, env: unknown): Response | Promise<Response>;
}

const entry = import.meta.glob("../../../out/two-brick/src/index.ts", { eager: true }) as Record<string, { default: App }>;
const sql = import.meta.glob("../../../out/two-brick/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const app = Object.values(entry)[0]?.default;
const db = env.DB as D1Like;

describe("UC9.1 — Tracer: generated /healthz and /readyz in every assembled project", () => {
  beforeEach(async () => {
    // Reset schema
    for (const table of ["credit_ledger", "credit_orders", "credit_wallets", "mw_members", "mw_workspaces", "_projectx_migrations"]) {
      await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    }
  });

  test("AC1 & Task 1: GET /healthz returns 200 { ok: true, build: <bundle sha> } without auth", async () => {
    expect(app).toBeDefined();
    const res = await app!.fetch(new Request("http://localhost/healthz"), { DB: db });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(typeof body.build).toBe("string");
    expect(body.build).toMatch(/^[0-9a-f]{12,64}$/);

    // Assert no secrets, table rows, or stack traces
    const bodyStr = JSON.stringify(body);
    for (const pattern of SECRET_VALUE_PATTERNS) {
      expect(bodyStr).not.toMatch(pattern);
    }
    expect(bodyStr).not.toMatch(/credit_wallets|mw_workspaces|balance|ledger/);
    expect(bodyStr).not.toContain("stack");
  });

  test("AC1 & Task 1: GET /readyz returns 200 with all checks ok when migrations are applied", async () => {
    expect(app).toBeDefined();

    // Create _projectx_migrations and apply migrations
    await db.prepare("CREATE TABLE IF NOT EXISTS _projectx_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)").run();
    for (const [path, sqlContent] of Object.entries(sql)) {
      const name = path.split("/").pop()!;
      await applyMigration(db, sqlContent);
      const hash = sha256Sync(sqlContent);
      await db.prepare("INSERT OR REPLACE INTO _projectx_migrations (name, sha256, applied_at) VALUES (?, ?, datetime('now'))").bind(name, hash).run();
    }

    const res = await app!.fetch(new Request("http://localhost/readyz"), { DB: db });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.checks).toEqual({
      d1: "ok",
      bindings: "ok",
      migrations: "ok",
    });

    // Assert no secrets, table rows, or stack traces
    const bodyStr = JSON.stringify(body);
    for (const pattern of SECRET_VALUE_PATTERNS) {
      expect(bodyStr).not.toMatch(pattern);
    }
    expect(bodyStr).not.toContain("stack");
  });

  test("AC1 & Task 1: GET /readyz returns 503 when a migration is missing from _projectx_migrations", async () => {
    expect(app).toBeDefined();

    // Create _projectx_migrations and apply only the first migration
    await db.prepare("CREATE TABLE IF NOT EXISTS _projectx_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)").run();
    const sortedPaths = Object.keys(sql).sort();
    const firstPath = sortedPaths[0]!;
    const firstName = firstPath.split("/").pop()!;
    await applyMigration(db, sql[firstPath]!);
    await db
      .prepare("INSERT INTO _projectx_migrations (name, sha256, applied_at) VALUES (?, ?, datetime('now'))")
      .bind(firstName, sha256Sync(sql[firstPath]!))
      .run();

    // Every migration after the first is pending, in order.
    const pendingNames = sortedPaths
      .slice(1)
      .map((p) => p.split("/").pop()!)
      .join(", ");

    const res = await app!.fetch(new Request("http://localhost/readyz"), { DB: db });
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect((body.checks as Record<string, string>)?.migrations).toBe(`pending: ${pendingNames}`);
    expect((body.checks as Record<string, string>)?.d1).toBe("ok");
    expect((body.checks as Record<string, string>)?.bindings).toBe("ok");

    const bodyStr = JSON.stringify(body);
    for (const pattern of SECRET_VALUE_PATTERNS) {
      expect(bodyStr).not.toMatch(pattern);
    }
    expect(bodyStr).not.toContain("stack");
  });

  test("AC1 & Task 1: GET /readyz returns 503 when DB binding is absent", async () => {
    expect(app).toBeDefined();

    // Calling app.fetch with empty env (no DB binding)
    const res = await app!.fetch(new Request("http://localhost/readyz"), {});
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect((body.checks as Record<string, string>)?.bindings).toBe("missing: DB");

    const bodyStr = JSON.stringify(body);
    for (const pattern of SECRET_VALUE_PATTERNS) {
      expect(bodyStr).not.toMatch(pattern);
    }
    expect(bodyStr).not.toContain("stack");
  });

  test("story 4.28: /readyz, /healthz, a 404 and a refused API call carry x-request-id; only the failures write a line", async () => {
    const lines: string[] = [];
    let refusal: { status: number; id: string | null; body: string } | undefined;
    const log = console.log;
    const error = console.error;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      const ready = await app!.fetch(new Request("http://localhost/readyz"), { DB: db });
      expect(ready.status).toBe(503); // no migrations applied in this test
      expect(ready.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
      const missing = await app!.fetch(new Request("http://localhost/no/such/route?token=planted-token"), { DB: db });
      expect(missing.status).toBe(404);
      expect(missing.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
      const echoed = await app!.fetch(new Request("http://localhost/healthz", { headers: { "x-request-id": "caller-trace-0001" } }), { DB: db });
      expect(echoed.headers.get("x-request-id")).toBe("caller-trace-0001");
      // An API call with no credential: refused, the JSON body intact after the middleware read its code.
      const refused = await app!.fetch(new Request("http://localhost/api/workspaces"), { DB: db });
      refusal = { status: refused.status, id: refused.headers.get("x-request-id"), body: await refused.text() };
    } finally {
      console.log = log;
      console.error = error;
    }
    expect(refusal).toEqual({ status: 401, id: expect.stringMatching(/^[0-9a-f-]{36}$/), body: '{"error":{"code":"UNAUTHORIZED","message":"Unauthorized"}}' });
    // The 503 and the 404 write one line each; the 200 from /healthz writes none.
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toMatchObject([
      { level: "error", event: "request_failed", status: 503, route: "/readyz", method: "GET" },
      { level: "warn", event: "request_failed", status: 404, route: "unknown" },
      { level: "warn", event: "request_failed", status: 401, route: "/api/workspaces", errorCode: "UNAUTHORIZED", requestId: refusal!.id },
    ]);
    expect(lines.join("")).not.toContain("planted");
  });

  test("AC3: A declared entity named 'healthz' or 'readyz' is refused by the assembler", () => {
    const resHealthz = assemble(
      {
        project: "test-reserved-healthz",
        bricks: ["multi-workspace", "credit-wallet"],
        entities: [
          {
            name: "healthz",
            workspaceScoped: true,
            fields: [{ name: "title", type: "text" }],
          },
        ],
      },
      catalog,
    );
    expect(resHealthz.ok).toBe(false);
    if (!resHealthz.ok) {
      expect(resHealthz.errors.some((e) => e.includes("healthz"))).toBe(true);
    }

    const resReadyz = assemble(
      {
        project: "test-reserved-readyz",
        bricks: ["multi-workspace", "credit-wallet"],
        entities: [
          {
            name: "readyz",
            workspaceScoped: true,
            fields: [{ name: "title", type: "text" }],
          },
        ],
      },
      catalog,
    );
    expect(resReadyz.ok).toBe(false);
    if (!resReadyz.ok) {
      expect(resReadyz.errors.some((e) => e.includes("readyz"))).toBe(true);
    }
  });
});
