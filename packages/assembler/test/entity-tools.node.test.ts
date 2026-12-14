// Story 4.17: the entity tools an app derives from entities.json when it starts (sdk withEntityTools) are exactly the
// tools the assembler derived from the app's OpenAPI document before: same names, titles, descriptions, arguments and
// schemas, in the same order, for every preset and for an entity with every field type. mcp-tools.json lists the brick
// tools only, and a table added to entities.json after assembly is a tool too.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { withEntityTools } from "@tangebricks/sdk";
import type { AppMcpToolSet } from "@tangebricks/sdk";
import { assemble } from "../src/index.ts";
import type { OpenApiSpec } from "../src/openapi.ts";
import { deriveMcpTools } from "../src/mcp-tools.ts";
import { catalog } from "../catalog.generated.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const preset = (name: string) => JSON.parse(readFileSync(join(repoRoot, "presets", `${name}.blueprint.json`), "utf8")) as Record<string, unknown>;

const EVERY_FIELD = {
  name: "ledger_lines",
  fields: [
    { name: "title", type: "text", required: true, maxLength: 80 },
    { name: "qty", type: "number", min: 0, max: 99 },
    { name: "paid", type: "boolean" },
    { name: "state", type: "enum", values: ["open", "closed"], required: true },
    { name: "parent_id", type: "relation", relation: "ledger_lines" },
    { name: "due", type: "date" },
    { name: "price", type: "money", currencies: ["INR", "USD"] },
    { name: "notes", type: "longtext" },
  ],
};

const blueprints: Array<[string, Record<string, unknown>]> = [
  ...["reference-ai-saas", "b2b-workspace-app", "ai-credits-saas", "marketplace", "stripe-discord-ops"].map(
    (n) => [n, preset(n)] as [string, Record<string, unknown>],
  ),
  [
    "b2b-workspace-app with every field type",
    { ...preset("b2b-workspace-app"), entities: [EVERY_FIELD, { name: "notes", fields: [{ name: "body", type: "text" }] }] },
  ],
];

function assembled(blueprint: Record<string, unknown>) {
  const result = assemble(blueprint as never, catalog);
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.files;
}

describe("entity tools derived at start (story 4.17)", () => {
  for (const [name, blueprint] of blueprints) {
    test(`${name}: brick tools plus entities.json give the tools the OpenAPI document gives`, () => {
      const files = assembled(blueprint);
      if (!files["mcp-tools.json"]) return; // no /mcp in this app
      const file = JSON.parse(files["mcp-tools.json"]) as AppMcpToolSet;
      const entities = JSON.parse(files["src/entities.json"] ?? "[]") as Array<{ name: string }>;
      const served = withEntityTools(file, entities);
      // The tools the assembler derived from the document: the brick tools' routes and each entity's CRUD routes.
      const config = file.entityTools;
      const entityRoutes = config
        ? entities.flatMap((e) => [
            ...(config.collection ? ["GET", "POST"].map((method) => ({ method, path: `${config.mount}/${e.name}` })) : []),
            ...(config.item ? ["GET", "PATCH", "DELETE"].map((method) => ({ method, path: `${config.mount}/${e.name}/{id}` })) : []),
          ])
        : [];
      const routes = [...file.tools.map((t) => ({ method: t.method, path: t.path })), ...entityRoutes];
      const fromDocument = deriveMcpTools(JSON.parse(files["openapi.json"]!) as OpenApiSpec, { routes });
      expect(JSON.stringify(served)).toBe(JSON.stringify(fromDocument));
      if (entities.length > 0) expect(served.tools.length).toBeGreaterThan(file.tools.length);
      // mcp-tools.json holds no entity tool.
      for (const e of entities) expect(file.tools.some((t) => t.path.startsWith(`/api/${e.name}`))).toBe(false);
    });
  }

  test("a table added to entities.json after assembly is a tool, with the same rules", () => {
    const files = assembled(preset("b2b-workspace-app"));
    const file = JSON.parse(files["mcp-tools.json"]!) as AppMcpToolSet;
    const entities = [
      ...(JSON.parse(files["src/entities.json"]!) as unknown[]),
      { name: "added_notes", fields: [{ name: "body", type: "text", required: true }] },
    ];
    const names = withEntityTools(file, entities).tools.map((t) => t.name);
    for (const tool of ["list_added_notes", "create_added_notes", "get_added_notes", "update_added_notes", "delete_added_notes"]) expect(names).toContain(tool);
    // A declaration the entity routes would refuse stops the app from starting here too.
    expect(() => withEntityTools(file, [{ name: "Bad Name", fields: [] }])).toThrow(/invalid entity declaration/);
  });

  test("a clash with a brick tool's name gets a numeric suffix", () => {
    const set: AppMcpToolSet = {
      version: 1,
      tools: [
        {
          name: "list_x",
          title: "t",
          description: "d",
          method: "GET",
          path: "/api/b",
          pathParams: [],
          queryParams: [],
          body: "none",
          readOnly: true,
          inputSchema: {},
        },
      ],
      entityTools: { mount: "/api", collection: true, item: false },
    };
    const tools = withEntityTools(set, [{ name: "x", fields: [{ name: "a", type: "text" }] }]).tools;
    expect(tools.map((t) => `${t.name} ${t.method} ${t.path}`)).toEqual(["create_x POST /api/x", "list_x GET /api/b", "list_x_2 GET /api/x"]);
  });
});
