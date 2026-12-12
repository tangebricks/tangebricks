// Story 10.7: what the Data page lists, from the blueprint and the catalog alone, and its copy of the server's
// immutable ledger tables (the server stays the authority; the page only decides where a table is listed).
import { describe, expect, it } from "vitest";
import { IMMUTABLE_LEDGER_TABLES } from "../../../packages/deploy/src/worker/data-browser.ts";
import { WALLET_LEDGER_ID } from "../src/navigation.ts";
import { LEDGER_TABLES, dataTables, findTable } from "../src/pages/data/tables.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";

describe("the Data page's tables (story 10.7)", () => {
  it("lists the same ledger tables the data browser refuses to write", () => {
    expect([...LEDGER_TABLES].sort()).toEqual([...IMMUTABLE_LEDGER_TABLES].sort());
  });

  it("lists the blueprint's tables first, then the workspace tables of the bricks that are on, and the ledgers apart", () => {
    const list = dataTables([{ name: "invoices" }, { name: "credit_paid_marks" }], ["credit-wallet", "metered-usage", "dynamic-entities"], DEFAULT_CATALOG);
    expect(list.tables.map((t) => t.id)).toEqual(["invoices", "credit_paid_marks"]);
    // A name declared in the blueprint is listed once, as yours.
    expect(findTable(list, "credit_paid_marks").source.kind).toBe("blueprint");
    expect(list.ledgers.map((t) => t.id)).toEqual([
      WALLET_LEDGER_ID,
      "credit_wallets",
      "credit_ledger",
      "credit_orders",
      "credit_action_costs",
      "meter_events",
      "meter_aggregates",
    ]);
    expect(findTable(list, "credit_ledger").source).toMatchObject({ kind: "ledger", brickId: "credit-wallet" });
    expect(list.dataTablesBrickOn).toBe(true);
    expect(list.missingBricks).toEqual([]);
  });

  it("has no wallet ledger without a wallet or usage brick, names bricks missing from the catalog, and finds an unknown table", () => {
    const list = dataTables([], ["audit-trail", "not-in-catalog"], DEFAULT_CATALOG);
    expect(list.tables).toEqual([
      { id: "audit_events", source: { kind: "brick", brickId: "audit-trail", brickName: DEFAULT_CATALOG["audit-trail"]!.ui!.displayName } },
    ]);
    expect(list.ledgers).toEqual([]);
    expect(list.missingBricks).toEqual(["not-in-catalog"]);
    expect(list.dataTablesBrickOn).toBe(false);
    expect(findTable(list, "zzz").source.kind).toBe("unknown");
  });
});
