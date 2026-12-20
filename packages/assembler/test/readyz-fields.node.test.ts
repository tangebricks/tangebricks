// Story 4.27: a brick adds a field to the generated /readyz through its manifest (`worker.readyz: { field, export }`);
// the assembler imports the export and shows its answer, knowing nothing about what it reports.
import { describe, expect, test } from "vitest";
import { ManifestSchema, assemble } from "../src/index.ts";
import { catalog } from "../catalog.generated.ts";

const base = {
  manifestVersion: 2,
  kind: "brick",
  id: "readyz-brick",
  version: "1.0.0",
  trust: "first-party",
  provides: [],
  requires: [],
  worker: { package: "@x/readyz-brick", routes: [] },
};
const issues = (worker: Record<string, unknown>, patch: Record<string, unknown> = {}) => {
  const parsed = ManifestSchema.safeParse({ ...base, ...patch, worker: { ...base.worker, ...worker } });
  return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
};

describe("worker.readyz (story 4.27)", () => {
  test("a first-party, in-process brick may name one field and one export", () => {
    expect(issues({ readyz: { field: "email", export: "emailReadiness" } })).toEqual([]);
  });

  test("refuses a field /readyz already has, a bad field name, and an untrusted or isolated brick", () => {
    expect(issues({ readyz: { field: "ok", export: "f" } }).join("\n")).toMatch(/already has/);
    expect(issues({ readyz: { field: "checks", export: "f" } }).join("\n")).toMatch(/already has/);
    expect(issues({ readyz: { field: "Bad-Name", export: "f" } })).not.toEqual([]);
    expect(issues({ readyz: { field: "email", export: "f" } }, { trust: "untrusted", isolation: "dispatch" }).join("\n")).toMatch(/first-party, non-isolated/);
  });

  test("an app whose bricks declare a field imports the export and spreads its answer; ok and the status code stay as they were", () => {
    const declaring = Object.values(catalog.bricks).filter((b) => b.manifest.worker.readyz);
    expect(declaring.length).toBeGreaterThan(0);
    const result = assemble({ project: "readyz-app", bricks: ["core-auth", "multi-workspace", declaring[0]!.manifest.id] }, catalog);
    if (!result.ok) throw new Error(result.errors.join("; "));
    const entry = result.files["src/index.ts"]!;
    const hook = declaring[0]!.manifest.worker.readyz!;
    expect(entry).toMatch(new RegExp(`import \\{[^}]*\\b${hook.export}\\b[^}]*\\} from "${declaring[0]!.manifest.worker.package}"`));
    expect(entry).toContain(`const value: unknown = ${hook.export}(envObj);`);
    expect(entry).toContain('return c.json({ ok: isReady, checks, ...extra }, isReady ? 200 : 503, { "Cache-Control": "no-store" });');
  });
});
