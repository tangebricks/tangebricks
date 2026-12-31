import { describe, expect, test } from "vitest";
import { assemble, ManifestSchema } from "../src/index.ts";
import type { Catalog } from "../src/index.ts";
import { catalog } from "../catalog.generated.ts";
import { columnsOf } from "../src/migration-columns.ts";

describe("Privacy & GDPR coverage enforcement in assembler (UC9.2)", () => {
  test("a catalog brick with a workspace_id table and no privacy entry fails assemble() with specific error", () => {
    // Clone catalog and remove privacy block from credit-wallet
    const testCatalog: Catalog = JSON.parse(JSON.stringify(catalog));
    delete (testCatalog.bricks["credit-wallet"]!.manifest as any).privacy;

    const blueprint = {
      project: "test-privacy-check",
      bricks: ["multi-workspace", "credit-wallet"],
    };

    const result = assemble(blueprint, testCatalog);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected assemble to fail");

    const found = result.errors.some((err) => err.includes('table "credit_wallets" (brick credit-wallet) has workspace_id but no privacy rule'));
    expect(found).toBe(true);
  });

  test("AC1: removing any one table from privacy.tables makes assemble() fail naming the table", () => {
    const testCatalog: Catalog = JSON.parse(JSON.stringify(catalog));
    const manifest = testCatalog.bricks["credit-wallet"]!.manifest as any;
    if (manifest.privacy?.tables) {
      delete manifest.privacy.tables["credit_wallets"];
    }

    const blueprint = {
      project: "test-privacy-omitted-table",
      bricks: ["multi-workspace", "credit-wallet"],
    };

    const result = assemble(blueprint, testCatalog);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected assemble to fail");

    expect(result.errors).toContain('table "credit_wallets" (brick credit-wallet) has workspace_id but no privacy rule');
  });

  test("assemble() emits src/privacy.generated.ts with exportTenant and eraseTenant", () => {
    const blueprint = {
      project: "test-privacy-emit",
      bricks: ["multi-workspace", "credit-wallet"],
    };

    const result = assemble(blueprint, catalog);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.errors.join("; "));

    expect(result.files["src/privacy.generated.ts"]).toBeDefined();
    const source = result.files["src/privacy.generated.ts"]!;
    expect(source).toContain("export async function exportTenant");
    expect(source).toContain("export async function eraseTenant");
  });

  test("the token of an invite is in no export, and the export says so (story 14.47)", () => {
    const result = assemble({ project: "test-invites", bricks: ["multi-workspace", "credit-wallet"] }, catalog);
    if (!result.ok) throw new Error(result.errors.join("; "));
    const source = result.files["src/privacy.generated.ts"]!;
    const list = /const PRIVACY_EXPORT_OMITTED: [^=]+= (\[[\s\S]*?\n\]);/.exec(source);
    expect(JSON.parse(list?.[1] ?? "[]")).toEqual([{ table: "mw_invites", column: "token", reason: "The invite itself, only for the person it was sent to" }]);
  });
});

describe("exportOmit: columns a privacy export leaves out (story 14.17)", () => {
  const REASON = "What the call cost the app's owner, not data about you";
  const rule = { subject: "user", userColumn: "user_id", erase: "delete", export: true };
  const emit = (exportOmit: unknown, omitToken = true) => {
    const copy = structuredClone(catalog) as Catalog;
    if (!omitToken) delete copy.bricks["multi-workspace"]!.manifest.privacy!.tables.mw_invites!.exportOmit;
    Object.assign(copy.bricks["llm-gateway"]!.manifest.privacy!.tables.ai_generation_logs!, { exportOmit });
    return assemble({ project: "omit", bricks: ["multi-workspace", "credit-wallet", "llm-gateway"] }, copy);
  };
  const parse = (table: Record<string, unknown>) =>
    ManifestSchema.safeParse({ ...catalog.bricks["llm-gateway"]!.manifest, privacy: { tables: { ai_generation_logs: { ...rule, ...table } } } });

  test("a column the brick's migrations do not create is refused, also in another case", () => {
    for (const column of ["cost_micros", "COST_MICRO"]) {
      const result = emit([{ column, reason: REASON }]);
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.errors).toEqual([
          `llm-gateway: privacy table "ai_generation_logs" leaves column "${column}" out of the export, but its migrations create no such column`,
        ]);
    }
  });

  test("the reason is required and has to say something", () => {
    expect(parse({ exportOmit: [{ column: "cost_micro", reason: REASON }] }).success).toBe(true);
    for (const entry of [{ column: "cost_micro" }, { column: "cost_micro", reason: "" }, { column: "cost_micro", reason: "internal" }])
      expect(parse({ exportOmit: [entry] }).success).toBe(false);
  });

  test("whose row it is, a column the erasure clears, a repeated column and an unexported table are refused", () => {
    const omit = (...columns: string[]) => ({ exportOmit: columns.map((column) => ({ column, reason: REASON })) });
    for (const column of ["workspace_id", "user_id", "USER_ID"]) expect(parse(omit(column)).success).toBe(false);
    expect(parse({ ...omit("model"), erase: "anonymize", anonymize: ["model"] }).success).toBe(false);
    expect(parse(omit("cost_micro", "cost_micro")).success).toBe(false);
    expect(parse({ ...omit("cost_micro"), export: false }).success).toBe(false);
    expect(parse(omit()).success).toBe(false);
  });

  test("no brick exports a secret, its encrypted value or its hash (story 14.15)", () => {
    const SECRET = /sealed|cipher|_hash$|^iv_|secret|password|recovery|credential|verifier|(access|refresh|id|scim)_?token|^(token|state|nonce|code)$/i;
    // Which kind of signature a webhook has. Its column is called "verifier".
    const NO_SECRET = new Set(["wh_subscriptions.verifier"]);
    const exported: string[] = [];
    const omitted: string[] = [];
    for (const [id, brick] of Object.entries(catalog.bricks)) {
      const tables = columnsOf(brick.manifest.migrations.map((path) => brick.files[path] ?? ""));
      for (const [table, rule] of Object.entries(brick.manifest.privacy?.tables ?? {})) {
        if (!rule.export) continue;
        const left = new Set(rule.exportOmit?.map(({ column }) => column));
        for (const column of tables.get(table) ?? [])
          if (SECRET.test(column) && !column.endsWith("_at") && !NO_SECRET.has(`${table}.${column}`))
            (left.has(column) ? omitted : exported).push(`${id}: ${table}.${column}`);
      }
    }
    expect(exported).toEqual([]);
    expect(omitted).toContain("integration-connections: int_connections.sealed_credentials");
  });

  test("an app without such a column gets the export it had", () => {
    // Story 14.47: multi-workspace's own rule for the invites' token is taken away here.
    const with_ = emit([{ column: "cost_micro", reason: REASON }], false);
    const without = emit(undefined, false);
    if (!with_.ok || !without.ok) throw new Error("expected both to assemble");
    expect(with_.files["src/privacy.generated.ts"]).toContain("$omitted_columns");
    expect(without.files["src/privacy.generated.ts"]).not.toMatch(/omitted/i);
  });

  test("columnsOf follows added, renamed and dropped columns and rebuilt tables", () => {
    const columns = columnsOf([
      "-- a comment; with a semicolon\nCREATE TABLE a (id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('x', 'y')), old TEXT, UNIQUE (id, kind));",
      "ALTER TABLE a ADD COLUMN cost INTEGER; ALTER TABLE a RENAME COLUMN old TO fresh; ALTER TABLE a DROP COLUMN kind;",
      'CREATE TABLE b_new ("id" TEXT, extra TEXT); DROP TABLE IF EXISTS b; ALTER TABLE b_new RENAME TO b;',
    ]);
    expect(Object.fromEntries([...columns].map(([table, set]) => [table, [...set]]))).toEqual({ a: ["id", "cost", "fresh"], b: ["id", "extra"] });
  });
});
