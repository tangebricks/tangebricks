// Story 10.4: the brick inspector's Settings on the Bricks page (the src/ui Inspector beside the cards; RightDock no
// longer shows bricks). The blocking need comes first with a Fix that lands on the field; then what the brick adds, the
// form generated from the setting types with a secret field per secret, and what it needs. Edits are pending until Save
// sends one revision on the edits' base; a collision shows the conflict card; closing or switching bricks with edits
// asks "Discard changes?"; a viewer, a brick that is off and another change saving keep the form from saving.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import {
  SLIDER_MAX_RANGE,
  blockingNeed,
  boundBrickSecrets,
  brickConfig,
  brickConflictRows,
  brickNeeds,
  brickSaveOps,
  brickSecretFields,
  brickSecretHandle,
  brickSettingError,
  brickSettingFields,
  changedBrickKeys,
  emptyBrickDraft,
  isEmptyBrickDraft,
  needOtherBricks,
  withBrickSetting,
} from "../src/pages/bricks/brick-settings.ts";
import { useStudioStore, type StudioState } from "../src/store.ts";
import { DEFAULT_CATALOG, computeStudioReadiness, computeStudioValidationIssues } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";

const blueprint = (
  bricks: Array<{ id: string; config?: Record<string, string | number | boolean> }>,
  secretRefs: BlueprintState["secretRefs"] = [],
): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: bricks.map((b) => ({ id: b.id, config: b.config ?? {} })),
  entities: [],
  workflows: [],
  secretRefs,
});

const WALLET = [{ id: "multi-workspace" }, { id: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } }];

const saved = (ref: string) => ({
  id: `vault_${ref}`,
  ref,
  kind: "brick_secret" as const,
  label: ref,
  appOrBrick: "x",
  envScope: "all",
  keyHint: "1234",
  status: "valid" as const,
  usedBy: [],
  updatedAt: "2026-12-08T00:00:00Z",
});

function signIn(role: "owner" | "viewer", state: BlueprintState, brickId: string, extra: Record<string, unknown> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    projectState: state,
    readiness: computeStudioReadiness(state, DEFAULT_CATALOG),
    currentRevision: 7,
    activeNav: "bricks",
    selection: { kind: "brick", id: brickId },
    ...extra,
  });
}

/** A loadProjectSecrets that lists these saved secrets (into the store, as the real one does). */
const listed = (...refs: string[]) =>
  vi.fn<StudioState["loadProjectSecrets"]>(async () => {
    useStudioStore.setState({ secrets: refs.map(saved) });
    return useStudioStore.getState().secrets;
  });

/** An upsertSecret that stores the secret, as the server does. */
const storing = () =>
  vi.fn<StudioState["upsertSecret"]>(async (input) => {
    const secret = saved(input.ref);
    useStudioStore.setState((st) => ({ secrets: [...st.secrets, secret] }));
    return { ok: true as const, secret };
  });

const HANDLE = "sec_integration_connections_px_conn_key_key";

const panel = () => document.querySelector<HTMLElement>("[data-slot=inspector]")!;
/**
 * The footer while edits are pending: its unsaved count, Save or Discard. Story 10.5's footer otherwise holds only Turn
 * off, so null means none of the three is there.
 */
const footer = () => {
  const el = document.querySelector<HTMLElement>("[data-slot=inspector] footer");
  if (!el) return null;
  const pending =
    el.querySelector("[role=status]") || within(el).queryByRole("button", { name: "Save" }) || within(el).queryByRole("button", { name: "Discard" });
  return pending ? el : null;
};
const slider = (key: string) => within(screen.getByTestId(`inspector-setting-${key}`)).getByRole("slider");
const textbox = (key: string) => within(screen.getByTestId(`inspector-setting-${key}`)).getByRole("textbox") as HTMLInputElement;

describe("brick settings, worked out without React (story 10.4)", () => {
  const wallet = DEFAULT_CATALOG["credit-wallet"]!;

  it("generates the form from the setting types: a narrow whole number is a slider, a wide one a number field", () => {
    const fields = brickSettingFields(wallet);
    expect(fields.slice(0, 2).map((f) => [f.key, f.kind, f.label])).toEqual([
      ["creditsPerUnit", "slider", "Credits per unit"],
      ["minOrderAmount", "number", "Min order amount"],
    ]);
    expect(SLIDER_MAX_RANGE).toBe(1_000_000);
    expect(brickSettingFields(DEFAULT_CATALOG["omnichannel-outbound"]!)[0]).toMatchObject({
      kind: "choice",
      options: expect.arrayContaining([{ value: "slack", label: "slack" }]),
    });
    expect(brickSettingFields(DEFAULT_CATALOG["rbac-policy"]!).find((f) => f.key === "allowCustomRoles")?.kind).toBe("switch");
    expect(brickSecretFields(DEFAULT_CATALOG["core-auth"]!)[0]).toEqual({ name: "BETTER_AUTH_SECRET", optional: false, generated: true });
  });

  it("checks values in sentences, with an empty number its own error", () => {
    const [credits] = brickSettingFields(wallet);
    expect(brickSettingError(credits!.def, "")).toBe("Enter a value.");
    expect(brickSettingError(credits!.def, "0")).toBe("Enter a whole number from 1 to 1000000.");
    expect(brickSettingError(credits!.def, "1.5")).toBe("Enter a whole number from 1 to 1000000.");
    expect(brickSettingError(credits!.def, 25)).toBeUndefined();
  });

  it("counts only real changes, and Save is configure_brick with the full settings plus a bind per changed secret", () => {
    const fields = brickSettingFields(wallet);
    const config = { creditsPerUnit: 1, minOrderAmount: 1 };
    const draft = { ...emptyBrickDraft("credit-wallet", 7, config), config: { creditsPerUnit: 1, minOrderAmount: "100" } };
    expect(changedBrickKeys(draft, config, fields, {})).toEqual(["minOrderAmount"]);
    const withSecrets = {
      ...draft,
      secrets: {
        PX_PAYMENT_KEY_ID: { kind: "saved" as const, handle: "sec_pay" },
        PX_PAYMENT_SECRET_KEY: { kind: "saved" as const, handle: "sec_bound" },
        PX_WALLET_WEBHOOK_SECRET: { kind: "new" as const, value: "whsec_1" },
      },
    };
    const bound = { PX_PAYMENT_SECRET_KEY: "sec_bound" };
    expect(changedBrickKeys(withSecrets, config, fields, bound)).toEqual(["minOrderAmount", "secret:PX_PAYMENT_KEY_ID", "secret:PX_WALLET_WEBHOOK_SECRET"]);
    const ops = brickSaveOps(withSecrets, config, fields, bound, 1, { PX_WALLET_WEBHOOK_SECRET: "sec_credit_wallet_px_wallet_webhook_secret_key" });
    expect(ops).toEqual([
      { opId: "cfg-credit-wallet-1", type: "configure_brick", brickId: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 100 } },
      expect.objectContaining({ type: "bind_secret_ref", targetKind: "brick", targetId: "credit-wallet", secretName: "PX_PAYMENT_KEY_ID", ref: "sec_pay" }),
      expect.objectContaining({ secretName: "PX_WALLET_WEBHOOK_SECRET", ref: "sec_credit_wallet_px_wallet_webhook_secret_key" }),
    ]);
    // Only a secret changed: no configure_brick.
    expect(
      brickSaveOps(
        { ...emptyBrickDraft("credit-wallet", 7, config), secrets: { PX_PAYMENT_KEY_ID: { kind: "saved", handle: "sec_pay" } } },
        config,
        fields,
        {},
        1,
      ).map((o) => o.type),
    ).toEqual(["bind_secret_ref"]);
  });

  it("leaves an empty text with an empty default out of the settings, as MCP does", () => {
    const manifest = DEFAULT_CATALOG["omnichannel-outbound"]!;
    const fields = [
      ...brickSettingFields(manifest),
      { key: "replyTo", kind: "text" as const, label: "Reply to", def: { type: "string" as const, default: "" } },
    ];
    expect(brickConfig({ ...emptyBrickDraft("omnichannel-outbound", 1, {}), config: { replyTo: "" } }, {}, fields)).toEqual({ defaultChannel: "email" });
  });

  it("a field set back to its value is no edit, and the draft goes when nothing is left", () => {
    const [credits, minOrder] = brickSettingFields(wallet);
    const config = { creditsPerUnit: 1, minOrderAmount: 1 };
    let draft = withBrickSetting(emptyBrickDraft("credit-wallet", 7, config), minOrder!, "100", config);
    expect(draft.config).toEqual({ minOrderAmount: "100" });
    // Typing keeps what was typed ("1." on the way to "1.5"); the exact value drops the override.
    expect(withBrickSetting(draft, credits!, "1.", config).config).toMatchObject({ creditsPerUnit: "1." });
    draft = withBrickSetting(draft, minOrder!, "1", config);
    expect(draft.config).toEqual({});
    expect(isEmptyBrickDraft(draft)).toBe(true);
  });

  it("Keep mine puts only the draft's changed settings over the latest ones, and the card lists only those", () => {
    const fields = brickSettingFields(wallet);
    const base = { creditsPerUnit: 1, minOrderAmount: 1 };
    const latest = { creditsPerUnit: 40, minOrderAmount: 1 };
    // "01" is the base's 1 written another way: not a change, so their 40 stays.
    const draft = { ...emptyBrickDraft("credit-wallet", 7, base), config: { creditsPerUnit: "01", minOrderAmount: "100" } };
    expect(brickConfig(draft, latest, fields)).toEqual({ creditsPerUnit: 40, minOrderAmount: 100 });
    expect(brickConflictRows(fields, draft, latest)).toEqual([{ label: "Min order amount", mine: "100", latest: "1" }]);
  });

  it("names the bricks a conflict-type need is about", () => {
    const parsing = DEFAULT_CATALOG["document-parsing"]!;
    expect(needOtherBricks("BRICK_CONFLICT", parsing, new Set(["document-parsing", "document-pdf", "feature-flags"]), DEFAULT_CATALOG)).toEqual([
      "document-pdf",
    ]);
    expect(needOtherBricks("UNKNOWN_BRICK", parsing, new Set(["document-parsing", "document-pdf"]), DEFAULT_CATALOG)).toEqual([]);
  });

  it("seals a new value under a fresh handle of the brick, never one in use", () => {
    expect(brickSecretHandle("credit-wallet", "PX_PAYMENT_KEY_ID", [])).toBe("sec_credit_wallet_px_payment_key_id_key");
    expect(brickSecretHandle("credit-wallet", "PX_PAYMENT_KEY_ID", ["sec_credit_wallet_px_payment_key_id_key"])).toBe(
      "sec_credit_wallet_px_payment_key_id_key2",
    );
    expect(brickSecretHandle("a".repeat(80), "B", []).length).toBeLessThanOrEqual(64);
  });

  it("puts a missing secret before a missing brick, and names who provides what the brick needs", () => {
    const state = blueprint([{ id: "integration-connections" }]);
    const issues = computeStudioValidationIssues(state, DEFAULT_CATALOG, [], computeStudioReadiness(state, DEFAULT_CATALOG));
    expect(blockingNeed(issues, "integration-connections")).toMatchObject({ code: "UNBOUND_BRICK_SECRET", fieldKey: "PX_CONN_KEY" });
    expect(boundBrickSecrets(blueprint([], [{ targetKind: "brick", targetId: "x", secretName: "K", ref: "sec_k" }]), "x")).toEqual({ K: "sec_k" });

    const profile = DEFAULT_CATALOG["user-profile"]!;
    const needs = brickNeeds(profile, new Set(["user-profile"]), DEFAULT_CATALOG);
    expect(needs.length).toBeGreaterThan(0);
    expect(needs.every((n) => n.providers.length === 0 && n.suggested)).toBe(true);
    const on = brickNeeds(profile, new Set(["user-profile", ...needs.map((n) => n.suggested!)]), DEFAULT_CATALOG);
    expect(on.every((n) => n.providers.length > 0 && n.suggested === null)).toBe(true);
  });
});

describe("the brick inspector on the Bricks page (story 10.4)", () => {
  let commitOps: ReturnType<typeof vi.fn<StudioState["commitOps"]>>;
  let resolvePendingConflict: ReturnType<typeof vi.fn<StudioState["resolvePendingConflict"]>>;

  beforeEach(() => {
    commitOps = vi.fn<StudioState["commitOps"]>(async () => ({
      ok: true as const,
      state: useStudioStore.getState().projectState as BlueprintState,
      revision: 8,
    }));
    resolvePendingConflict = vi.fn<StudioState["resolvePendingConflict"]>(async () => ({ ok: true as const }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("replaces RightDock: the header names the brick and its state; Settings shows what it adds, the form and what it needs", () => {
    signIn("owner", blueprint(WALLET), "credit-wallet");
    render(<StudioApp />);
    expect(screen.queryByTestId("right-dock")).toBeNull();
    expect(screen.queryByTestId("right-dock-collapsed")).toBeNull();
    expect(within(panel()).getByText("Brick · Money")).toBeTruthy();
    expect(within(panel()).getByRole("heading", { name: "Ledger & Credit Wallet" })).toBeTruthy();
    expect(within(screen.getByTestId("inspector-brick-adds")).getByRole("list", { name: "Routes" }).textContent).toContain("/api/wallet");
    expect(within(screen.getByTestId("inspector-brick-adds")).getByRole("list", { name: "Workflow steps" }).textContent).toContain("Debit Credits");
    expect(slider("creditsPerUnit").getAttribute("aria-valuenow")).toBe("1");
    expect(textbox("minOrderAmount").value).toBe("1");
    expect(screen.getByTestId("brick-needs").textContent).toContain("Multi-Tenant Hierarchy (on)");
    expect(screen.queryByTestId("brick-blocking-need")).toBeNull();
    expect(footer()).toBeNull();
  });

  it("shows the blocking need first; Fix (and Fix again) focuses the secret's field and highlights it", async () => {
    signIn("owner", blueprint([{ id: "integration-connections" }]), "integration-connections");
    render(<StudioApp />);
    const need = screen.getByTestId("brick-blocking-need");
    const body = panel().querySelector("[data-slot=inspector-body]")!;
    // First in the body, before what it adds.
    expect(body.querySelector("section")).toBe(need);
    expect(need.textContent).toContain("needs the secret PX_CONN_KEY.");
    fireEvent.click(within(need).getByRole("button", { name: "Fix" }));
    await waitFor(() => expect(screen.getByTestId("inspector-highlighted-field").getAttribute("data-field-key")).toBe("PX_CONN_KEY"));
    const field = document.getElementById("brick-secret-PX_CONN_KEY")!;
    await waitFor(() => expect(field.hasAttribute("data-fix-highlight")).toBe(true));
    // No saved secret yet: focus lands on the value's input.
    await waitFor(() => expect(document.activeElement?.getAttribute("type")).toBe("password"));
    expect(field.contains(document.activeElement)).toBe(true);
    // Fix again, with the field still highlighted: focus lands on the value again.
    const fix = within(need).getByRole("button", { name: "Fix" });
    act(() => fix.focus());
    fireEvent.click(fix);
    await waitFor(() => expect(document.activeElement?.getAttribute("type")).toBe("password"));
  });

  it("a missing brick's Fix lands on What it needs, whose Turn on opens the turn-on sheet for the provider", async () => {
    signIn("owner", blueprint([{ id: "user-profile" }]), "user-profile");
    render(<StudioApp />);
    const need = screen.getByTestId("brick-blocking-need");
    expect(need.textContent).toContain("needs another brick");
    fireEvent.click(within(need).getByRole("button", { name: "Fix" }));
    await waitFor(() => expect(screen.getByTestId("inspector-highlighted-field").getAttribute("data-field-key")).toBe("requires"));
    const turnOn = document.querySelector<HTMLElement>("[data-testid^=brick-needs-turn-on-]")!;
    fireEvent.click(turnOn);
    expect(screen.getByTestId("brick-enable-sheet")).toBeTruthy();
  });

  it("a saved secret and a slider change are counted and saved as one commit on the edits' base revision", async () => {
    signIn("owner", blueprint(WALLET), "credit-wallet");
    useStudioStore.setState({ commitOps, secrets: [saved("sec_pay")] });
    render(<StudioApp />);
    fireEvent.keyDown(slider("creditsPerUnit"), { key: "ArrowRight" });
    await waitFor(() => expect(footer()?.textContent).toContain("1 unsaved field"));
    expect(useStudioStore.getState().dirtyTarget).toMatchObject({ kind: "brick", id: "credit-wallet", baseRevision: 7, draftData: { creditsPerUnit: 2 } });
    // A change seen since a pending edit keeps the edit's base.
    act(() => useStudioStore.setState({ currentRevision: 9 }));
    const box = screen.getByTestId("inspector-secret-PX_PAYMENT_KEY_ID");
    expect(within(box).getByRole("radio", { name: "Use a saved secret" }).getAttribute("aria-checked")).toBe("true");
    act(() => {
      within(box).getByRole("combobox").focus();
    });
    fireEvent.keyDown(within(box).getByRole("combobox"), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "sec_pay" }));
    await waitFor(() => expect(footer()?.textContent).toContain("2 unsaved fields"));
    fireEvent.click(within(footer()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    const [ops, summary, options] = commitOps.mock.calls[0]!;
    expect(ops.map((o) => o.type)).toEqual(["configure_brick", "bind_secret_ref"]);
    expect(ops[0]).toMatchObject({ config: { creditsPerUnit: 2, minOrderAmount: 1 } });
    expect(ops[1]).toMatchObject({ secretName: "PX_PAYMENT_KEY_ID", ref: "sec_pay" });
    expect(summary).toBe("Change Ledger & Credit Wallet settings");
    expect(options).toEqual({ baseRevision: 7 });
    await waitFor(() => expect(footer()).toBeNull());
  });

  it("a refused save shows one alert in the inspector, not also the page banner", async () => {
    signIn("owner", blueprint(WALLET), "credit-wallet");
    commitOps.mockImplementation(async () => {
      useStudioStore.setState({ mutationError: "422: config failed validation" });
      return { ok: false as const, error: "422: config failed validation" };
    });
    useStudioStore.setState({ commitOps });
    render(<StudioApp />);
    fireEvent.change(textbox("minOrderAmount"), { target: { value: "5" } });
    fireEvent.click(within(footer()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByTestId("brick-inspector-error").getAttribute("role")).toBe("alert"));
    expect(screen.getByTestId("brick-inspector-error").textContent).toContain("Those settings didn't save.");
    expect(screen.queryByTestId("mutation-error-alert")).toBeNull();
    expect(footer()?.textContent).toContain("1 unsaved field");
  });

  it("a secret that can't be stored stops the save: one alert, nothing committed, the edit kept", async () => {
    signIn("owner", blueprint([{ id: "integration-connections" }]), "integration-connections");
    const upsertSecret = vi.fn<StudioState["upsertSecret"]>(async () => ({ ok: false as const, error: "vault unavailable" }));
    useStudioStore.setState({ commitOps, upsertSecret, loadProjectSecrets: listed() });
    render(<StudioApp />);
    const box = screen.getByTestId("inspector-secret-PX_CONN_KEY");
    fireEvent.change(within(box).getByLabelText("Secret value"), { target: { value: "k_123" } });
    fireEvent.click(within(footer()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByTestId("brick-inspector-error").textContent).toContain("The secret couldn't be stored."));
    expect(upsertSecret).toHaveBeenCalledWith(
      expect.objectContaining({ ref: "sec_integration_connections_px_conn_key_key", appOrBrick: "integration-connections", createOnly: true }),
    );
    expect(commitOps).not.toHaveBeenCalled();
    expect(footer()?.textContent).toContain("1 unsaved field");
  });

  it("a conflict shows the card: Keep mine commits on their revision over their settings; Use latest drops the edits", async () => {
    signIn("owner", blueprint(WALLET), "credit-wallet");
    useStudioStore.setState({ commitOps, resolvePendingConflict });
    render(<StudioApp />);
    fireEvent.change(textbox("minOrderAmount"), { target: { value: "100" } });
    const theirs = blueprint([{ id: "multi-workspace" }, { id: "credit-wallet", config: { creditsPerUnit: 40, minOrderAmount: 1 } }]);
    const raise = () =>
      act(() =>
        useStudioStore.setState({
          pendingConflict: {
            targetKind: "brick",
            targetId: "credit-wallet",
            baseRevision: 7,
            conflictingRevision: 8,
            conflictingAuthor: { type: "human", id: "usr_2" },
            mineData: { creditsPerUnit: 1, minOrderAmount: 100 },
            aiData: { creditsPerUnit: 40, minOrderAmount: 1 },
            aiState: theirs,
          },
        }),
      );
    raise();
    const card = () => document.querySelector<HTMLElement>("[data-slot=conflict-card]")!;
    expect(card().textContent).toContain("Someone else changed this brick while you were editing it.");
    expect(within(footer()!).getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(within(card()).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    expect(commitOps.mock.calls[0]![2]).toEqual({ baseRevision: 8 });
    expect(commitOps.mock.calls[0]![0][0]).toMatchObject({ type: "configure_brick", config: { creditsPerUnit: 40, minOrderAmount: 100 } });
    await waitFor(() => expect(footer()).toBeNull());

    // Use latest: the store takes theirs; the edits and the card go.
    fireEvent.change(textbox("minOrderAmount"), { target: { value: "300" } });
    raise();
    fireEvent.click(within(card()).getByRole("button", { name: "Use latest" }));
    await waitFor(() => expect(resolvePendingConflict).toHaveBeenCalledWith("ai"));
    await waitFor(() => expect(footer()).toBeNull());
    expect(useStudioStore.getState().dirtyTarget).toBeNull();
  });

  it("a save before the saved secrets have loaded waits for them, and never seals over a handle in use", async () => {
    signIn("owner", blueprint([{ id: "integration-connections" }]), "integration-connections");
    let finish: () => void = () => {};
    const loadProjectSecrets = vi.fn<StudioState["loadProjectSecrets"]>(
      () =>
        new Promise((resolve) => {
          finish = () => {
            useStudioStore.setState({ secrets: [saved(HANDLE)] });
            resolve(useStudioStore.getState().secrets);
          };
        }),
    );
    const upsertSecret = storing();
    const removeSecret = vi.fn<StudioState["removeSecret"]>(async () => ({ ok: true as const }));
    useStudioStore.setState({ commitOps, upsertSecret, removeSecret, loadProjectSecrets });
    render(<StudioApp />);
    const box = screen.getByTestId("inspector-secret-PX_CONN_KEY");
    fireEvent.change(within(box).getByLabelText("Secret value"), { target: { value: "k_123" } });
    fireEvent.click(within(footer()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(loadProjectSecrets.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(upsertSecret).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    expect(upsertSecret).toHaveBeenCalledTimes(1);
    expect(upsertSecret.mock.calls[0]![0]).toMatchObject({ ref: `${HANDLE}2`, createOnly: true });
    expect(commitOps.mock.calls[0]![0]).toEqual([expect.objectContaining({ type: "bind_secret_ref", ref: `${HANDLE}2` })]);
    // Saved: the handle the commit bound stays.
    await waitFor(() => expect(footer()).toBeNull());
    expect(removeSecret).not.toHaveBeenCalled();
  });

  it("a failed load of the saved secrets stops the save with an error; nothing is sealed", async () => {
    signIn("owner", blueprint([{ id: "integration-connections" }]), "integration-connections");
    const upsertSecret = storing();
    const loadProjectSecrets = vi.fn<StudioState["loadProjectSecrets"]>(async () => {
      throw new Error("503");
    });
    useStudioStore.setState({ commitOps, upsertSecret, loadProjectSecrets });
    render(<StudioApp />);
    fireEvent.change(within(screen.getByTestId("inspector-secret-PX_CONN_KEY")).getByLabelText("Secret value"), { target: { value: "k_123" } });
    fireEvent.click(within(footer()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByTestId("brick-inspector-error").textContent).toContain("Studio couldn't load the saved secrets."));
    expect(upsertSecret).not.toHaveBeenCalled();
    expect(commitOps).not.toHaveBeenCalled();
  });

  it("a handle taken meanwhile (SECRET_HANDLE_IN_USE) is retried once under the next free one", async () => {
    signIn("owner", blueprint([{ id: "integration-connections" }]), "integration-connections");
    const stored = storing();
    const upsertSecret = vi.fn<StudioState["upsertSecret"]>(async (input) =>
      input.ref === HANDLE ? { ok: false as const, error: "in use", code: "SECRET_HANDLE_IN_USE" } : stored(input),
    );
    useStudioStore.setState({ commitOps, upsertSecret, loadProjectSecrets: listed() });
    render(<StudioApp />);
    fireEvent.change(within(screen.getByTestId("inspector-secret-PX_CONN_KEY")).getByLabelText("Secret value"), { target: { value: "k_123" } });
    fireEvent.click(within(footer()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    expect(upsertSecret.mock.calls.map(([i]) => i.ref)).toEqual([HANDLE, `${HANDLE}2`]);
    expect(commitOps.mock.calls[0]![0][0]).toMatchObject({ ref: `${HANDLE}2` });
  });

  it("a retry after a failed commit binds the handle already sealed; Discard removes it, as it was never bound", async () => {
    signIn("owner", blueprint([{ id: "integration-connections" }]), "integration-connections");
    const upsertSecret = storing();
    const removeSecret = vi.fn<StudioState["removeSecret"]>(async () => ({ ok: true as const }));
    commitOps.mockImplementation(async () => ({ ok: false as const, error: "500" }));
    useStudioStore.setState({ commitOps, upsertSecret, removeSecret, loadProjectSecrets: listed() });
    render(<StudioApp />);
    fireEvent.change(within(screen.getByTestId("inspector-secret-PX_CONN_KEY")).getByLabelText("Secret value"), { target: { value: "k_123" } });
    fireEvent.click(within(footer()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByTestId("brick-inspector-error")).toBeTruthy());
    fireEvent.click(within(footer()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(2));
    expect(upsertSecret).toHaveBeenCalledTimes(1);
    expect(commitOps.mock.calls[1]![0][0]).toMatchObject({ ref: HANDLE });
    expect(removeSecret).not.toHaveBeenCalled();
    fireEvent.click(within(footer()!).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(removeSecret).toHaveBeenCalledWith(HANDLE, false));
  });

  it("a field set back to its value leaves nothing pending: no footer, no dirty target", async () => {
    signIn("owner", blueprint(WALLET), "credit-wallet");
    render(<StudioApp />);
    fireEvent.change(textbox("minOrderAmount"), { target: { value: "100" } });
    await waitFor(() => expect(footer()?.textContent).toContain("1 unsaved field"));
    fireEvent.change(textbox("minOrderAmount"), { target: { value: "1" } });
    await waitFor(() => expect(footer()).toBeNull());
    expect(useStudioStore.getState().dirtyTarget).toBeNull();
  });

  it("a conflict-type need names the other brick with a link to it", async () => {
    // Both, with what they need on, so the conflict is the need that blocks first.
    const ids = new Set(["document-parsing", "document-pdf"]);
    for (let added = true; added;) {
      added = false;
      for (const id of Array.from(ids)) {
        for (const n of brickNeeds(DEFAULT_CATALOG[id]!, ids, DEFAULT_CATALOG)) {
          if (n.suggested && !ids.has(n.suggested)) {
            ids.add(n.suggested);
            added = true;
          }
        }
      }
    }
    const state = blueprint([...ids].map((id) => ({ id })));
    const readiness = computeStudioReadiness(state, DEFAULT_CATALOG);
    // The server's readiness carries the conflict (Studio's own computes no BRICK_CONFLICT).
    const conflictNeed = { code: "BRICK_CONFLICT", path: "bricks.document-parsing", message: "conflicts with document-pdf" };
    signIn("owner", state, "document-parsing", { readiness: { ...readiness, ready: false, needs: [...readiness.needs, conflictNeed] } });
    render(<StudioApp />);
    const need = screen.getByTestId("brick-blocking-need");
    expect(need.textContent).toContain("can't run beside another brick");
    const fix = within(need).getByRole("button", { name: "Fix" });
    fireEvent.click(fix);
    const target = document.getElementById("brick-field-requires")!;
    await waitFor(() => expect(target.contains(document.activeElement)).toBe(true));
    act(() => fix.focus());
    fireEvent.click(fix);
    await waitFor(() => expect(target.contains(document.activeElement)).toBe(true));
    fireEvent.click(within(need).getByTestId("brick-need-other-document-pdf"));
    await waitFor(() => expect(useStudioStore.getState().selection).toEqual({ kind: "brick", id: "document-pdf" }));
  });

  it("is read-only while a replay is open, and a decimal setting asks for a decimal keyboard; a beta brick says why", () => {
    const decimal = {
      ...DEFAULT_CATALOG["feature-flags"]!,
      id: "rate-brick",
      settings: { rate: { type: "number" as const, default: 0.5 } },
      secrets: [],
    };
    signIn("owner", blueprint([{ id: "rate-brick" }, ...WALLET]), "rate-brick", {
      catalog: { ...DEFAULT_CATALOG, "rate-brick": decimal },
      view: { ...useStudioStore.getState().view, replayRun: "run_1" },
    });
    const { unmount } = render(<StudioApp />);
    expect(textbox("rate").getAttribute("inputmode")).toBe("decimal");
    expect(screen.getByTestId("inspector-setting-rate").textContent).toContain("Exit the replay to change this brick.");
    unmount();
    // Story 10.5: the maturity and its reason are in About.
    signIn("owner", blueprint(WALLET), "credit-wallet");
    render(<StudioApp />);
    fireEvent.click(within(panel()).getByRole("tab", { name: "About" }));
    expect(within(screen.getByTestId("brick-about-maturity")).getByText("Beta")).toBeTruthy();
    expect(screen.getByTestId("inspector-brick-maturity-reason").textContent).not.toBe("");
  });

  it("closing or selecting another brick with an edit asks Discard changes? first; Keep editing keeps the edit", async () => {
    signIn("owner", blueprint([...WALLET, { id: "rbac-policy", config: { allowCustomRoles: true } }]), "credit-wallet");
    useStudioStore.setState({ commitOps });
    render(<StudioApp />);
    fireEvent.change(textbox("minOrderAmount"), { target: { value: "100" } });

    fireEvent.click(within(panel()).getByRole("button", { name: "Close the inspector" }));
    let dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(dialog.textContent).toContain("Discard changes?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull());
    expect(textbox("minOrderAmount").value).toBe("100");

    // Another card: the selection stays on the wallet until the edits are discarded.
    fireEvent.click(screen.getByTestId("enabled-brick-card-rbac-policy"));
    dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(useStudioStore.getState().selection).toEqual({ kind: "brick", id: "credit-wallet" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(useStudioStore.getState().selection).toEqual({ kind: "brick", id: "rbac-policy" }));
    expect(useStudioStore.getState().dirtyTarget).toBeNull();
    expect(commitOps).not.toHaveBeenCalled();
  });

  it("is read-only with the reason for a viewer and for a brick that is off; another change saving keeps Save off", async () => {
    signIn("viewer", blueprint(WALLET), "credit-wallet");
    const { unmount } = render(<StudioApp />);
    expect(screen.getByTestId("inspector-setting-minOrderAmount").textContent).toContain("change this project");
    expect(screen.queryByTestId(/^brick-needs-turn-on-/)).toBeNull();
    unmount();

    signIn("owner", blueprint([]), "credit-wallet");
    const second = render(<StudioApp />);
    expect(screen.getByTestId("inspector-setting-minOrderAmount").textContent).toContain("Turn on Ledger & Credit Wallet to change its settings.");
    expect(screen.queryByTestId("brick-blocking-need")).toBeNull();
    second.unmount();

    signIn("owner", blueprint(WALLET), "credit-wallet");
    render(<StudioApp />);
    fireEvent.change(textbox("minOrderAmount"), { target: { value: "100" } });
    act(() => useStudioStore.setState({ isMutating: true }));
    const save = within(footer()!).getByRole("button", { name: "Save" });
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(footer()!.textContent).toContain("Another change is still saving.");
    fireEvent.click(save);
    expect(commitOps).not.toHaveBeenCalled();
  });
});
