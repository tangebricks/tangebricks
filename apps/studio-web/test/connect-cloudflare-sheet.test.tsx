import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionsPage } from "../src/pages/connections/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { PRESET_BLUEPRINTS } from "../src/types.ts";

// Story 11.11: the Connect Cloudflare sheet on the Connections page (it replaced the legacy wizard modal and what was left
// of ConnectionsView). Every id and token here is fake.

const ACCOUNT_ID = "abcdef0123456789abcdef0123456789";
const MISSING_TOKEN = "cf_missing_workers_edit_token_1111";
const VALID_TOKEN = "cf_valid_least_priv_token_7788";
const PENDING_REF = "tok_pending_0001";
const SAVED_REF = "tok_saved_0002";
const TEMPLATE = "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=test&name=Tangebricks+Studio+Deploy";
const FIX_URL = "https://dash.cloudflare.com/profile/api-tokens";

type Perm = "account_settings_read" | "workers_scripts_edit" | "d1_edit" | "queues_edit";
const LABELS: Record<Perm, string> = {
  account_settings_read: "Account Settings: Read",
  workers_scripts_edit: "Workers Scripts: Edit",
  d1_edit: "D1: Edit",
  queues_edit: "Queues: Edit",
};
function verification(missing: Perm[], accounts = 1) {
  return {
    ok: missing.length === 0,
    status: "active",
    isGlobalApiKey: false,
    accountId: ACCOUNT_ID,
    accountName: "Acme Production",
    accounts: [{ id: ACCOUNT_ID, name: "Acme Production" }, ...(accounts > 1 ? [{ id: "fedcba9876543210fedcba9876543210", name: "Acme Staging" }] : [])],
    permissions: (Object.keys(LABELS) as Perm[]).map((id) => ({
      id,
      label: LABELS[id],
      required: true,
      granted: !missing.includes(id),
      remediationUrl: FIX_URL,
      ...(missing.includes(id) ? { plainError: `${LABELS[id]} is missing: required to deploy.` } : {}),
    })),
    missingPermissionIds: missing,
    missingPermissionLabels: missing.map((id) => LABELS[id]),
    remediationUrl: FIX_URL,
    summaryMessage: missing.length ? `Missing required permissions: ${missing.map((id) => LABELS[id]).join(", ")}` : "All 4 permissions verified.",
  };
}
const tokenMeta = (ref: string, over: Record<string, unknown> = {}) => ({
  tokenRef: ref,
  orgId: "org_acme",
  accountId: ACCOUNT_ID,
  accountName: "Acme Production",
  tokenLast4: "7788",
  scopes: Object.values(LABELS),
  status: "active",
  createdAt: "2026-12-10T00:00:00.000Z",
  lastVerifiedAt: new Date().toISOString(),
  lastCheck: { at: new Date().toISOString(), ok: true, status: "active", isGlobalApiKey: false, missingPermissions: [] },
  ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Server {
  activeToken: Record<string, unknown> | null;
  recheckPasses: boolean;
  /** When set, a Re-check answers only once it resolves. */
  recheckGate?: Promise<void>;
  sent: Array<{ url: string; method: string; body: Record<string, unknown> }>;
  funnel: string[];
  /** What the connect answers say could not be done. */
  leftovers?: Record<string, unknown>;
}

function serve(server: Server) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url.includes("/cloudflare-tokens")) server.sent.push({ url, method, body });
    if (url.includes("/secrets")) return json({ secrets: [] });
    if (url.includes("/environments")) return json({ project: "acme-billing", orgId: "org_acme", activeToken: server.activeToken, environments: [] });
    if (url.includes("/cloudflare-tokens/template-url")) {
      return json({
        orgId: "org_acme",
        templateUrl: TEMPLATE,
        dashboardUrl: FIX_URL,
        tokenName: "Tangebricks Studio Deploy",
        explanation: "",
        permissions: [],
      });
    }
    if (url.includes("/cloudflare-tokens/funnel-event")) {
      server.funnel.push(String(body.step));
      return json({ ok: true }, 201);
    }
    if (url.includes("/cloudflare-tokens/verify-and-save")) {
      const token = String(body.token ?? "");
      if (token.includes("missing_workers")) {
        const v = verification(["workers_scripts_edit"], 2);
        return json(
          {
            ok: false,
            verification: v,
            ...(body.keepPending ? { pendingTokenRef: PENDING_REF } : {}),
            error: { code: "MISSING_REQUIRED_PERMISSIONS", message: v.summaryMessage, permissions: v.permissions, remediationUrl: FIX_URL },
          },
          422,
        );
      }
      server.activeToken = tokenMeta(SAVED_REF);
      return json(
        {
          ok: true,
          token: server.activeToken,
          tokenRef: SAVED_REF,
          accountId: ACCOUNT_ID,
          accountName: "Acme Production",
          verification: verification([]),
          environments: [],
          ...server.leftovers,
        },
        201,
      );
    }
    if (url.includes(`/cloudflare-tokens/${PENDING_REF}/recheck`)) {
      if (server.recheckGate) await server.recheckGate;
      if (!server.recheckPasses) {
        return json({ ok: false, token: tokenMeta(PENDING_REF, { pending: true }), verification: verification(["workers_scripts_edit"]) });
      }
      server.activeToken = tokenMeta(PENDING_REF);
      return json({ ok: true, token: server.activeToken, verification: verification([]), environments: [], ...server.leftovers });
    }
    if (url.includes("/cloudflare-tokens/") && method === "DELETE") {
      if (server.activeToken && url.includes(String(server.activeToken.tokenRef))) server.activeToken = null;
      return json({ ok: true, tokenRef: "x", status: "revoked", revokedAt: "2026-12-10T00:01:00.000Z", cloudflareDashboardUrl: FIX_URL });
    }
    return json({});
  });
}

function signIn(role: "owner" | "viewer" = "owner") {
  useStudioStore.getState().resetStore({
    user: { id: "usr_owner", email: "owner@example.com", name: "Owner" },
    orgs: [{ id: "org_acme", slug: "acme", name: "Acme Labs", role }],
    activeOrgId: "org_acme",
    activeProjectId: "acme-billing",
    projectState: PRESET_BLUEPRINTS["b2b-workspace-app"]!,
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConnectionsPage />
    </QueryClientProvider>,
  );
  return client;
}

const newServer = (over: Partial<Server> = {}): Server => ({ activeToken: null, recheckPasses: true, sent: [], funnel: [], ...over });
const verifies = (server: Server) => server.sent.filter((s) => s.url.includes("verify-and-save"));

beforeEach(() => signIn());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("Connect Cloudflare sheet (story 11.11)", () => {
  it("walks the three steps: create the token, paste it, see the missing permission with its fix link, Re-check with the stored token, and the card shows the result", async () => {
    const server = newServer();
    serve(server);
    const client = renderPage();
    await waitFor(() => expect(screen.getByTestId("cloudflare-connection-status").textContent).toBe("Not connected"));

    fireEvent.click(screen.getByTestId("connect-cloudflare-button"));
    const sheet = await screen.findByRole("dialog", { name: "Connect Cloudflare" });
    expect(sheet.textContent).toContain("Your app runs in your own Cloudflare account. Studio never hosts it.");
    expect(within(sheet).getByText("1. Create a token")).toBeTruthy();
    expect(within(sheet).getByText("2. Paste it")).toBeTruthy();
    expect(within(sheet).getAllByText("3. Permissions").length).toBeGreaterThan(0);

    // 1. the template link: Cloudflare's token page with the permissions chosen, and no account id in it
    const create = within(sheet).getByTestId("cf-create-token-link");
    await waitFor(() => expect(create.getAttribute("href")).toBe(TEMPLATE));
    expect(create.getAttribute("href")).not.toContain(ACCOUNT_ID);
    expect(create.getAttribute("target")).toBe("_blank");
    fireEvent.click(create);
    // every permission waits for the check
    for (const id of Object.keys(LABELS)) expect(within(sheet).getByTestId(`cf-perm-row-${id}`).textContent).toContain("Not checked yet");

    // 2. paste it: a masked field, cleared as it is sent
    const input = within(sheet).getByTestId("cf-token-input") as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.change(input, { target: { value: MISSING_TOKEN } });
    fireEvent.click(within(sheet).getByTestId("cf-verify-submit-button"));
    await within(sheet).findByTestId("cf-verification-error");
    expect(input.value).toBe("");
    expect(verifies(server)).toHaveLength(1);
    expect(verifies(server)[0]!.body).toMatchObject({ token: MISSING_TOKEN, projectId: "acme-billing", keepPending: true });

    // 3. the checklist: the missing permission, its fix link; the error worded by the copy module
    expect(within(sheet).getByTestId("cf-verification-error").textContent).toContain("That Cloudflare token is missing permissions.");
    expect(within(sheet).getByTestId("cf-perm-row-account_settings_read").textContent).toContain("Granted");
    const missing = within(sheet).getByTestId("cf-perm-row-workers_scripts_edit");
    expect(missing.getAttribute("data-status")).toBe("danger");
    expect(missing.textContent).toContain("Missing");
    expect(missing.textContent).toContain("Workers Scripts: Edit is missing: required to deploy.");
    expect(within(sheet).getByTestId("cf-fix-link-workers_scripts_edit").getAttribute("href")).toBe(FIX_URL);
    expect(within(sheet).queryByTestId("cf-fix-link-d1_edit")).toBeNull();
    // the token reaches two accounts: the account is a choice now
    expect(within(sheet).queryByTestId("cf-account-id-input")).toBeNull();

    // Re-check: the stored token is checked again; nothing secret is sent
    fireEvent.click(within(sheet).getByTestId("cf-recheck-button"));
    await within(sheet).findByTestId("cf-connected");
    const recheck = server.sent.find((s) => s.url.includes("/recheck"))!;
    expect(recheck.url).toContain(`/cloudflare-tokens/${PENDING_REF}/recheck`);
    expect(recheck.body).toEqual({ projectId: "acme-billing" });
    expect(within(sheet).getByTestId("cf-connected").textContent).toContain("Connected Acme Production.");
    expect(within(sheet).getByTestId("cf-perm-row-workers_scripts_edit").textContent).toContain("Granted");

    // the account card behind it shows the account and the token's last check
    await waitFor(() => expect(screen.getByTestId("cloudflare-connected-account-name").textContent).toBe("Acme Production"));
    expect(screen.getByTestId("cloudflare-connection-status").textContent).toBe("Connected");
    expect(screen.getByTestId("cloudflare-connected-account-id").textContent).toBe(ACCOUNT_ID);
    expect(screen.getByTestId("cloudflare-connected-token-hint").textContent).toBe("••••7788");
    expect(screen.getByTestId("cloudflare-last-check").textContent).toContain("Every permission granted");

    fireEvent.click(within(sheet).getByTestId("cf-done-button"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Connect Cloudflare" })).toBeNull());
    // connected, so nothing pending was deleted
    expect(server.sent.filter((s) => s.method === "DELETE")).toEqual([]);
    expect(server.funnel).toEqual(expect.arrayContaining(["wizard_opened", "template_link_clicked"]));

    // the token went nowhere but its one request: no cache, no storage, no store
    const cached = JSON.stringify([
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ]);
    expect(cached).not.toContain(MISSING_TOKEN);
    expect(JSON.stringify({ ...localStorage })).not.toContain(MISSING_TOKEN);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(MISSING_TOKEN);
    expect(JSON.stringify(useStudioStore.getState())).not.toContain(MISSING_TOKEN);

    // Disconnect still asks first, with 11.10's honest consequence
    fireEvent.click(screen.getByTestId("cloudflare-disconnect-button"));
    const dialog = await screen.findByRole("dialog", { name: "Disconnect Acme Production?" });
    expect(dialog.textContent).toContain("What you deployed keeps running in your Cloudflare account");
    fireEvent.click(screen.getByTestId("cloudflare-confirm-disconnect-button"));
    await waitFor(() => expect(screen.getByTestId("cloudflare-connection-status").textContent).toBe("Not connected"));
  });

  it.each(["save", "recheck"])("after a %s it says which projects were not connected and that the replaced token still works", async (via) => {
    const leftovers = { notConnected: ["acme-old"], replacedTokenNotRevoked: { tokenRef: "tok_old", code: "REVOKE_FAILED" } };
    serve(newServer({ leftovers }));
    renderPage();
    fireEvent.click(await screen.findByTestId("connect-cloudflare-button"));
    const sheet = await screen.findByRole("dialog", { name: "Connect Cloudflare" });
    fireEvent.change(within(sheet).getByTestId("cf-token-input"), { target: { value: via === "save" ? "cf_scoped_ok_token_7788" : MISSING_TOKEN } });
    fireEvent.click(within(sheet).getByTestId("cf-verify-submit-button"));
    if (via === "recheck") fireEvent.click(await within(sheet).findByTestId("cf-recheck-button"));
    const connected = await within(sheet).findByTestId("cf-connected");
    expect(connected.textContent).toContain("still use their earlier deploy settings: acme-old");
    expect(connected.textContent).not.toContain("Preview and Production deploy with it now");
    expect(connected.textContent).toContain("couldn't remove the token this one replaces");
  });

  it("a Re-check that still finds the permission missing says so and keeps the token pending; closing the sheet deletes it", async () => {
    const server = newServer({ recheckPasses: false });
    serve(server);
    renderPage();
    fireEvent.click(await screen.findByTestId("connect-cloudflare-button"));
    const sheet = await screen.findByRole("dialog", { name: "Connect Cloudflare" });
    fireEvent.change(within(sheet).getByTestId("cf-token-input"), { target: { value: MISSING_TOKEN } });
    fireEvent.click(within(sheet).getByTestId("cf-verify-submit-button"));
    await within(sheet).findByTestId("cf-recheck-button");
    fireEvent.click(within(sheet).getByTestId("cf-recheck-button"));
    await waitFor(() => expect(within(sheet).getByTestId("cf-verification-error").textContent).toContain("Still missing a permission"));
    expect(within(sheet).getByTestId("connect-cloudflare-sheet").getAttribute("data-state")).toBe("needs-permissions");
    expect(within(sheet).getByTestId("cf-verification-error").textContent).not.toContain(MISSING_TOKEN);

    fireEvent.click(within(sheet).getByTestId("cf-cancel-button"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Connect Cloudflare" })).toBeNull());
    await waitFor(() =>
      expect(server.sent.filter((s) => s.method === "DELETE").map((s) => s.url)).toEqual([
        expect.stringContaining(`/cloudflare-tokens/${PENDING_REF}?pending=only`),
      ]),
    );
    expect(screen.getByTestId("cloudflare-connection-status").textContent).toBe("Not connected");
  });

  it("while a Re-check runs, Cancel and Esc wait for it: nothing is deleted under it", async () => {
    let release = () => {};
    const server = newServer({ recheckGate: new Promise<void>((r) => (release = r)) });
    serve(server);
    renderPage();
    fireEvent.click(await screen.findByTestId("connect-cloudflare-button"));
    const sheet = await screen.findByRole("dialog", { name: "Connect Cloudflare" });
    fireEvent.change(within(sheet).getByTestId("cf-token-input"), { target: { value: MISSING_TOKEN } });
    fireEvent.click(within(sheet).getByTestId("cf-verify-submit-button"));
    await within(sheet).findByTestId("cf-recheck-button");
    fireEvent.click(within(sheet).getByTestId("cf-recheck-button"));
    await waitFor(() => expect(within(sheet).getByTestId("cf-cancel-button").getAttribute("aria-disabled")).toBe("true"));
    fireEvent.click(within(sheet).getByTestId("cf-cancel-button"));
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Connect Cloudflare" })).toBeTruthy();
    expect(server.sent.filter((s) => s.method === "DELETE")).toEqual([]);

    release();
    await within(sheet).findByTestId("cf-done-button");
    expect(server.sent.filter((s) => s.method === "DELETE")).toEqual([]);
  });

  it("an empty token is refused in the field; a working token connects at once", async () => {
    const server = newServer();
    serve(server);
    renderPage();
    fireEvent.click(await screen.findByTestId("connect-cloudflare-button"));
    const sheet = await screen.findByRole("dialog", { name: "Connect Cloudflare" });
    fireEvent.click(within(sheet).getByTestId("cf-verify-submit-button"));
    await waitFor(() => expect(sheet.textContent).toContain("Paste the token first."));
    expect(verifies(server)).toHaveLength(0);

    fireEvent.change(within(sheet).getByTestId("cf-account-id-input"), { target: { value: ACCOUNT_ID } });
    fireEvent.change(within(sheet).getByTestId("cf-token-input"), { target: { value: VALID_TOKEN } });
    fireEvent.click(within(sheet).getByTestId("cf-verify-submit-button"));
    await within(sheet).findByTestId("cf-connected");
    expect(verifies(server)[0]!.body).toMatchObject({ token: VALID_TOKEN, accountId: ACCOUNT_ID, keepPending: true });
    for (const id of Object.keys(LABELS)) expect(within(sheet).getByTestId(`cf-perm-row-${id}`).getAttribute("data-status")).toBe("ok");
    await waitFor(() => expect(screen.getByTestId("cloudflare-connected-account-name").textContent).toBe("Acme Production"));
  });

  it("Replace token opens the sheet for that account and sends the token it replaces", async () => {
    const server = newServer({ activeToken: tokenMeta(SAVED_REF) });
    serve(server);
    renderPage();
    fireEvent.click(await screen.findByTestId("cloudflare-replace-token-button"));
    const sheet = await screen.findByRole("dialog", { name: "Replace the token for Acme Production" });
    fireEvent.change(within(sheet).getByTestId("cf-token-input"), { target: { value: VALID_TOKEN } });
    fireEvent.click(within(sheet).getByTestId("cf-verify-submit-button"));
    await within(sheet).findByTestId("cf-connected");
    expect(verifies(server)[0]!.body).toMatchObject({ replaceTokenRef: SAVED_REF });
  });

  it("a viewer has no way to open the sheet: no button, and the shell's open event opens nothing", async () => {
    signIn("viewer");
    serve(newServer());
    renderPage();
    await waitFor(() => expect(screen.getByTestId("cloudflare-connection-status").textContent).toBe("Not connected"));
    expect(screen.queryByTestId("connect-cloudflare-button")).toBeNull();
    window.dispatchEvent(new CustomEvent("studio:open-cf-wizard"));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("dialog", { name: "Connect Cloudflare" })).toBeNull();
    expect(screen.queryByTestId("connect-cloudflare-sheet")).toBeNull();
  });

  it("an owner's open event (the shell's Connect my Cloudflare account) opens the sheet", async () => {
    serve(newServer());
    renderPage();
    await waitFor(() => expect(screen.getByTestId("cloudflare-connection-status").textContent).toBe("Not connected"));
    window.dispatchEvent(new CustomEvent("studio:open-cf-wizard"));
    expect(await screen.findByRole("dialog", { name: "Connect Cloudflare" })).toBeTruthy();
  });
});
