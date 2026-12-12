import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState } from "../src/types.ts";

const baseBlueprint: BlueprintState = {
  schemaVersion: 2,
  project: "saas-crm",
  identity: "core-auth",
  bricks: [
    { id: "core-auth", config: { sessionDuration: 7200 } },
    { id: "subscription-plans", config: { defaultTier: "free" } },
    { id: "omnichannel-outbound", config: { defaultChannel: "email" } },
    { id: "rbac-policy", config: { allowCustomRoles: true } },
  ],
  entities: [],
  workflows: [
    {
      id: "wf-checkout",
      name: "Checkout Flow",
      trigger: { kind: "manual" },
      nodes: [
        { id: "n1", type: "trigger.manual", label: "Start", data: {} },
        {
          id: "n2",
          type: "credit-wallet.debit",
          label: "Debit Wallet",
          data: { userId: "usr_1", amount: 10 },
        },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    },
  ],
  secretRefs: [],
};

const openCatalog = () => fireEvent.click(screen.getByRole("tab", { name: /Catalog/ }));

describe("Brick catalog enable/disable & auto-generated JSON-Schema settings inspector", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    useStudioStore.getState().resetStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  it("1. opens Dependency & Impact Preview on Turn on, auto-includes transitive requires (multi-workspace for credit-wallet), and commits atomic enable_brick ops", async () => {
    const opsPayloads: Array<{ ops: Array<Record<string, unknown>>; summary?: string }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/ops")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        opsPayloads.push(body);
        return new Response(
          JSON.stringify({
            revision: 2,
            semanticHash: "hash-rev-2",
            state: {
              ...baseBlueprint,
              bricks: [
                ...baseBlueprint.bricks,
                { id: "multi-workspace", config: {} },
                { id: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } },
              ],
            },
            readiness: {
              state: "Ready",
              ready: true,
              bricksCount: 6,
              entitiesCount: 0,
              workflowsCount: 1,
              needs: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "saas-crm",
      projectState: baseBlueprint,
      activeNav: "bricks",
    });

    render(<StudioApp />);

    // Turn on lives on the Catalog tab's cards.
    openCatalog();
    // Click Turn on on credit-wallet (requires workspace-context provided by multi-workspace)
    fireEvent.click(screen.getByTestId("catalog-brick-enable-credit-wallet"));

    // Story 10.2: the turn-on sheet (it replaced the legacy modal) names what else turns on and what the brick adds.
    const sheet = screen.getByTestId("brick-enable-sheet");
    expect(sheet).toBeDefined();
    expect(screen.getByTestId("brick-enable-requires").textContent).toContain("This will also turn on: Multi-Tenant Hierarchy.");
    expect(screen.getByTestId("brick-enable-req-multi-workspace").textContent).toContain("Provides workspace-context");
    expect(screen.getByTestId("brick-enable-adds").textContent).toContain("credit_wallets");
    expect(screen.getByTestId("brick-enable-adds").textContent).toContain("/api/wallet");
    expect(screen.getByTestId("brick-enable-adds").textContent).toContain("Debit Credits");

    fireEvent.click(screen.getByTestId("brick-enable-confirm"));

    await waitFor(() => {
      expect(opsPayloads).toHaveLength(1);
    });

    expect(opsPayloads[0]?.ops).toHaveLength(2);
    expect(opsPayloads[0]?.ops[0]).toMatchObject({
      type: "enable_brick",
      brickId: "multi-workspace",
    });
    expect(opsPayloads[0]?.ops[1]).toMatchObject({
      type: "enable_brick",
      brickId: "credit-wallet",
    });

    // Turned-on bricks show on the In your app tab.
    await waitFor(() => expect(useStudioStore.getState().projectState?.bricks.some((b) => b.id === "credit-wallet")).toBe(true));
    fireEvent.click(screen.getByRole("tab", { name: /In your app/ }));
    await waitFor(() => {
      expect(screen.getByTestId("enabled-brick-card-credit-wallet")).toBeDefined();
      expect(screen.getByTestId("enabled-brick-card-multi-workspace")).toBeDefined();
    });
  });

  it("2. blocks turning on a conflicting brick (outbound-webhooks vs subscription-plans) and requires explicit checkbox for experimental bricks (scripting-sandbox)", () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "saas-crm",
      projectState: baseBlueprint,
      activeNav: "bricks",
    });

    render(<StudioApp />);

    // Turn on lives on the Catalog tab's cards.
    openCatalog();
    // Click Turn on on outbound-webhooks (conflicts with enabled subscription-plans)
    fireEvent.click(screen.getByTestId("catalog-brick-enable-outbound-webhooks"));
    expect(screen.getByTestId("brick-enable-conflicts").textContent).toContain("Subscription & Plan Entitlements");
    expect(screen.getByTestId("brick-enable-conflicts").textContent).toContain("Both mount routes under the /api/subscriptions prefix");
    // The ui Button marks a disabled button aria-disabled and says why beside it.
    expect(screen.getByTestId("brick-enable-confirm").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("brick-enable-sheet").ownerDocument.body.textContent).toContain("Turn off Subscription & Plan Entitlements first");

    fireEvent.click(screen.getByTestId("brick-enable-cancel"));

    // Toggle experimental on and click Turn on on scripting-sandbox
    fireEvent.click(screen.getByTestId("bricks-experimental-toggle"));
    fireEvent.click(screen.getByTestId("catalog-brick-enable-scripting-sandbox"));

    expect(screen.getByTestId("brick-enable-confirm").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("experimental-confirm-box").textContent).toContain("I understand this brick is experimental");
    expect(screen.getByTestId("experimental-confirm-box").textContent).toContain("Executes in isolated Worker");

    fireEvent.click(screen.getByRole("checkbox", { name: "I understand this brick is experimental" }));
    expect(screen.getByTestId("brick-enable-confirm").getAttribute("aria-disabled")).not.toBe("true");
  });

  it("3. displays dependent bricks and referencing workflows in Disable Brick Impact modal before dispatching remove_brick", () => {
    const withWallet: BlueprintState = {
      ...baseBlueprint,
      bricks: [...baseBlueprint.bricks, { id: "multi-workspace", config: {} }, { id: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } }],
    };

    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "saas-crm",
      projectState: withWallet,
      activeNav: "bricks",
    });

    render(<StudioApp />);

    // Clicking Turn off on multi-workspace opens the turn-off sheet (story 10.3): credit-wallet needs workspace-context
    fireEvent.click(screen.getByTestId("enabled-brick-disable-multi-workspace"));
    expect(screen.getByTestId("brick-disable-sheet")).toBeDefined();
    expect(screen.getByTestId("brick-disable-dep-credit-wallet").textContent).toContain("Needs workspace-context");
    fireEvent.click(screen.getByTestId("brick-disable-cancel"));

    // Clicking Turn off on credit-wallet says Checkout Flow uses its Debit Wallet step
    fireEvent.click(screen.getByTestId("enabled-brick-disable-credit-wallet"));
    expect(screen.getByTestId("brick-disable-wf-wf-checkout").textContent).toContain("Checkout Flow");
    expect(screen.getByTestId("brick-disable-wf-wf-checkout").textContent).toContain("Step: Debit Wallet");
  });

  it("4. renders auto-generated Inspector forms for 3 distinct brick settings shapes (integer + slider, enum select, boolean switch), validates live, and dispatches configure_brick + bind_secret_ref", async () => {
    // Story 10.4: the form is the src/ui Inspector's, generated from the setting types; Save is one revision per brick.
    const user = userEvent.setup();
    const sentPayloads: Array<{ ops: Array<Record<string, unknown>> }> = [];
    const sealed: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/secrets") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}"));
        sealed.push(body);
        return new Response(
          JSON.stringify({
            secret: {
              id: `vault_${body.ref}`,
              ref: body.ref,
              kind: body.kind,
              label: body.label,
              appOrBrick: body.appOrBrick,
              envScope: "all",
              keyHint: "••••1234",
              status: "valid",
              usedBy: [],
              updatedAt: "2026-12-08T00:00:00Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // The saved secrets are listed before a new one is sealed (story 10.4 review): none yet.
      if (String(url).endsWith("/secrets")) {
        return new Response(JSON.stringify({ secrets: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (!String(url).endsWith("/ops")) {
        return new Response(JSON.stringify({}), { status: 404 });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      sentPayloads.push(body);
      const currentState = useStudioStore.getState().projectState!;
      let nextBricks = currentState.bricks;
      let nextSecrets = currentState.secretRefs;
      for (const op of body.ops) {
        if (op.type === "configure_brick") {
          nextBricks = nextBricks.map((b) => (b.id === op.brickId ? { ...b, config: op.config } : b));
        } else if (op.type === "bind_secret_ref") {
          nextSecrets = [
            ...nextSecrets.filter((r) => !(r.targetId === op.targetId && r.secretName === op.secretName)),
            { targetKind: op.targetKind, targetId: op.targetId, secretName: op.secretName, ref: op.ref },
          ];
        }
      }
      return new Response(
        JSON.stringify({
          revision: sentPayloads.length + 1,
          semanticHash: `hash-${sentPayloads.length + 1}`,
          state: { ...currentState, bricks: nextBricks, secretRefs: nextSecrets },
          readiness: { state: "Ready", ready: true, bricksCount: nextBricks.length, entitiesCount: 0, workflowsCount: 1, needs: [] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const stateWith3Bricks: BlueprintState = {
      ...baseBlueprint,
      bricks: [...baseBlueprint.bricks, { id: "multi-workspace", config: {} }, { id: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } }],
    };

    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "saas-crm",
      projectState: stateWith3Bricks,
      activeNav: "bricks",
    });

    render(<StudioApp />);
    const inspector = () => document.querySelector<HTMLElement>("[data-slot=inspector]")!;
    const save = () => within(inspector()).getByRole("button", { name: "Save" });

    // Brick 1: credit-wallet. Credits per unit is a slider with its number input; Min order amount (a range of a
    // billion) a number field, validated with a sentence.
    fireEvent.click(screen.getByTestId("enabled-brick-card-credit-wallet"));
    const slider = within(screen.getByTestId("inspector-setting-creditsPerUnit")).getByRole("slider");
    expect(slider.getAttribute("aria-valuenow")).toBe("1");
    expect(screen.getByTestId("inspector-setting-creditsPerUnit").textContent).toContain("Max 1000000");
    const minOrder = within(screen.getByTestId("inspector-setting-minOrderAmount")).getByRole("textbox") as HTMLInputElement;
    expect(minOrder.value).toBe("1");

    // An empty or out-of-range value shows its error after blur, and Save says why it is off.
    fireEvent.change(minOrder, { target: { value: "" } });
    fireEvent.blur(minOrder);
    await waitFor(() => expect(screen.getByTestId("inspector-setting-minOrderAmount").textContent).toContain("Enter a value."));
    fireEvent.change(minOrder, { target: { value: "0" } });
    expect(screen.getByTestId("inspector-setting-minOrderAmount").textContent).toContain("Enter a whole number from 1 to 1000000000.");
    expect(save().getAttribute("aria-disabled")).toBe("true");
    expect(inspector().textContent).toContain("Fix the 1 error above to save");

    fireEvent.change(minOrder, { target: { value: "100" } });
    expect(screen.getByTestId("inspector-setting-minOrderAmount").textContent).not.toContain("Enter a whole number");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    await waitFor(() => expect(slider.getAttribute("aria-valuenow")).toBe("2"));
    expect(inspector().textContent).toContain("2 unsaved fields");
    fireEvent.click(save());

    await waitFor(() => expect(sentPayloads).toHaveLength(1));
    expect(sentPayloads[0]?.ops).toHaveLength(1);
    expect(sentPayloads[0]?.ops[0]).toMatchObject({
      type: "configure_brick",
      brickId: "credit-wallet",
      config: { creditsPerUnit: 2, minOrderAmount: 100 },
    });
    await waitFor(() => expect(within(inspector()).queryByRole("button", { name: "Save" })).toBeNull());

    // Brick 2: omnichannel-outbound (enum select)
    fireEvent.click(screen.getByTestId("enabled-brick-card-omnichannel-outbound"));
    const channel = within(screen.getByTestId("inspector-setting-defaultChannel")).getByRole("combobox");
    expect(channel.textContent).toContain("email");
    act(() => channel.focus());
    await user.keyboard("{ArrowDown}");
    const listbox = await screen.findByRole("listbox");
    await user.click(within(listbox).getByRole("option", { name: "slack" }));
    await waitFor(() => expect(channel.textContent).toContain("slack"));
    fireEvent.click(save());

    await waitFor(() => expect(sentPayloads).toHaveLength(2));
    expect(sentPayloads[1]?.ops[0]).toMatchObject({
      type: "configure_brick",
      brickId: "omnichannel-outbound",
      config: { defaultChannel: "slack" },
    });

    // Brick 3: rbac-policy (boolean switch)
    fireEvent.click(screen.getByTestId("enabled-brick-card-rbac-policy"));
    const roleToggle = within(screen.getByTestId("inspector-setting-allowCustomRoles")).getByRole("switch");
    expect(roleToggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(roleToggle);
    expect(roleToggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(save());

    await waitFor(() => expect(sentPayloads).toHaveLength(3));
    expect(sentPayloads[2]?.ops[0]).toMatchObject({
      type: "configure_brick",
      brickId: "rbac-policy",
      config: { allowCustomRoles: false },
    });

    // Secret on core-auth: a new value is sealed under a fresh handle of the brick and bound in the same commit; the
    // value never reaches the page.
    fireEvent.click(screen.getByTestId("enabled-brick-card-core-auth"));
    const box = screen.getByTestId("inspector-secret-BETTER_AUTH_SECRET");
    fireEvent.click(within(box).getByRole("radio", { name: "Add new" }));
    fireEvent.change(within(box).getByLabelText("Secret value"), { target: { value: "sk_" + "live_plaintext_secret" } });
    fireEvent.click(save());

    await waitFor(() => expect(sentPayloads).toHaveLength(4));
    expect(sealed).toHaveLength(1);
    expect(sealed[0]).toMatchObject({ ref: "sec_core_auth_better_auth_secret_key", kind: "brick_secret", appOrBrick: "core-auth", createOnly: true });
    expect(sentPayloads[3]?.ops).toEqual([
      expect.objectContaining({
        type: "bind_secret_ref",
        targetKind: "brick",
        targetId: "core-auth",
        secretName: "BETTER_AUTH_SECRET",
        ref: "sec_core_auth_better_auth_secret_key",
      }),
    ]);
    await waitFor(() =>
      expect(within(screen.getByTestId("inspector-secret-BETTER_AUTH_SECRET")).getAllByText("sec_core_auth_better_auth_secret_key").length).toBeGreaterThan(0),
    );
    expect(document.body.innerHTML).not.toContain("live_plaintext_secret");
  });

  it("5. surfaces server 403/422 errors in role='alert' banner with zero silent fake-state fallbacks (AD-S2)", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).endsWith("/ops")) {
        return new Response(
          JSON.stringify({
            error: "Unprocessable Entity: Brick config failed schema validation",
          }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "saas-crm",
      projectState: baseBlueprint,
      activeNav: "bricks",
    });

    render(<StudioApp />);

    // Turn on lives on the Catalog tab's cards.
    openCatalog();
    // Attempt to enable cron-alarms when server returns 422
    fireEvent.click(screen.getByTestId("catalog-brick-enable-cron-alarms"));
    fireEvent.click(screen.getByTestId("brick-enable-confirm"));

    // Story 10.2: the turn-on sheet shows the refusal itself, as an alert; the page's banner waits until it closes.
    await waitFor(() => {
      expect(screen.getByTestId("brick-enable-error").getAttribute("role")).toBe("alert");
    });
    expect(screen.getByTestId("brick-enable-error").textContent).toContain("422");
    expect(screen.queryByTestId("mutation-error-alert")).toBeNull();
    // Server state is preserved — cron-alarms was NOT fake-enabled locally
    expect(useStudioStore.getState().projectState?.bricks.some((b) => b.id === "cron-alarms")).toBe(false);
  });
});
