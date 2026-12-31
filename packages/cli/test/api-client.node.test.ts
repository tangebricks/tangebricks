// Story 15.11: the typed API client of a created app. The types come from the app's own openapi.json, a call with a
// wrong field does not type-check, and what the client sends and answers is checked against a stand-in fetch.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, test, vi } from "vitest";
import { entityOpenApi, parseEntities, workspaceHeaderParameter } from "@tangebricks/sdk";
import { catalog } from "../../assembler/catalog.generated.ts";
import preset from "../../../presets/reference-ai-saas.blueprint.json" with { type: "json" };
import { addClient } from "../src/add-client.ts";
import { API_TYPES, apiTypes, main } from "../src/api-client.ts";
import { describeTables, mergeOpenApi } from "../src/app-openapi.ts";
import { createClient } from "../src/client/api.ts";
import type { Notes, NotesCreate, NotesUpdate } from "../src/client/api.types.ts";
import { withClientScripts } from "../src/ejected-files.ts";
import { planEject } from "../src/eject.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const root = mkdtempSync(join(tmpdir(), "api-client-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NOTES = [
  {
    name: "notes",
    fields: [
      { name: "title", type: "text", required: true },
      { name: "done", type: "boolean" },
      { name: "status", type: "enum", values: ["open", "closed"] },
      { name: "due", type: "date" },
      { name: "price", type: "money", currencies: ["INR", "USD"] },
    ],
  },
];
const context = { mountAt: "/api", brick: "dynamic-entities", tag: "dynamic-entities", workspaceHeader: true };
function tables(entities: unknown): Record<string, unknown> {
  const parsed = parseEntities(entities);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const all = parsed.entities.map((entity) => entityOpenApi(entity, context));
  return {
    openapi: "3.1.0",
    paths: Object.assign({}, ...all.map((one) => one.paths)) as unknown,
    components: { schemas: Object.assign({}, ...all.map((one) => one.schemas)) as unknown },
  };
}

function app(): Record<string, string> {
  const plan = planEject({ blueprint: preset, catalog, repoRoot, date: "2026-12-30", mode: "registry" });
  if (!plan.ok) throw new Error(plan.errors.join("\n"));
  return plan.files;
}
function write(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/**
 * The type errors of `use.ts` beside the client, with the browser's types. (create:check type-checks the client in a
 * really created app, with the Workers' types.)
 */
function typeErrors(name: string, types: string, use: string): string[] {
  const dir = write(name, { "client/api.types.ts": types, "use.ts": use });
  cpSync(join(repoRoot, "packages/cli/src/client/api.ts"), join(dir, "client/api.ts"));
  const program = ts.createProgram([join(dir, "use.ts")], {
    target: ts.ScriptTarget.ES2022,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    strict: true,
    noUncheckedIndexedAccess: true,
    verbatimModuleSyntax: true,
    skipLibCheck: true,
    noEmit: true,
  });
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => `TS${d.code} ${d.file?.fileName.split("/").pop() ?? ""}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
}
const START =
  'import { createClient } from "./client/api";\nimport type { Notes } from "./client/api.types";\nconst api = createClient({ workspaceId: "w" });\n';

describe("the types", () => {
  test("the sample beside the client is what the generator writes for one table", () => {
    const sample = readFileSync(join(repoRoot, "packages/cli/src", API_TYPES), "utf8").replaceAll("\r\n", "\n");
    expect(sample).toBe(apiTypes(tables(NOTES)));
  });

  test("odd documents: names, comments, unions, references and routes without JSON", () => {
    const text = apiTypes({
      paths: {
        '/a"b/{x-y}': {
          parameters: [{ $ref: "#/components/parameters/X" }],
          post: {
            summary: "Ends */ export const x = 1; /*\nhere",
            parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "integer" } }],
            requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/record" } } } },
            responses: { "200": { content: { "text/csv": {} } } },
          },
          get: {
            responses: {
              "200": { content: { "application/problem+json; charset=utf-8": { schema: { $ref: "#/components/schemas/api_routes" } } } },
              "204": { description: "Nothing" },
            },
          },
        },
      },
      components: {
        parameters: { X: { name: "x-y", in: "path", required: true, schema: { type: "string" } } },
        schemas: {
          record: {
            type: "object",
            properties: { "a-b": { type: ["string", "null"] }, list: { type: "array", items: { enum: ["a", 1] } } },
            required: ["a-b"],
          },
          api_routes: { allOf: [{ $ref: "#/components/schemas/record" }, { oneOf: [{ type: "object", properties: { n: { const: 1 } } }, { type: "null" }] }] },
        },
      },
    });
    expect(text).toContain("/** Ends *\\/ export const x = 1; /* here */");
    expect(text).toContain('"a-b": string | null;\n  list?: ("a" | 1)[];');
    expect(text).toContain("export interface Record2 {");
    expect(text).toMatch(/export type ApiRoutes2 = Record2 & \(\{[\s\S]*\} \| null\);/);
    expect(text).toContain(
      'path: {\n        "x-y": string;\n      };\n      headers: {\n        "Idempotency-Key": string;\n      };\n      body?: Record2;\n      answer: unknown;',
    );
    expect(text).toContain("answer: ApiRoutes2 | undefined;");
    expect(typeErrors("odd", text, 'import type { ApiRoutes } from "./client/api.types";\nexport type R = ApiRoutes;\n')).toEqual([]);
  });

  test("a created app has them, up to date, with its bricks' routes and without the placeholders", () => {
    const files = app();
    const types = files[API_TYPES]!;
    expect(types).toBe(apiTypes(JSON.parse(files["openapi.json"]!)));
    expect(types).toContain('"/api/api-keys": {');
    expect(types).toContain('role?: "member" | "admin";');
    // credit-wallet declares no routes, so the app only knows their prefix.
    expect(catalog.bricks["credit-wallet"]!.manifest.httpRoutes).toBeUndefined();
    expect(types).not.toContain('"/api/wallet": {');
    expect(types).toContain("//   /api/wallet\n");
    expect(JSON.parse(files["package.json"]!).scripts).toMatchObject({
      client: "node scripts/api-client.mjs",
      typecheck: "node scripts/api-client.mjs --check && tsc --noEmit",
    });
    expect(files["scripts/add-entity.lib.mjs"]).toContain('from "./api-client.lib.mjs"');
    expect(files["AGENTS.md"]).toContain("## Calling the API");
    const use = 'import { createClient } from "./client/api";\nconst api = createClient();\n';
    const good =
      'const made = await api.post("/api/api-keys", { body: { name: "ci", role: "admin" }, headers: { "Idempotency-Key": "k" } });\nexport { made };\n';
    expect(typeErrors("app", types, use + good)).toEqual([]);
    const bad = typeErrors("app", types, `${use}await api.post("/api/api-keys", { body: { name: "ci", role: "owner" } });\nexport {};\n`);
    expect(bad).toEqual([expect.stringMatching(/^TS2322 use\.ts: Type '"owner"'/)]);
  }, 120_000);
});

describe("the routes of the bricks (story 15.12)", () => {
  const types = app()[API_TYPES]!;
  const head = 'import { createClient } from "./client/api";\nconst api = createClient({ workspaceId: "w" });\n';

  test("what a route takes and answers is typed: sign-in, workspaces, API keys and plans", () => {
    const use = `${head}
const made = await api.post("/api/workspaces", { body: { name: "Acme" } });
if (made.ok) { const id: string = made.data.workspace.id; const role: "owner" = made.data.workspace.role; console.log(id, role); }
const invites = await api.get("/api/workspaces/{id}/invites", { path: { id: "w" } });
if (invites.ok) for (const { id, token } of invites.data.invites) { const name: string = id; const link: string | null = token; console.log(name, link); }
const gone = await api.delete("/api/workspaces/{id}/invites/{token}", { path: { id: "w", token: "invite_1" } });
if (gone.ok) console.log("id" in gone.data ? gone.data.id : gone.data.token);
const key = await api.post("/api/api-keys", { body: { name: "ci" } });
if (key.ok) { const once: string | null = key.data.rawKey; console.log(once); }
const plan = await api.get("/api/subscriptions/current");
if (plan.ok) { const status: "active" | "past_due" | "canceled" | "trialing" = plan.data.subscription.status; console.log(status); }
await api.post("/api/auth/logout");
await api.post("/api/subscriptions/cancel");
await api.post("/api/subscriptions/cancel", { body: { immediately: true } });
`;
    expect(typeErrors("bricks", types, use)).toEqual([]);
  }, 120_000);

  test("the guide's example of a session, a workspace switch and an API key compiles", () => {
    const guide = readFileSync(join(repoRoot, "docs/typed-client.md"), "utf8").replaceAll("\r\n", "\n");
    const code = /### Sign in, switch workspace, make an API key\n[\s\S]*?```ts\n([\s\S]*?)```/.exec(guide)![1]!;
    expect(code).toContain("switchWorkspace");
    expect(typeErrors("guide", types, code)).toEqual([]);
  }, 60_000);

  test.each([
    ["a body where the route takes none", 'await api.post("/api/auth/logout", { body: { all: true } });', /^TS2353 .*'body' does not exist/],
    ["a null used as text", 'const a = await api.post("/api/api-keys", { body: { name: "ci" } }); if (a.ok) a.data.rawKey.length;', /^TS18047 /],
    [
      "an answer's field that does not exist",
      'const a = await api.get("/api/workspaces"); if (a.ok) a.data.workspaces[0]?.owner;',
      /^TS2551 .*'owner' does not exist|^TS2339 /,
    ],
    ["a webhook of a payment provider", 'await api.post("/api/plans/webhook", { body: {} });', /^TS2345 /],
  ])(
    "%s fails the type check",
    (_name, line, error) => expect(typeErrors("bricks-bad", types, `${head}${line}\nexport {};\n`)).toEqual([expect.stringMatching(error)]),
    60_000,
  );

  test("a webhook is left out and named, also when it is all a path has", () => {
    expect(types).not.toContain('"/api/plans/webhook"');
    expect(types).toContain("// Not here, because another service calls them (a payment provider, for example):\n//   /api/plans/webhook\n");
    const done = { responses: { "200": { description: "Done" } } };
    const text = apiTypes({
      paths: { "/api/a": { get: done, post: { ...done, "x-px-exempt": "webhook" } }, "/api/b": { post: { ...done, "x-px-exempt": "self" } } },
    });
    expect(text).toContain("//   /api/a\n");
    expect(text).toMatch(/"\/api\/a": \{\n\s+get: /);
    expect(text).toContain('"/api/b": {');
  });

  test("a brick that says nothing about answers or bodies gets the types it had", () => {
    const operation = {
      "x-px-brick": "old",
      responses: { "2XX": { content: { "application/json": { schema: { type: "object", additionalProperties: true } } } } },
    };
    const text = apiTypes({
      paths: { "/api/old": { post: operation }, "/api/new": { post: { ...operation, "x-px-body": "none", responses: { "204": {} } } } },
    });
    const [old = "", now = ""] = text.slice(text.indexOf("interface ApiRoutes")).split('"/api/new": {');
    expect(old).toContain("does not say what this route takes. */\n      body?: unknown;\n      answer: Record<string, unknown>;");
    expect(now).not.toContain("body");
    expect(now).toContain("answer: undefined;");
  });
});

describe("a call", () => {
  const types = apiTypes(tables(NOTES));

  test("typed input and output", () => {
    const use = `${START}
const made = await api.post("/api/notes", { body: { title: "a", price: { amount: 5, currency: "INR" }, due: null } });
if (made.ok) { const note: Notes = made.data.item; const done: boolean | null = note.done; const status: "open" | "closed" | null = note.status; console.log(done, status); }
else { const code: string = made.error.code; console.log(code); }
const all = await api.get("/api/notes", { query: { limit: 5 } });
const every = await api.get("/api/notes");
if (all.ok && every.ok) { const total: number = all.data.total; console.log(total, every.data.items[0]?.title); }
await api.patch("/api/notes/{id}", { path: { id: "1" }, body: { done: true }, workspaceId: "other" });
const gone = await api.delete("/api/notes/{id}", { path: { id: "1" } });
if (gone.ok) { const yes: true = gone.data.deleted; console.log(yes); }
const other = await api.request<{ id: string }>("POST", "/api/mine", { body: { name: "x" } });
if (other.ok) console.log(other.data.id);
`;
    expect(typeErrors("good", types, use)).toEqual([]);
  }, 120_000);

  test.each([
    ["an unknown field", 'await api.post("/api/notes", { body: { title: "a", colour: "red" } });', /^TS2353 .*'colour' does not exist/],
    ["a field of another type", 'await api.post("/api/notes", { body: { title: 1 } });', /^TS2322 .*'number' is not assignable to type 'string'/],
    ["a required field left out", 'await api.post("/api/notes", { body: { done: true } });', /^TS2741 .*'title' is missing/],
    ["no body", 'await api.post("/api/notes");', /^TS2554 .*Expected 2 arguments/],
    ["no path value", 'await api.get("/api/notes/{id}");', /^TS2554 /],
    ["an unknown query parameter", 'await api.get("/api/notes", { query: { page: 2 } });', /^TS2353 .*'page' does not exist/],
    ["a path without that method", 'await api.delete("/api/notes", {} as never);', /^TS2345 /],
    [
      "a field that is not in the answer",
      'const a = await api.get("/api/notes"); if (a.ok) a.data.items[0]?.workspace_id;',
      /^TS2339 .*'workspace_id' does not exist/,
    ],
    ["data before ok is checked", 'const a = await api.get("/api/notes"); a.data;', /^TS2339 .*'data' does not exist/],
  ])(
    "%s fails the type check",
    (_name, line, error) => {
      const errors = typeErrors("bad", types, `${START}export type N = Notes;\n${line}\n`);
      expect(errors).toEqual([expect.stringMatching(error)]);
    },
    60_000,
  );

  const answering = (status: number, body: string | null) => vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status }));

  test("what is sent: address, workspace, key, query and body", async () => {
    const send = answering(200, '{"item":{"id":"1"}}');
    let workspace: string | undefined;
    const api = createClient({ baseUrl: "https://app.test/", apiKey: "k", workspaceId: () => workspace, headers: { "x-a": "1" }, fetch: send });
    const body: NotesUpdate = { done: null };
    const answer = await api.patch("/api/notes/{id}", { path: { id: "a/b?" }, body });
    expect(answer).toMatchObject({ ok: true, status: 200 });
    const note: Notes | undefined = answer.ok ? answer.data.item : undefined;
    expect(note?.id).toBe("1");
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("https://app.test/api/notes/a%2Fb%3F");
    expect(init).toMatchObject({ method: "PATCH", body: '{"done":null}' });
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({ authorization: "Bearer k", "content-type": "application/json", "x-a": "1" });
    expect("credentials" in init).toBe(false);
    workspace = "w1";
    await api.get("/api/notes", { query: { limit: 2 } });
    expect(send.mock.calls[1]![0]).toBe("https://app.test/api/notes?limit=2");
    expect(new Headers(send.mock.calls[1]![1].headers).get("x-workspace-id")).toBe("w1");
    await api.get("/api/notes", { workspaceId: "w2" });
    expect(new Headers(send.mock.calls[2]![1].headers).get("x-workspace-id")).toBe("w2");
    const row: NotesCreate = { title: "a" };
    await createClient({ credentials: "include", fetch: send }).post("/api/notes", { body: row });
    expect(send.mock.calls[3]).toMatchObject(["/api/notes", { credentials: "include" }]);
  });

  test("a path value that would call another route is refused, and so is another address", async () => {
    const send = answering(200, "{}");
    const api = createClient({ apiKey: "k", fetch: send });
    for (const id of ["", ".", "..", undefined as unknown as string])
      await expect(api.delete("/api/notes/{id}", { path: { id } })).rejects.toThrow("is not a value for {id}");
    for (const path of ["//evil.test/x", "https://evil.test/x", "/\\evil.test", "api/notes"])
      await expect(api.request("GET", path)).rejects.toThrow("a path starts with one /");
    expect(send).not.toHaveBeenCalled();
  });

  test.each([
    [404, '{"error":{"code":"NOT_FOUND","message":"Not found"}}', "NOT_FOUND", "Not found"],
    [400, '{"error":"Missing workspace context"}', "HTTP_400", "Missing workspace context"],
    [403, '{"error":"Workspace suspended","code":"WORKSPACE_SUSPENDED"}', "WORKSPACE_SUSPENDED", "Workspace suspended"],
    [401, '{"code":"INVALID_CODE","message":"Wrong code"}', "INVALID_CODE", "Wrong code"],
    [502, "<h1>Bad gateway</h1>", "HTTP_502", "The app answered 502"],
    [500, null, "HTTP_500", "The app answered 500"],
    [200, "<h1>Hello</h1>", "NOT_JSON", "The answer is not JSON"],
  ])("a %i with %s is an error with a code and a message", async (status, body, code, message) => {
    expect(await createClient({ fetch: answering(status, body) }).get("/api/notes")).toMatchObject({ ok: false, status, error: { code, message } });
  });

  test("an empty answer has no data", async () => {
    expect(await createClient({ fetch: answering(204, null) }).request("DELETE", "/api/x")).toMatchObject({ ok: true, status: 204, data: undefined });
  });
});

describe("the placeholder of a brick that does not declare its routes", () => {
  const open = { "application/json": { schema: { type: "object", additionalProperties: true } } };
  const placeholder = {
    operationId: "post_multi_workspace_workspaces",
    "x-px-brick": "multi-workspace",
    requestBody: { required: false, content: open },
    responses: { "200": { description: "Successful response", content: open } },
  };
  const typesOf = (post: object) => apiTypes({ paths: { "/api/workspaces": { post } } });

  test("has no types until the user describes it in place", () => {
    expect(typesOf(placeholder)).toContain("export interface ApiRoutes {}");
    const schema = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };
    const content = { "application/json": { schema } };
    expect(typesOf({ ...placeholder, requestBody: { required: true, content } })).toContain("body: {\n        name: string;");
    expect(typesOf({ ...placeholder, responses: { "201": { content } } })).toContain("answer: {\n        name: string;");
    expect(typesOf({ ...placeholder, responses: { "204": { description: "Done" } } })).toContain("answer: undefined;");
    expect(typesOf({ ...placeholder, responses: { "201": { content } } })).not.toContain("does not describe the routes");
  });
});

describe("npm run client", () => {
  const run = (dir: string, ...argv: string[]) => {
    const lines: string[] = [];
    return { code: main(argv, dir, (line) => lines.push(line)), out: lines.join("\n") };
  };

  test("writes the types; --check fails when openapi.json changed since, and says what to run", () => {
    const dir = write("command", { "openapi.json": JSON.stringify(tables(NOTES)), "client/api.ts": "" });
    expect(run(dir).code).toBe(0);
    expect(run(dir, "--check")).toEqual({ code: 0, out: "" });
    // git may have given the file Windows line ends.
    writeFileSync(join(dir, API_TYPES), readFileSync(join(dir, API_TYPES), "utf8").replaceAll("\n", "\r\n"));
    expect(run(dir, "--check").code).toBe(0);
    writeFileSync(join(dir, "openapi.json"), JSON.stringify(tables([...NOTES, { name: "tags", fields: [{ name: "label", type: "text", required: true }] }])));
    const before = readFileSync(join(dir, API_TYPES), "utf8");
    const old = run(dir, "--check");
    expect(old.code).toBe(1);
    expect(old.out).toContain("client/api.types.ts is out of date");
    expect(old.out).toContain("Run `npm run client`");
    expect(readFileSync(join(dir, API_TYPES), "utf8")).toBe(before);
    expect(run(dir).code).toBe(0);
    expect(readFileSync(join(dir, API_TYPES), "utf8")).toContain("export interface TagsCreate {");
    expect(run(dir, "--chekc").code).toBe(1);
    rmSync(join(dir, "client"), { recursive: true });
    expect(run(dir, "--check").code).toBe(0);
  });
});

describe("an app made before the client", () => {
  /** openapi.json as release 0.6.0 wrote it for a table `notes`, with a route of the user's own. */
  const older = () => {
    const doc = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/openapi-before-client.json"), "utf8")) as { paths: Record<string, unknown> };
    doc.paths["/api/mine"] = { get: { responses: {} } };
    return `${JSON.stringify(doc, null, 2)}\n`;
  };

  test("`tangebricks client` gives it the client, its command, the check, and right answers for its tables", () => {
    const pkg = { name: "a", scripts: { typecheck: "tsc --noEmit", dev: "x" } };
    const dir = write("older", { "package.json": JSON.stringify(pkg), "openapi.json": older(), "src/entities.json": JSON.stringify(NOTES) });
    const lines: string[] = [];
    expect(addClient([], dir, (l) => lines.push(l))).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts).toEqual({
      typecheck: "node scripts/api-client.mjs --check && tsc --noEmit",
      dev: "x",
      client: "node scripts/api-client.mjs",
    });
    const types = readFileSync(join(dir, API_TYPES), "utf8");
    expect(types).toMatch(/get: \{\n {6}path: \{[\s\S]*?answer: \{\n {8}item: Notes;/);
    expect(types).toContain("limit?: number;");
    expect(types).toContain('"/api/mine"');
    expect(existsSync(join(dir, "scripts/api-client.lib.mjs"))).toBe(true);
    // A second run keeps the client the user edited, and changes nothing.
    writeFileSync(join(dir, "client/api.ts"), "// mine\n");
    lines.length = 0;
    expect(addClient([], dir, (l) => lines.push(l))).toBe(0);
    expect(readFileSync(join(dir, "client/api.ts"), "utf8")).toBe("// mine\n");
    expect(lines.join("\n")).not.toContain("wrote");
  });

  test("the table is then described as in a new app", () => {
    const { paths, components } = JSON.parse(describeTables(older(), NOTES).text) as { paths: Record<string, unknown>; components: { schemas: unknown } };
    delete paths["/api/mine"];
    const now = JSON.parse(JSON.stringify(tables(NOTES))) as { paths: unknown; components: { schemas: unknown } };
    expect(paths).toEqual(now.paths);
    expect(components.schemas).toEqual(now.components.schemas);
  });

  test("what the user changed in openapi.json stays, now and when the command runs again", () => {
    type Doc = {
      paths: Record<string, Record<string, Record<string, unknown>>>;
      components: { schemas: Record<string, { properties: Record<string, unknown> }> };
    };
    const doc = JSON.parse(older()) as Doc;
    const own = {
      "200": { description: "my answer", content: { "application/json": { schema: { type: "object", properties: { mine: { type: "string" } } } } } },
    };
    doc.paths["/api/notes/{id}"]!.get!.responses = own;
    doc.paths["/api/notes"]!.get!.summary = "My notes";
    doc.components.schemas.Notes!.properties.extra = { type: "string" };
    delete doc.paths["/api/notes/{id}"]!.delete;
    const { text: once, kept } = describeTables(JSON.stringify(doc), NOTES);
    expect(kept).toEqual(["GET /api/notes/{id}"]);
    const after = JSON.parse(once) as Doc;
    expect(after.paths["/api/notes/{id}"]!.get!.responses).toEqual(own);
    expect(after.paths["/api/notes/{id}"]!.delete).toBeUndefined();
    expect(after.paths["/api/notes"]!.get!.summary).toBe("My notes");
    expect(JSON.stringify(after.paths["/api/notes"]!.get!.responses)).toContain('"total"');
    expect(Object.keys(after.components.schemas.Notes!.properties)).toContain("extra");
    expect(Object.keys(after.components.schemas.Notes!.properties)).not.toContain("workspace_id");
    expect(describeTables(once, NOTES).text).toBe(once);
  });

  test("a description of a field stays, and the field can still be null", () => {
    const doc = JSON.parse(older()) as { components: { schemas: Record<string, { properties: Record<string, object> }> } };
    doc.components.schemas.Notes!.properties.done = { ...doc.components.schemas.Notes!.properties.done, description: "Finished?" };
    const { text, kept } = describeTables(JSON.stringify(doc), NOTES);
    expect(kept).toEqual([]);
    expect(apiTypes(JSON.parse(text))).toContain("/** Finished? */\n  done: boolean | null;");
  });

  test("a table its older add-entity adds later is right after the command runs again", () => {
    const pkg = JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } });
    const dir = write("later", { "package.json": pkg, "openapi.json": '{ "paths": {} }', "src/entities.json": "[]" });
    expect(addClient([], dir, () => {})).toBe(0);
    writeFileSync(join(dir, "openapi.json"), older());
    writeFileSync(join(dir, "src/entities.json"), JSON.stringify(NOTES));
    expect(addClient([], dir, () => {})).toBe(0);
    expect(readFileSync(join(dir, API_TYPES), "utf8")).toMatch(/post: \{\n {6}body: NotesCreate;\n {6}answer: \{\n {8}item: Notes;/);
  });

  test("a client/api.types.ts of the user's own is not overwritten", () => {
    const own = { "package.json": "{}", "openapi.json": older(), "client/api.types.ts": "export type Mine = 1;\n" };
    const dir = write("own-types", own);
    const lines: string[] = [];
    expect(addClient([], dir, (l) => lines.push(l))).toBe(1);
    expect(lines.join()).toContain("client/api.types.ts is there already");
    for (const [path, text] of Object.entries(own)) expect(readFileSync(join(dir, path), "utf8")).toBe(text);
    expect(existsSync(join(dir, "scripts"))).toBe(false);
    expect(main([], dir, (l) => lines.push(l))).toBe(1);
    expect(readFileSync(join(dir, API_TYPES), "utf8")).toBe(own["client/api.types.ts"]);
  });

  test("scripts of the user's own are kept, with a note", () => {
    const text = JSON.stringify({ scripts: { client: "vite", typecheck: "tsc -b" } });
    const { text: after, notes } = withClientScripts(text);
    expect(after).toBe(text);
    expect(notes).toHaveLength(2);
  });

  test("outside an app nothing is written", () => {
    const dir = write("nothing", { "a.txt": "" });
    expect(addClient([], dir, () => undefined)).toBe(1);
    expect(existsSync(join(dir, "client"))).toBe(false);
  });

  test("a table that is not described, and a broken list, are left alone", () => {
    expect(describeTables(older(), [{ name: "other", fields: [{ name: "a", type: "text" }] }])).toEqual({
      text: older(),
      kept: ["the table other (no list route with the operationId list_other)"],
    });
    expect(describeTables(older(), "x")).toEqual({ text: older(), kept: [] });
  });
});

describe("openapi.json in an upgrade", () => {
  const op = (id: string, more: object = {}) => ({ operationId: id, "x-px-brick": "b", responses: { default: {} }, ...more });
  const doc = (paths: object) => JSON.stringify({ paths, components: { schemas: { Mine: {} }, securitySchemes: {} } });

  test("takes added, changed and removed operations; keeps the user's", () => {
    const query = { parameters: [{ name: "q", in: "query" }] };
    const before = doc({ "/a": { get: op("a") }, "/b": { get: op("b") }, "/c": { post: op("c") }, "/d": { get: op("d") }, "/e": { get: op("e") } });
    const after = doc({ "/a": { get: op("a", query), post: op("a2") }, "/c": { post: op("c", query) }, "/d": { get: op("d", query) }, "/e": { get: op("e") } });
    const ours = doc({
      // The user says what it answers; the release changes what it takes.
      "/a": { get: { ...op("a"), responses: { "200": {} } } },
      "/b": { get: op("b"), post: op("mine") },
      "/c": { post: op("c", { parameters: [{ name: "own", in: "query" }] }) },
      "/e": { get: op("e", { summary: "my words" }) },
    });
    const { text, kept } = mergeOpenApi(ours, before, after)!;
    expect(kept).toEqual(["POST /c"]);
    expect(JSON.parse(text)).toEqual({
      paths: {
        "/a": { get: { ...op("a", query), responses: { "200": {} } }, post: op("a2") },
        "/b": { post: op("mine") },
        "/c": { post: op("c", { parameters: [{ name: "own", in: "query" }] }) },
        "/e": { get: op("e", { summary: "my words" }) },
      },
      components: { schemas: { Mine: {} }, securitySchemes: {} },
    });
    expect(mergeOpenApi(ours, before, before)).toEqual({ text: ours, kept: [] });
    expect(mergeOpenApi("{", before, after)).toBeUndefined();
  });

  test("an operation as an older release worded it is not taken for the user's", () => {
    const header = (required: boolean, description: string) => ({ name: "X-Workspace-Id", in: "header", required, schema: { type: "string" }, description });
    const json = { "application/json": { schema: { type: "object", additionalProperties: true } } };
    const older = {
      ...op("a", { parameters: [header(true, "Workspace context identifier")] }),
      responses: { default: { description: "The route's JSON answer: its own status, and `{ error: { code, message } }` on a refusal", content: json } },
    };
    const now = (more: object[]) => ({
      ...op("a", { parameters: [workspaceHeaderParameter(), ...more] }),
      responses: { "2XX": { content: json }, default: {} },
    });
    const next = now([{ name: "q", in: "query" }]);
    const { text, kept } = mergeOpenApi(doc({ "/a": { get: older } }), doc({ "/a": { get: now([]) } }), doc({ "/a": { get: next } }))!;
    expect(kept).toEqual([]);
    expect(JSON.parse(text).paths).toEqual({ "/a": { get: next } });
  });
});
