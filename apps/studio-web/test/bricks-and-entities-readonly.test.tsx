import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { DEFAULT_VIEW } from "../src/navigation.ts";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG, type BlueprintState } from "../src/types.ts";

const sampleBlueprint: BlueprintState = {
  schemaVersion: 2,
  project: "saas-crm",
  identity: "core-auth",
  bricks: [
    { id: "core-auth", config: { sessionDuration: 7200 } },
    { id: "multi-workspace", config: {} },
    { id: "dynamic-entities", config: {} },
    { id: "llm-gateway", config: {} },
    { id: "cron-alarms", config: {} },
  ],
  entities: [
    {
      name: "deals",
      workspaceScoped: true,
      fields: [
        { name: "title", type: "text", required: true, maxLength: 160 },
        { name: "value_cents", type: "number", required: true, min: 0, max: 100_000_000 },
        { name: "stage", type: "enum", required: true, values: ["lead", "qualified", "won", "lost"] },
        { name: "account_id", type: "text", required: false, unique: false, relation: "accounts.id" },
      ],
    },
    {
      name: "accounts",
      workspaceScoped: true,
      fields: [
        { name: "company_name", type: "text", required: true, unique: true, maxLength: 120 },
        { name: "is_enterprise", type: "boolean", required: false },
      ],
    },
  ],
  workflows: [
    {
      id: "wf-deal-won",
      name: "When Deal Won Notify Team",
      trigger: { kind: "event", event: "deals.updated" },
      nodes: [{ id: "n1", type: "trigger.manual", label: "Deal Event", data: { entity: "deals" } }],
      edges: [],
    },
  ],
  secretRefs: [],
};

describe("Story 2.4: Read-only Bricks and Entities views with maturity badges", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore();
  });

  afterEach(() => {
    cleanup();
  });

  it("1. brick cards show the version for a production brick and a Beta or Experimental tag otherwise, with their state words (AC 1, AC 3; story 10.1)", () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: sampleBlueprint,
      activeNav: "bricks",
    });

    render(<StudioApp />);

    // In your app: a production brick shows its version in mono, a beta one its tag (no glyphs).
    expect(screen.getByTestId("enabled-brick-maturity-dynamic-entities").textContent).toBe(`v${DEFAULT_CATALOG["dynamic-entities"]!.version}`);
    expect(screen.getByTestId("enabled-brick-maturity-core-auth").textContent).toBe(`v${DEFAULT_CATALOG["core-auth"]!.version}`);
    expect(screen.getByTestId("enabled-brick-maturity-llm-gateway").textContent).toBe("Beta");
    expect(screen.getByTestId("enabled-brick-card-dynamic-entities").getAttribute("data-state")).not.toBe("off");

    // Catalog, with Include experimental: an experimental brick shows its tag, and an Off brick says Off.
    act(() => useStudioStore.getState().setView({ bricksTab: "catalog" }));
    fireEvent.click(screen.getByTestId("bricks-experimental-toggle"));
    expect(screen.getByTestId("catalog-brick-maturity-scripting-sandbox").textContent).toBe("Experimental");
    expect(screen.getByTestId("catalog-brick-card-scripting-sandbox").getAttribute("data-state")).toBe("off");
    expect(screen.getByTestId("catalog-brick-card-scripting-sandbox").textContent).toContain("Off");
  });

  it("2. hides experimental bricks in the Catalog tab by default until toggled on, and filters by search and category chip (AC 1, AC 3; story 10.1)", () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: {
        ...sampleBlueprint,
        // Even if an experimental brick is enabled in the project, it remains visible in In your app
        bricks: [...sampleBlueprint.bricks, { id: "scripting-sandbox", config: {} }],
      },
      activeNav: "bricks",
    });

    render(<StudioApp />);

    // In your app always shows scripting-sandbox even when Include experimental is off
    expect(screen.getByTestId("enabled-brick-card-scripting-sandbox")).toBeDefined();

    // Catalog hides experimental bricks (workflow-dag) by default; one the project has stays listed with its state
    act(() => useStudioStore.getState().setView({ bricksTab: "catalog" }));
    expect(screen.getByTestId("catalog-brick-card-scripting-sandbox")).toBeDefined();
    expect(screen.queryByTestId("catalog-brick-card-workflow-dag")).toBeNull();

    // Toggle "Include experimental" on -> experimental bricks appear in catalog
    fireEvent.click(screen.getByTestId("bricks-experimental-toggle"));
    expect(screen.getByTestId("bricks-experimental-toggle").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("catalog-brick-card-workflow-dag")).toBeDefined();

    // Category chip: Money (billing)
    fireEvent.click(screen.getByTestId("bricks-category-billing"));
    expect(screen.getByTestId("bricks-category-billing").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("catalog-brick-card-credit-wallet")).toBeDefined();
    expect(screen.queryByTestId("catalog-brick-card-core-auth")).toBeNull();

    // Search filter: search for "subscription"
    fireEvent.change(screen.getByTestId("bricks-search-input"), {
      target: { value: "subscription" },
    });
    expect(screen.getByTestId("catalog-brick-card-subscription-plans")).toBeDefined();
    expect(screen.queryByTestId("catalog-brick-card-credit-wallet")).toBeNull();
    expect(useStudioStore.getState().view).toMatchObject({
      bricksTab: "catalog",
      bricksCategory: "billing",
      bricksQuery: "subscription",
      bricksExperimental: true,
    });
  });

  it("3. opens the Right Dock Inspector when a brick is clicked, displaying capabilities, routes, migrations, secrets, and read-only config settings (AC 1, AC 3)", async () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: sampleBlueprint,
      activeNav: "bricks",
    });

    render(<StudioApp />);

    // Click core-auth (which has configured sessionDuration = 7200 vs default 86400)
    fireEvent.click(screen.getByTestId("enabled-brick-card-core-auth"));

    // Story 10.4: the brick inspector's Settings: what it adds (its routes), the form with the current value and its
    // range, and what it needs (its secrets). What it provides and its migrations move to About (story 10.5).
    expect(screen.getByTestId("inspector-brick-detail")).toBeDefined();
    expect(screen.getByTestId("inspector-brick-adds").textContent).toContain("/api/auth");
    expect(screen.getByTestId("brick-needs").textContent).toContain("BETTER_AUTH_SECRET");

    // The current setting value (7200) in its field; a range this wide is a number field, and the bounds are checked.
    const duration = within(screen.getByTestId("inspector-setting-sessionDuration")).getByRole("textbox") as HTMLInputElement;
    expect(duration.value).toBe("7200");
    fireEvent.change(duration, { target: { value: "10" } });
    fireEvent.blur(duration);
    await waitFor(() => expect(screen.getByTestId("inspector-setting-sessionDuration").textContent).toContain("Enter a whole number from 300 to 2592000."));
  });

  it("4. renders declared entities, field table with constraints/relations, 'Used by' references, and workspace_id-scoped SQLite DDL + REST route preview in Data view (AC 2, AC 3)", () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: sampleBlueprint,
      activeNav: "data",
      // Story 10.7: the field table is the Data page's Fields tab.
      view: { ...DEFAULT_VIEW, dataTab: "fields" },
    });

    render(<StudioApp />);

    // Both entities ("deals" and "accounts") are listed
    expect(screen.getByTestId("entity-list-item-deals")).toBeDefined();
    expect(screen.getByTestId("entity-list-item-accounts")).toBeDefined();

    // First entity ("deals") is selected by default; verify its fields and constraints
    // Story 10.9: the Fields tab says each field's settings in words.
    const row = (field: string) => screen.getByTestId(`field-row-${field}`).closest("tr")?.textContent ?? "";
    expect(row("title")).toContain("Up to 160 characters");
    expect(row("value_cents")).toContain("From 0 to 100,000,000");
    expect(row("stage")).toContain("One of lead, qualified, won, lost");
    expect(row("account_id")).toContain("Links to accounts.id");

    // Story 10.12: the table's REST routes and its workspace_id-scoped SQL are on the Data page's API tab (the dock's
    // legacy entity inspector, which showed /api/entities/<name>, is gone). The routes are the ones the app serves.
    fireEvent.click(screen.getByRole("tab", { name: "API" }));
    expect(screen.getByTestId("api-route-list").textContent).toContain("GET /api/deals");
    expect(screen.getByTestId("api-route-create").textContent).toContain("POST /api/deals");
    expect(screen.getByTestId("api-route-update").textContent).toContain("PATCH /api/deals/{id}");
    expect(screen.getByTestId("api-routes").textContent).not.toContain("/api/entities/");

    fireEvent.click(screen.getByRole("button", { name: "Show SQL" }));
    const ddlText = screen.getByTestId("api-sql-code").textContent ?? "";
    expect(ddlText).toContain('CREATE TABLE IF NOT EXISTS "ent_deals"');
    expect(ddlText).toContain('"workspace_id" TEXT NOT NULL');
    expect(ddlText).toContain('CREATE INDEX IF NOT EXISTS "ent_deals_workspace_idx" ON "ent_deals"("workspace_id", "created_at")');

    // Switch to "accounts" entity and verify its unique constraint and DDL
    fireEvent.click(screen.getByTestId("entity-list-item-accounts"));
    fireEvent.click(screen.getByRole("tab", { name: /^Fields/ }));
    expect(screen.getByTestId("field-row-company_name").closest("tr")?.textContent).toContain("Unique");
    fireEvent.click(screen.getByRole("tab", { name: "API" }));
    fireEvent.click(screen.getByRole("button", { name: "Show SQL" }));
    expect(screen.getByTestId("api-sql-code").textContent).toContain('CREATE TABLE IF NOT EXISTS "ent_accounts"');

    // Story 10.10: "Used by" is on the API tab: the dynamic-entities brick and the wf-deal-won workflow (of deals)
    fireEvent.click(screen.getByTestId("entity-list-item-deals"));
    fireEvent.click(screen.getByRole("tab", { name: "API" }));
    expect(screen.getByTestId("api-used-by-brick-dynamic-entities")).toBeDefined();
    expect(screen.getByTestId("api-used-by-workflow-wf-deal-won")).toBeDefined();
  });
});
