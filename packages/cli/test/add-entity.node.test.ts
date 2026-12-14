// Story 4.18: `npm run add-entity <name> [field:type ...]` in an app ejected in registry mode (what every `npm create`
// template is). The command runs here on the real ejected files, with the config eject wrote into scripts/add-entity.mjs.
// It writes the table's declaration, its migration (next number, listed in MIGRATIONS with its sha256), its OpenAPI
// description (the same as the assembler writes for a declared table) and its privacy row; anything it refuses changes no
// file. The workerd test (packages/assembler/test/add-entity.attack.test.ts) runs the app it leaves; create:check runs
// the command in apps made by `npm create` from a local registry.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { assemble } from "@tangebricks/assembler";
import { ADD_ENTITY_SCRIPT, planEject } from "../src/index.ts";
import { ADD_ENTITY_LIBRARY } from "../src/ejected-files.ts";
import { main, parseFieldSpec } from "../src/add-entity.ts";
import type { AddEntityConfig } from "../src/add-entity.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", "b2b-workspace-app.blueprint.json"), "utf8")) as Record<string, unknown>;
const DATE = "2026-12-15";

const ejected = planEject({ blueprint, catalog, repoRoot, date: DATE, mode: "registry" });
if (!ejected.ok) throw new Error(ejected.errors.join("\n"));
const config = JSON.parse(/const config = (.*);\n/.exec(ejected.files[ADD_ENTITY_SCRIPT]!)![1]!) as AddEntityConfig;

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function app(): string {
  const dir = mkdtempSync(join(tmpdir(), "px-add-entity-"));
  made.push(dir);
  for (const [path, text] of Object.entries(ejected.ok ? ejected.files : {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** Every file of the folder with its bytes' sha256. */
function snapshot(dir: string, at = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, at), { withFileTypes: true })) {
    const rel = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, snapshot(dir, rel));
    else
      out[rel] = createHash("sha256")
        .update(readFileSync(join(dir, rel)))
        .digest("hex");
  }
  return out;
}

function run(dir: string, ...args: string[]): { code: number; out: string } {
  const lines: string[] = [];
  const code = main(args, config, dir, (l) => lines.push(l));
  return { code, out: lines.join("\n") };
}

const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

describe("npm run add-entity in an ejected app (story 4.18)", () => {
  test("eject writes the command in registry mode, with every brick's route names and the entity routes' place", () => {
    expect(JSON.parse(ejected.files["package.json"]!).scripts["add-entity"]).toBe(`node ${ADD_ENTITY_SCRIPT}`);
    expect(config.reserved).toEqual(expect.arrayContaining(["wallet", "readyz", "healthz", "workspaces", "api-keys"]));
    expect(config.api).toEqual({ mountAt: "/api", brick: "dynamic-entities", tag: "dynamic-entities", workspaceHeader: true });
    const library = ejected.files[ADD_ENTITY_LIBRARY]!;
    expect(library).toContain('from "@tangebricks/sdk"');
    expect(library).not.toMatch(/import type|: AddEntityConfig/);
    // A vendored app's SDK is TypeScript source node cannot import: no command there.
    const vendored = planEject({ blueprint, catalog, repoRoot, date: DATE, mode: "vendor" });
    if (!vendored.ok) throw new Error(vendored.errors.join("\n"));
    expect(vendored.files[ADD_ENTITY_SCRIPT]).toBeUndefined();
    expect(JSON.parse(vendored.files["package.json"]!).scripts["add-entity"]).toBeUndefined();
  });

  test("adds the table everywhere: declaration, next migration registered with its sha256, OpenAPI as assembled, privacy", () => {
    const dir = app();
    const before = readdirSync(join(dir, "migrations")).sort();
    const last = Number(before.at(-1)!.slice(0, 4));
    const result = run(dir, "notes", "title:text!", "done:boolean", "status:enum:open,closed", "due:date");
    expect(result.code, result.out).toBe(0);

    const file = `${String(last + 1).padStart(4, "0")}_entity__notes.sql`;
    expect(readdirSync(join(dir, "migrations")).sort()).toEqual([...before, file]);
    const ddl = read(dir, `migrations/${file}`);
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "ent_notes"');
    const list = JSON.parse(
      /const MIGRATIONS: ReadonlyArray<\{ name: string; sha256: string \}> = (\[[\s\S]*?\]);/.exec(read(dir, "src/index.ts"))![1]!,
    ) as Array<{
      name: string;
      sha256: string;
    }>;
    expect(list.at(-1)).toEqual({ name: file, sha256: sha256(ddl) });

    const entities = JSON.parse(read(dir, "src/entities.json")) as Array<{ name: string; fields: Array<{ name: string; required: boolean }> }>;
    expect(entities.map((e) => e.name)).toEqual(["projects", "notes"]);
    expect(entities[1]!.fields.find((f) => f.name === "title")!.required).toBe(true);

    // The same description, byte for byte, as assembling the app with the table declared in its blueprint.
    const declared = assemble(
      { ...blueprint, entities: [...(blueprint.entities as unknown[]), { name: "notes", fields: entities[1]!.fields }] } as never,
      catalog,
    );
    if (!declared.ok) throw new Error(declared.errors.join("\n"));
    const openapi = JSON.parse(read(dir, "openapi.json")) as Record<string, unknown>;
    const assembled = JSON.parse(declared.files["openapi.json"]!) as Record<string, unknown>;
    expect(openapi.paths).toEqual(assembled.paths);
    expect(openapi.components).toEqual(assembled.components);
    expect(Object.keys(openapi.paths as object)).toEqual(expect.arrayContaining(["/api/notes", "/api/notes/{id}"]));

    const privacy = read(dir, "src/privacy.generated.ts");
    expect(privacy).toContain('"table": "ent_notes"');
    expect(privacy.indexOf('"ent_notes"')).toBeLessThan(privacy.indexOf('"ent_projects"'));
  });

  test("a second run for the same name fails, says why, and changes no file", () => {
    const dir = app();
    expect(run(dir, "notes", "title:text").code).toBe(0);
    const after = snapshot(dir);
    const again = run(dir, "notes", "body:text");
    expect(again.code).toBe(1);
    expect(again.out).toContain('entity "notes" already exists');
    expect(snapshot(dir)).toEqual(after);
  });

  test.each([
    ["wallet", "a brick's routes"],
    ["readyz", "a brick's routes"],
    ["workspaces", "a brick's routes"],
    ["projects", "already exists"],
    ["Notes", "must match pattern"],
    ["1x", "must match pattern"],
    // `api-keys` is a brick's route; `api_keys` is not, but its list_api_keys would be that brick's operationId twice.
    ["api_keys", 'operationId "list_api_keys" is already used'],
    ["", "usage:"],
  ])("refuses the name %j and changes nothing", (name, why) => {
    const dir = app();
    const before = snapshot(dir);
    const result = run(dir, ...(name ? [name] : []));
    expect(result.code).toBe(1);
    expect(result.out).toContain(why);
    expect(snapshot(dir)).toEqual(before);
  });

  test.each([
    ["x:blob", "unknown type"],
    ["x", "<name>:<type>"],
    ["status:enum", "needs its values"],
    ["customer_id:relation:customers", 'relates to entity "customers"'],
    ["n:number:5", "takes no argument"],
    ["t:text:long", "whole number"],
    ["id:text", "used by the system"],
  ])("refuses the field %j and changes nothing", (spec, why) => {
    const dir = app();
    const before = snapshot(dir);
    const result = run(dir, "notes", spec);
    expect(result.code).toBe(1);
    expect(result.out).toContain(why);
    expect(snapshot(dir)).toEqual(before);
  });

  test("a problem with the table as a whole names the table, not an index in entities.json", () => {
    const dir = app();
    const result = run(dir, "notes", "a:text", "a:number");
    expect(result.code).toBe(1);
    expect(result.out).toContain('table notes: field "a" is declared twice');
  });

  test("with no field the table gets a required title; arguments and relations to existing tables work", () => {
    const dir = app();
    expect(run(dir, "notes").code).toBe(0);
    const notes = (JSON.parse(read(dir, "src/entities.json")) as Array<{ name: string; fields: unknown[] }>).find((e) => e.name === "notes")!;
    expect(notes.fields).toEqual([{ name: "title", type: "text", required: true, maxLength: 500 }]);
    expect(run(dir, "tasks", "project_id:relation:projects!", "price:money:INR,USD", "body:longtext:2000").code).toBe(0);
    expect(parseFieldSpec("body:longtext:2000")).toEqual({ field: { name: "body", type: "longtext", required: false, maxLength: 2000 } });
  });
});
