import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { callEnd, checkBrick, checkDeclarations, findRegistrations, withoutComments } from "../lib/route-permissions-core.ts";
import type { BrickInput } from "../lib/route-permissions-core.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts", "lint-route-permissions.ts");
const FILE = "bricks/x/src/routes.ts";

const TABLE = { brick: "x", permissions: { "things.write": { description: "Write things", defaultRoles: ["owner", "admin"] } } };
const brick = (text: string, over: Partial<BrickInput> = {}): BrickInput => ({
  id: "x",
  production: true,
  files: [{ path: FILE, text }],
  permissions: [{ id: "things.write", description: "Write things", defaultRoles: ["owner", "admin"] }],
  exempt: [],
  helpers: [],
  codePermissions: TABLE,
  ...over,
});
const messages = (b: BrickInput) => checkBrick(b).problems.map((p) => p.message);
const routesOf = (text: string) => findRegistrations(withoutComments(text)).map((r) => `${r.method} ${r.path}${r.unreadable ? " ?" : ""}`);

const ROUTE = (handler: string) =>
  [
    `import { Hono } from "hono";`,
    `import { requirePermission } from "@tangebricks/sdk";`,
    `export function create() {`,
    `  const app = new Hono<Env>();`,
    `  app.get("/things", (c) => c.json([]));`,
    `  app.post("/things", async (c) => {`,
    handler,
    `    return c.json({ ok: true }, 201);`,
    `  });`,
    `  return app;`,
    `}`,
  ].join("\n");
const CHECKED = `    const denied = await requirePermission(c, TABLE, "things.write");\n    if (denied) return denied;\n    const body = await c.req.json();`;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("findRegistrations: every way of registering a route is seen", () => {
  test("any receiver, chained and multi-line registrations, routers received as parameters or default-exported", () => {
    const text = [
      `export default function mount(r: any) { r.post("/a", h); }`,
      `export default new Hono().post("/b", h)`,
      `  .put("/c", h)`,
      `  .patch(`,
      `    "/d",`,
      `    h,`,
      `  );`,
      `import { Hono as H } from "hono"; const x = new H(); x.delete(base, h);`,
      `router.all("/e/*", h);`,
      `app.get("/f", h);`,
      `headers.delete("content-type");`,
      `scoped(db, ws).delete("table", "id = ?", [id]);`,
      `await Promise.all(items.map(f));`,
    ].join("\n");
    expect(routesOf(text)).toEqual(["POST /a", "POST /b", "PUT /c", "PATCH /d", "DELETE base", "ALL /e/*"]);
  });

  test("app.on: every mutating method of an array, a single method, and a non-literal method is unreadable", () => {
    expect(routesOf(`app.on(["GET", "POST", "DELETE"], "/x", h);`)).toEqual(["POST /x", "DELETE /x"]);
    expect(routesOf(`app.on("PUT", "/y", h);`)).toEqual(["PUT /y"]);
    expect(routesOf(`app.on("GET", "/z", h);`)).toEqual([]);
    expect(routesOf(`app.on(METHODS, "/w", h);`)).toEqual(["? /w ?"]);
    expect(routesOf(`ws.on("message", (e) => e);`)).toEqual([]);
  });

  test("a route in a comment is not a route", () => {
    expect(routesOf(`// app.post("/commented", h);\n/* app.put("/c", h) */`)).toEqual([]);
  });

  test("callEnd skips strings, templates, comments and regex literals", () => {
    const text = `f(a, ")", '(', \`\${g(")")}\`, /\\(/, // )\n b /* ) */)rest`;
    expect(text.slice(callEnd(text, 1))).toBe("rest");
    expect(withoutComments(`a // x\nb /* y\nz */ "//keep"`)).toBe(`a     \nb     \n     "//keep"`);
  });
});

describe("checkBrick: only an effective check counts", () => {
  test("a checked route passes, and so does the middleware form", () => {
    expect(messages(brick(ROUTE(CHECKED)))).toEqual([]);
    const mw = `const app = new Hono();\napp.post("/things", requirePermissionMiddleware(TABLE, "things.write"), async (c) => c.json(await c.req.json()));`;
    expect(messages(brick(mw))).toEqual([]);
  });

  test("an unchecked route fails, with file and line", () => {
    expect(messages(brick(ROUTE("    await c.req.json();")))).toEqual([
      `${FILE}:6 POST /things checks no permission: no requirePermission check (call requirePermission, or list it in permissionExempt with a reason and guard)`,
    ]);
  });

  test("a discarded result fails", () => {
    expect(messages(brick(ROUTE(`    await requirePermission(c, TABLE, "things.write");`)))[0]).toContain("the check's refusal is not returned");
    expect(messages(brick(ROUTE(`    const denied = await requirePermission(c, TABLE, "things.write");\n    console.log(denied);`)))[0]).toContain(
      "the check's refusal is not returned",
    );
  });

  test("a check after the body is read, or after a database write, fails", () => {
    const afterRead = `    const body = await c.req.json();\n    const denied = await requirePermission(c, TABLE, "things.write");\n    if (denied) return denied;`;
    expect(messages(brick(ROUTE(afterRead)))[0]).toContain("after the body is read or the database is written");
    const afterWrite = `    await c.env.DB.prepare("INSERT INTO t VALUES (1)").run();\n    const denied = await requirePermission(c, TABLE, "things.write");\n    if (denied) return denied;`;
    expect(messages(brick(ROUTE(afterWrite)))[0]).toContain("after the body is read or the database is written");
  });

  test("a helper counts only when listed and when it still returns requirePermission's refusal", () => {
    const helper = (body: string) => `async function guardThing(c, p) {\n${body}\n}\n`;
    const route = ROUTE(`    const denied = await guardThing(c, "things.write");\n    if (denied) return denied;`);
    const good = helper(`  const d = await requirePermission(c, TABLE, p);\n  if (d) return d;`);
    expect(messages(brick(good + route, { helpers: [{ name: "guardThing", reason: "checks things for every route" }] }))).toEqual([]);
    // Not listed: does not count.
    expect(messages(brick(good + route))[0]).toContain("checks no permission");
    // Listed, but no longer checks.
    const stale = helper(`  return undefined;`);
    expect(messages(brick(stale + route, { helpers: [{ name: "guardThing", reason: "checks things for every route" }] }))).toContain(
      "permissionHelpers guardThing does not return requirePermission's refusal",
    );
    // Listed, but the route names no declared id.
    const noId = ROUTE(`    const denied = await guardThing(c, "things.nuke");\n    if (denied) return denied;`);
    expect(messages(brick(good + noId, { helpers: [{ name: "guardThing", reason: "checks things for every route" }] }))[0]).toContain(
      "names no declared permission",
    );
  });

  test("an exemption needs a reason and a guard found in the route (or a covering .use); otherwise it fails", () => {
    const unchecked = ROUTE("    const ok = platformOperatorRefusal(c);\n    await c.req.json();");
    const exempt = (over: Record<string, string | undefined>) => ({
      method: "POST",
      path: "/things",
      reason: "platform-operator route only",
      guard: "platformOperatorRefusal",
      ...over,
    });
    expect(messages(brick(unchecked, { exempt: [exempt({})] }))).toEqual([]);
    expect(messages(brick(unchecked, { exempt: [exempt({ reason: "" })] }))).toEqual(["permissionExempt POST /things has no reason"]);
    expect(messages(brick(unchecked, { exempt: [exempt({ guard: undefined })] }))).toEqual(["permissionExempt POST /things names no guard"]);
    // The guard was removed from the route.
    expect(messages(brick(ROUTE("    await c.req.json();"), { exempt: [exempt({})] }))).toEqual([
      "permissionExempt POST /things: its guard platformOperatorRefusal is not in the route (nor in a .use covering it)",
    ]);
    // A guard in a .use covering the path counts.
    const viaUse = `const app = new Hono();\napp.use("/things*", async (c, next) => { if (!(await resolveOperator(c))) return c.text("no", 403); await next(); });\napp.post("/things", h);`;
    expect(messages(brick(viaUse, { exempt: [exempt({ guard: "resolveOperator" })] }))).toEqual([]);
    expect(messages(brick(ROUTE(CHECKED), { exempt: [exempt({ path: "/gone" })] }))).toEqual([
      "permissionExempt POST /gone matches no unchecked mutating route",
    ]);
  });

  test("a non-literal app.on method fails in a production brick and is reported elsewhere", () => {
    const text = `const app = new Hono();\napp.on(METHODS, "/things", h);`;
    expect(messages(brick(text))[0]).toContain("whose methods cannot be read");
    expect(checkBrick(brick(text, { production: false })).problems[0]!.production).toBe(false);
  });

  test("an undeclared id, a manifest that differs from src/permissions.ts, or a wrong brick id fails", () => {
    expect(messages(brick(ROUTE(`    const denied = await requirePermission(c, TABLE, "things.nuke");\n    if (denied) return denied;`)))).toContain(
      `${FILE} checks permission things.nuke, which the manifest does not declare`,
    );
    expect(
      messages(
        brick(ROUTE(CHECKED), { codePermissions: { brick: "x", permissions: { "things.write": { description: "Write things", defaultRoles: ["owner"] } } } }),
      ),
    ).toEqual(["permission things.write differs between the manifest and src/permissions.ts (description, defaultRoles or delegable)"]);
    expect(messages(brick(ROUTE(CHECKED), { codePermissions: { ...TABLE, brick: "y" } }))).toEqual(['src/permissions.ts names brick "y", not "x"']);
    expect(messages(brick(ROUTE(CHECKED), { codePermissions: undefined }))).toEqual([
      "manifest declares permissions but src/permissions.ts has no permission table",
    ]);
  });
});

describe("CLI", () => {
  const run = (bricksDir?: string) => spawnSync(process.execPath, [SCRIPT, ...(bricksDir ? ["--bricks-dir", bricksDir] : [])], { cwd: ROOT, encoding: "utf8" });

  test("exits 0 on the repo's bricks", () => {
    const res = run();
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/OK: \d+ mutating routes in \d+ bricks; every route of the 11 production bricks/);
  });

  test("exits 1 on an unchecked route injected into a production brick (also chained, on its own line), 0 once exempt with a reason and guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "route-perm-lint-"));
    tempDirs.push(dir);
    const brickDir = join(dir, "audit-trail");
    cpSync(join(ROOT, "bricks", "audit-trail", "src"), join(brickDir, "src"), { recursive: true });
    cpSync(join(ROOT, "bricks", "audit-trail", "brick.manifest.json"), join(brickDir, "brick.manifest.json"));
    const routes = join(brickDir, "src", "routes.ts");
    const original = readFileSync(routes, "utf8");
    const text = original.replace(
      / {2}return app;\r?\n\}/,
      `  app\n    .delete("/audit/events/:id", async (c) => { assertOperator(c); return c.json({ deleted: true }); });\n  return app;\n}`,
    );
    expect(text).not.toBe(original);
    writeFileSync(routes, text);
    const failed = run(dir);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/FAIL audit-trail: .*routes\.ts:\d+ DELETE \/audit\/events\/:id checks no permission/);

    const manifest = JSON.parse(readFileSync(join(brickDir, "brick.manifest.json"), "utf8")) as { ui: { maturity: string } };
    writeFileSync(join(brickDir, "brick.manifest.json"), JSON.stringify({ ...manifest, ui: { ...manifest.ui, maturity: "beta" } }));
    const reported = run(dir);
    expect(reported.status).toBe(0);
    expect(reported.stdout).toMatch(/report audit-trail \(not production\): 1 unchecked/);

    writeFileSync(
      join(brickDir, "brick.manifest.json"),
      JSON.stringify({
        ...manifest,
        permissionExempt: [{ method: "DELETE", path: "/audit/events/:id", reason: "a test exemption with its reason", guard: "assertOperator" }],
      }),
    );
    expect(run(dir).status).toBe(0);
  });

  test("a brick folder without a manifest is skipped", () => {
    const dir = mkdtempSync(join(tmpdir(), "route-perm-lint-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "loose", "src"), { recursive: true });
    writeFileSync(join(dir, "loose", "src", "routes.ts"), `const app = new Hono();\napp.post("/x", h);\n`);
    expect(run(dir).status).toBe(0);
  });
});

describe("checkDeclarations: declared routes equal the registered ones (story 6.11)", () => {
  const DECLARED = (text: string, declared: NonNullable<BrickInput["declared"]>, over: Partial<BrickInput> = {}) => brick(text, { declared, ...over });
  const OK = [
    { method: "GET", path: "/things", operationId: "list_things" },
    { method: "POST", path: "/things", operationId: "create_thing", permission: "things.write" },
  ];
  const problemsOf = (b: BrickInput) => checkDeclarations(b).map((p) => p.message);
  // The checked route without its body read (a parsed body is declared in the last test).
  const NO_BODY = CHECKED.replace("\n    const body = await c.req.json();", "");
  const PLAIN = ROUTE(NO_BODY);

  test("GET registrations are found with includeGet; a map lookup or a KV read is not a route", () => {
    const text = [
      `app.get("/a", h);`,
      "app.get(`/b/${x}`, h);",
      `cache.get(key);`,
      `kv.get(key, "json");`,
      `kv.get(key, { type: "json" });`,
      `c.get("user");`,
      `app.get(PATH, h);`,
    ].join("\n");
    expect(findRegistrations(text, { includeGet: true }).map((r) => `${r.method} ${r.path}`)).toEqual(["GET /a", "GET /b/${x}", "GET PATH"]);
    // Without includeGet, as before: mutating routes only.
    expect(findRegistrations(text)).toEqual([]);
  });

  test("a brick that declares nothing is not checked; one whose declarations match is clean", () => {
    expect(checkDeclarations(brick(PLAIN))).toEqual([]);
    expect(problemsOf(DECLARED(PLAIN, OK))).toEqual([]);
  });

  test("a route registered but not declared fails naming the route, GET included; a declared route nobody registers fails", () => {
    expect(problemsOf(DECLARED(PLAIN, [OK[1]!]))).toEqual([`${FILE}:5 GET /things is registered but not declared in httpRoutes`]);
    expect(problemsOf(DECLARED(PLAIN, [...OK, { method: "DELETE", path: "/things/:id", operationId: "x", permission: "things.write" }]))).toEqual([
      "httpRoutes DELETE /things/:id is declared, but no file of the brick registers it",
    ]);
    // A path that is not a literal cannot be declared.
    const computed = PLAIN.replace(`app.get("/things", (c) => c.json([]));`, "app.get(`/things/${id}`, (c) => c.json([]));");
    expect(problemsOf(DECLARED(computed, OK))).toEqual([
      `${FILE}:5 GET /things/\${id}: the route's path is not a literal, so it cannot be declared; write it literally`,
      "httpRoutes GET /things is declared, but no file of the brick registers it",
    ]);
  });

  test("the permission, the exemption, the query names, the Idempotency-Key header and the body schema must match the code", () => {
    // The declared permission is not the one checked, or the check is not declared.
    expect(problemsOf(DECLARED(PLAIN, [OK[0]!, { ...OK[1]!, permission: "things.read" }]))).toEqual([
      `${FILE}:6 POST /things is declared with permission things.read, but the code checks things.write`,
    ]);
    expect(problemsOf(DECLARED(PLAIN, [OK[0]!, { method: "POST", path: "/things", operationId: "c" }]))).toEqual([
      `${FILE}:6 POST /things checks permission things.write; declare it (permission)`,
    ]);
    // The exemption differs from permissionExempt.
    const exempt = [{ method: "POST", path: "/things", reason: "a public route for the test", guard: "verifySignature", kind: "webhook" }];
    const unchecked = ROUTE(`    verifySignature(c);`);
    expect(problemsOf(DECLARED(unchecked, [OK[0]!, { method: "POST", path: "/things", operationId: "c", exempt: "public" }], { exempt }))).toEqual([
      `${FILE}:6 POST /things is declared exempt public, but permissionExempt says webhook`,
    ]);
    expect(problemsOf(DECLARED(unchecked, [OK[0]!, { method: "POST", path: "/things", operationId: "c", exempt: "webhook" }], { exempt }))).toEqual([]);
    // Story 15.12: a route that says what it answers and names no body says that it takes none, whatever else excuses it.
    const reads = ROUTE(`    verifySignature(c);\n    const body = await c.req.json();`);
    const self = [{ ...exempt[0]!, kind: "self" }];
    const declares = (more: object) =>
      problemsOf(DECLARED(reads, [OK[0]!, { method: "POST", path: "/things", operationId: "c", exempt: "self", ...more }], { exempt: self }));
    expect(declares({})).toEqual([]);
    expect(declares({ answers: { "200": {} } })).toEqual([
      `${FILE}:6 POST /things reads a JSON body but declares no body (body.from: the zod schema it parses it with)`,
    ]);
    // Query parameters read by name.
    const query = PLAIN.replace(`app.get("/things", (c) => c.json([]));`, `app.get("/things", (c) => c.json([c.req.query("limit"), c.req.query("after")]));`);
    expect(problemsOf(DECLARED(query, [{ ...OK[0]!, query: { limit: {} } }, OK[1]!]))).toEqual([
      `${FILE}:5 GET /things reads query parameters [after, limit], but declares [limit]`,
    ]);
    // The Idempotency-Key header, both ways.
    const keyed = ROUTE(`${NO_BODY}\n    const key = c.req.header("Idempotency-Key");`);
    expect(problemsOf(DECLARED(keyed, OK))).toEqual([`${FILE}:6 POST /things reads an Idempotency-Key header; declare idempotencyKey`]);
    expect(problemsOf(DECLARED(keyed, [OK[0]!, { ...OK[1]!, idempotencyKey: "optional" }]))).toEqual([]);
    // The header name is matched in any case, as HTTP header names are.
    for (const name of ["idempotency-key", "IDEMPOTENCY-KEY", "Idempotency-key"]) {
      const lower = ROUTE(`${NO_BODY}\n    const key = c.req.header('${name}');`);
      expect(problemsOf(DECLARED(lower, OK)), name).toEqual([`${FILE}:6 POST /things reads an Idempotency-Key header; declare idempotencyKey`]);
    }
    expect(problemsOf(DECLARED(PLAIN, [OK[0]!, { ...OK[1]!, idempotencyKey: "optional" }]))).toEqual([
      `${FILE}:6 POST /things is declared with idempotencyKey, but the route reads no Idempotency-Key header`,
    ]);
    // A declared body schema the route does not parse; a parsed body that is not declared.
    const parsed = ROUTE(`${CHECKED}\n    const parsed = ThingSchema.safeParse(body);`);
    expect(problemsOf(DECLARED(parsed, [OK[0]!, { ...OK[1]!, body: { from: "ThingSchema" } }]))).toEqual([]);
    expect(problemsOf(DECLARED(parsed, [OK[0]!, { ...OK[1]!, body: { from: "OtherSchema" } }]))).toEqual([
      `${FILE}:6 POST /things is declared with body schema OtherSchema, which the route does not parse`,
    ]);
    expect(problemsOf(DECLARED(parsed, OK))).toEqual([
      `${FILE}:6 POST /things reads a JSON body but declares no body (body.from: the zod schema it parses it with)`,
    ]);
  });
});

describe("CLI: declared routes and their body schemas (story 6.11)", () => {
  const run = (bricksDir: string, ...extra: string[]) =>
    spawnSync(process.execPath, [SCRIPT, "--bricks-dir", bricksDir, ...extra], { cwd: ROOT, encoding: "utf8" });
  /** A copy of edge-traffic-armor under out/ (so its imports resolve from the repo's node_modules). */
  const copy = () => {
    mkdirSync(join(ROOT, "out"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "out", "route-decl-lint-"));
    tempDirs.push(dir);
    const brickDir = join(dir, "edge-traffic-armor");
    cpSync(join(ROOT, "bricks", "edge-traffic-armor", "src"), join(brickDir, "src"), { recursive: true });
    cpSync(join(ROOT, "bricks", "edge-traffic-armor", "brick.manifest.json"), join(brickDir, "brick.manifest.json"));
    return { dir, brickDir };
  };

  test("a route added in code without a declaration fails naming it", () => {
    const { dir, brickDir } = copy();
    expect(run(dir).status).toBe(0);
    const routes = join(brickDir, "src", "routes.ts");
    writeFileSync(routes, readFileSync(routes, "utf8").replace(/ {2}return app;\r?\n\}/, `  app.get("/armor/stats", (c) => c.json({}));\n  return app;\n}`));
    const failed = run(dir);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/FAIL edge-traffic-armor: .*routes\.ts:\d+ GET \/armor\/stats is registered but not declared in httpRoutes/);
  });

  test("a body schema that drifts from the zod schema fails; --write-schemas writes the code's schema back", () => {
    const { dir, brickDir } = copy();
    const manifestFile = join(brickDir, "brick.manifest.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { httpRoutes: Array<{ operationId: string; body?: { schema: any } }> };
    const original = structuredClone(manifest.httpRoutes.find((r) => r.operationId === "add_ip_rule")!.body!.schema);
    manifest.httpRoutes.find((r) => r.operationId === "add_ip_rule")!.body!.schema.properties.ipOrCidr.maxLength = 4096;
    writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    const failed = run(dir);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("httpRoutes POST /armor/rules: its body schema differs from AddRuleSchema in src/routes.ts");
    const written = run(dir, "--write-schemas");
    expect(written.status).toBe(0);
    expect(written.stdout).toContain("wrote the body schemas of edge-traffic-armor");
    const after = JSON.parse(readFileSync(manifestFile, "utf8")) as typeof manifest;
    expect(after.httpRoutes.find((r) => r.operationId === "add_ip_rule")!.body!.schema).toEqual(original);
    expect(run(dir).status).toBe(0);
  });

  test("every declared body schema in the repo is exactly z.toJSONSchema of the route's zod schema", async () => {
    const { checkBodySchemas } = await import("../lint-route-permissions.ts");
    let checked = 0;
    for (const name of readdirSync(join(ROOT, "bricks"))) {
      const manifest = join(ROOT, "bricks", name, "brick.manifest.json");
      if (!existsSync(manifest) || !readFileSync(manifest, "utf8").includes('"httpRoutes"')) continue;
      const { problems, written } = await checkBodySchemas(join(ROOT, "bricks", name), false);
      expect(problems, name).toEqual([]);
      expect(written).toBe(false);
      checked += 1;
    }
    expect(checked).toBeGreaterThanOrEqual(8);
  });
});
