// Story 15.11: an upgrade whose new release changes a brick's routes, in an app with the typed API client. openapi.json
// and the client's types follow it, what the user wrote stays, and a run that fails puts both back. npm is a stand-in,
// except for the client's script and its check, which are the real code (upgrade-fixture.ts).
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { API_TYPES, main as client } from "../src/api-client.ts";
import { app, bump, fakeRegistry, pinned, read, run, snapshot, tools } from "./upgrade-fixture.ts";
import type { Release } from "./upgrade-fixture.ts";

const BRICK = "@tangebricks/in-app-notifications";
const LIST = "/api/notifications";
type Route = { method: string; path: string; operationId: string; query?: Record<string, unknown> };
type Operation = Record<string, unknown> & { parameters?: Array<{ name: string }>; responses?: unknown };
type Doc = { paths: Record<string, Record<string, Operation>> };

/** The list takes one more query parameter, and a route is new. Nothing else changes: no migration, no wiring. */
const routes: Release = {
  version: bump(pinned(BRICK), 2),
  manifest: (m) => {
    const all = m.httpRoutes as Route[];
    const list = all.find((r) => r.method === "GET" && `/api${r.path}` === LIST)!;
    list.query = { ...list.query, fixture: { type: "string" } };
    all.push({ ...structuredClone(list), path: `${list.path}/fixture`, operationId: "list_fixture_notifications" });
  },
};
const registry = () => fakeRegistry({ [BRICK]: routes });

/** The stand-ins, with the app's real `npm run client`; `fail` names the step that fails. */
function npm(dir: string, fail?: "install" | "migrations" | "client", git?: { repo: boolean; dirty: string[] }) {
  const t = tools(fail === "client" ? undefined : fail, git);
  return {
    ...t,
    exec: (command: "npm" | "npx" | "node", args: string[]) => {
      const ran = t.exec(command, args);
      const lines: string[] = [];
      // `npm run typecheck` fails on old types first, as the app's does.
      if (args.join(" ") === "run typecheck" && client(["--check"], dir, (line) => lines.push(line)) !== 0) return { status: 1, output: lines.join("\n") };
      if (command !== "node") return ran;
      expect(args).toEqual(["scripts/api-client.mjs"]);
      const status = client([], dir, (line) => lines.push(line));
      return fail === "client" ? { status: 1, output: "client: broken" } : { status, output: lines.join("\n") };
    },
  };
}
const openapi = (dir: string) => JSON.parse(read(dir, "openapi.json")) as Doc;
function edit(dir: string, change: (doc: Doc) => void): void {
  const doc = openapi(dir);
  change(doc);
  writeFileSync(join(dir, "openapi.json"), `${JSON.stringify(doc, null, 2)}\n`);
  expect(client([], dir, () => {})).toBe(0);
}
const parameters = (operation?: Operation) => (operation?.parameters ?? []).map((p) => p.name);

describe("an upgrade that changes routes, in an app with the client", () => {
  test("openapi.json and the types follow; the user's client, routes and answers stay", () => {
    const dir = app();
    const answer = {
      "200": { description: "mine", content: { "application/json": { schema: { type: "object", properties: { own_answer: { type: "string" } } } } } },
    };
    edit(dir, (doc) => {
      doc.paths[LIST]!.get!.responses = answer;
      doc.paths["/api/mine"] = { get: { summary: "My route", responses: {} } };
    });
    writeFileSync(join(dir, "client/api.ts"), `${read(dir, "client/api.ts")}// my change\n`);
    const before = snapshot(dir);
    expect(read(dir, API_TYPES)).not.toContain("fixture");

    const dry = run(dir, [], registry(), npm(dir));
    expect(dry.out).toContain("openapi.json: the routes the new releases change are described anew");
    expect(snapshot(dir)).toEqual(before);

    const r = run(dir, ["--apply"], registry(), npm(dir));
    expect(r.code).toBe(0);
    expect(r.ran.filter((line) => !line.startsWith("git"))).toEqual([
      "npm install --no-audit --no-fund",
      "node scripts/api-client.mjs",
      "npx wrangler d1 migrations apply DB --local",
      "npm run typecheck",
    ]);
    const doc = openapi(dir);
    expect(parameters(doc.paths[LIST]!.get)).toContain("fixture");
    expect(doc.paths[LIST]!.get!.responses).toEqual(answer);
    expect(doc.paths[`${LIST}/fixture`]!.get).toBeDefined();
    expect(doc.paths["/api/mine"]!.get!.summary).toBe("My route");
    expect(client(["--check"], dir, () => {})).toBe(0);
    for (const text of ["fixture?: string;", `"${LIST}/fixture": {`, "own_answer?: string;", '"/api/mine": {']) expect(read(dir, API_TYPES)).toContain(text);
    const after = snapshot(dir);
    expect(
      Object.keys(after)
        .filter((path) => after[path] !== before[path])
        .sort(),
    ).toEqual([API_TYPES, "openapi.json", "package.json", "project.json"].sort());
  });

  test.each(["install", "client", "migrations"] as const)("a failing %s puts openapi.json and the types back byte for byte", (step) => {
    const dir = app();
    const before = snapshot(dir);
    const r = run(dir, ["--apply"], registry(), npm(dir, step));
    expect(r.code).toBe(1);
    expect(r.out).toContain("every file it wrote was put back");
    expect(snapshot(dir)).toEqual(before);
  });

  test("a parameter list both changed is kept as the user has it, and named", () => {
    const dir = app();
    edit(dir, (doc) => doc.paths[LIST]!.get!.parameters!.push({ name: "own", in: "query" } as { name: string }));
    const r = run(dir, ["--apply"], registry(), npm(dir));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`openapi.json has your own description of GET ${LIST}`);
    expect(parameters(openapi(dir).paths[LIST]!.get)).toContain("own");
    expect(parameters(openapi(dir).paths[LIST]!.get)).not.toContain("fixture");
    expect(openapi(dir).paths[`${LIST}/fixture`]).toBeDefined();
  });

  test("a client script of the user's own is not run, and the types are written all the same", () => {
    const dir = app();
    writeFileSync(join(dir, "package.json"), read(dir, "package.json").replace('"client": "node scripts/api-client.mjs"', '"client": "vite"'));
    const r = run(dir, ["--apply"], registry(), npm(dir));
    expect(r.code).toBe(0);
    expect(r.ran).not.toContain("npm run client");
    expect(read(dir, API_TYPES)).toContain("fixture?: string;");
    expect(openapi(dir).paths[`${LIST}/fixture`]).toBeDefined();
  });

  test("types written by hand stay, and do not stop the upgrade", () => {
    const dir = app();
    writeFileSync(join(dir, API_TYPES), "export interface ApiRoutes {}\n");
    const r = run(dir, ["--apply"], registry(), npm(dir));
    expect(r.code).toBe(0);
    expect(read(dir, API_TYPES)).toBe("export interface ApiRoutes {}\n");
    expect(openapi(dir).paths[`${LIST}/fixture`]).toBeDefined();
  });

  test("types with uncommitted changes are not written over", () => {
    const dir = app();
    const before = snapshot(dir);
    const r = run(dir, ["--apply"], registry(), npm(dir, undefined, { repo: true, dirty: [API_TYPES] }));
    expect(r.code).toBe(1);
    expect(r.out).toContain(`commit or stash the changes to ${API_TYPES}`);
    expect(snapshot(dir)).toEqual(before);
  });

  test("an app without client/, or with an openapi.json that is not JSON, still gets the upgrade", () => {
    const dir = app();
    rmSync(join(dir, "client"), { recursive: true });
    const r = run(dir, ["--apply"], registry(), npm(dir));
    expect(r.code).toBe(0);
    expect(r.ran).not.toContain("node scripts/api-client.mjs");
    expect(openapi(dir).paths[`${LIST}/fixture`]).toBeDefined();

    const broken = app();
    writeFileSync(join(broken, "openapi.json"), "{ mine");
    const b = run(broken, ["--apply"], registry(), npm(broken));
    // The upgrade is written. The app's own check says what is wrong with the file, as it did before the upgrade.
    expect(b.out).toContain("openapi.json cannot be read");
    expect(read(broken, "package.json")).toContain(`"${BRICK}": "${routes.version}"`);
    expect(b.out).toMatch(/follow-up: the new releases change openapi\.json/);
    expect(read(broken, "openapi.json")).toBe("{ mine");
  });
});
