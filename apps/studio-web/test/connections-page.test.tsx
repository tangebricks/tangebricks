// Story 11.10: the Connections page on the new shell. Three sections, each from its own API: the Cloudflare account (the
// environments answer's active token), the secrets (add, rotate, test, delete, used-by chips) and the real app
// connections (OAuth connect that waits for the API to list the connection, test, re-authorize, delete, an agent's
// request). The viewer's lock, the loading and partial states, and no Case B, environment cards or deploy history.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createEmptyBlueprint } from "@tangebricks/blueprint";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STATUS_WORDS } from "../src/copy/connections.ts";
import { bindOptions, oauthApps } from "../src/pages/connections/bind-options.ts";
import { ConnectionsPage } from "../src/pages/connections/index.tsx";
import { isValidHandle, secretFace, suggestedHandle, typedSecretFace } from "../src/pages/connections/secret-face.ts";
import { useStudioStore } from "../src/store.ts";
import type { StudioSecretMetadata } from "../src/types.ts";
import { DEFAULT_CATALOG, DEFAULT_INTEGRATIONS, applyStudioOps } from "../src/types.ts";

const PROJECT = "vault-ui-proj";
const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

const blueprint = () =>
  applyStudioOps(
    createEmptyBlueprint(PROJECT),
    [
      { opId: "op-wh", type: "enable_brick", brickId: "webhook-gateway", config: {} },
      {
        opId: "op-wf",
        type: "add_workflow",
        workflow: {
          id: "wf-billing",
          name: "Billing Flow",
          trigger: { kind: "webhook", path: "/webhooks/stripe" },
          nodes: [
            { id: "node_trig_1", type: "core.webhook", label: "Webhook Trigger", data: { method: "post" } },
            { id: "node_http_1", type: "core.http_request", label: "Charge Customer API", data: { method: "post", timeoutMs: 5000 } },
          ],
          edges: [{ id: "e-1", source: "node_trig_1", sourceHandle: "out", target: "node_http_1", targetHandle: "in" }],
        },
      },
      { opId: "b1", type: "bind_secret_ref", targetKind: "brick", targetId: "webhook-gateway", secretName: "WEBHOOK_SIGNING_SECRET", ref: "sec_stripe_wh" },
      { opId: "b2", type: "bind_secret_ref", targetKind: "connection", targetId: "node_http_1", secretName: "AUTHORIZATION_BEARER", ref: "sec_billing_api" },
    ],
    DEFAULT_CATALOG,
  );

const secret = (ref: string, over: Partial<StudioSecretMetadata> = {}): StudioSecretMetadata => ({
  id: `vault_${ref}`,
  ref,
  kind: "api_key",
  authType: "api-key",
  label: ref,
  appOrBrick: "custom",
  envScope: "all",
  keyHint: "••••0000",
  status: "valid",
  usedBy: [],
  updatedAt: iso(60),
  ...over,
});

const slackConnection = (over: Partial<StudioSecretMetadata> = {}): StudioSecretMetadata => ({
  id: "conn_slack",
  ref: "sec_slack_oauth",
  kind: "api_key",
  authType: "oauth2",
  app: "slack",
  label: "slack OAuth2 Connection",
  appOrBrick: "slack",
  envScope: "preview",
  keyHint: "••••5511",
  status: "connected",
  scopes: ["chat:write"],
  lastCheckedAt: iso(30),
  usedBy: [],
  updatedAt: iso(30),
  ...over,
});

/** The server's time when a sign-in starts (start and reauthorize answer it), and a sign-in the callback recorded after. */
const SIGN_IN_STARTED = "2026-12-10T08:00:00.000Z";
const SIGNED_IN_AFTER = "2026-12-10T08:00:05.000Z";

const CF_TOKEN = {
  tokenRef: "tok_1",
  orgId: "org_1",
  accountId: "acct_0123456789",
  accountName: "Acme Cloudflare",
  tokenLast4: "9a8b",
  scopes: [],
  status: "active",
  createdAt: iso(600),
  lastVerifiedAt: iso(120),
};

/** A small stateful server: what it lists is what the page may show. */
interface Server {
  secrets: StudioSecretMetadata[];
  connections: StudioSecretMetadata[];
  requests: unknown[];
  activeToken: typeof CF_TOKEN | null;
  refuse: Partial<Record<"secrets" | "connections" | "environments" | "save" | "deleteSecret" | "test" | "start" | "reauthorize" | "recheck", number>>;
  /** What reauthorize answers as the sign-in address (null: none). */
  reauthorizeUrl?: string | null;
  sent: Array<{ method: string; path: string; body: unknown }>;
  /** The apps the organization has an OAuth client for (story 14.41), and whether this person may change them. */
  clients: Set<string>;
  managesClients: boolean;
}
let server: Server;
const fetchBefore = globalThis.fetch;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const refusal = (status: number, code: string) => json({ error: { code, message: `refused ${code}` } }, status);

function installServer() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    server.sent.push({ method, path, body });
    const base = `/api/projects/${PROJECT}`;
    const callback = (app: string) => `https://studio.test/api/connections/oauth/${app}/callback`;
    if (path === "/api/orgs/org_1/oauth-clients") {
      return json({
        orgId: "org_1",
        canManage: server.managesClients,
        apps: ["discord", "github", "google", "slack", "stripe"].map((app) => ({
          app,
          configured: server.clients.has(app),
          callbackUrl: callback(app),
          ...(server.clients.has(app) && server.managesClients ? { clientId: `id-of-${app}` } : {}),
        })),
      });
    }
    const oauthClient = path.match(/^\/api\/orgs\/org_1\/oauth-clients\/([^/]+)$/);
    if (oauthClient) {
      if (method === "DELETE") server.clients.delete(oauthClient[1]!);
      else server.clients.add(oauthClient[1]!);
      return json({ app: oauthClient[1] });
    }
    if (path === `${base}/environments`) {
      if (server.refuse.environments) return refusal(server.refuse.environments, "REQUEST_FAILED");
      return json({ project: PROJECT, orgId: "org_1", activeToken: server.activeToken, environments: [], sandbox: null });
    }
    if (path === `${base}/secrets` && method === "GET") {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (server.refuse.secrets) return refusal(server.refuse.secrets, "SECRETS_LIST_FAILED");
      return json({ secrets: [...server.secrets, ...server.connections] });
    }
    if (path === `${base}/secrets` && method === "POST") {
      if (server.refuse.save) return refusal(server.refuse.save, "SECRET_HANDLE_IN_USE");
      const saved = secret(body.ref, {
        kind: body.kind,
        label: body.label,
        appOrBrick: body.appOrBrick,
        keyHint: `••••${String(body.value).slice(-4)}`,
        usedBy: body.bindTarget ? [{ targetKind: body.bindTarget.targetKind, targetId: body.bindTarget.targetId, secretName: body.bindTarget.secretName }] : [],
      });
      server.secrets = [...server.secrets.filter((s) => s.ref !== body.ref), saved];
      return json({ secret: saved });
    }
    if (path.startsWith(`${base}/secrets/`) && method === "DELETE") {
      if (server.refuse.deleteSecret) return refusal(server.refuse.deleteSecret, "SECRET_NOT_FOUND");
      const ref = decodeURIComponent(path.split("/").pop()!.split("?")[0]!);
      server.secrets = server.secrets.filter((s) => s.ref !== ref);
      return json({ deleted: true, ref });
    }
    if (path === `${base}/connections` && method === "GET") {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (server.refuse.connections) return refusal(server.refuse.connections, "REQUEST_FAILED");
      return json({ project: PROJECT, connections: [...server.secrets, ...server.connections], connectionRequests: server.requests });
    }
    const oauthStart = path.match(new RegExp(`^${base}/connections/oauth/([^/]+)/start$`));
    if (oauthStart && method === "POST") {
      if (server.refuse.start) return refusal(server.refuse.start, "REQUEST_FAILED");
      const app = oauthStart[1]!;
      if (!server.clients.has(app)) return refusal(409, "OAUTH_CLIENT_MISSING");
      const ref = body?.ref ?? `sec_${app}_oauth`;
      return json({
        ok: true,
        app,
        ref,
        connectionRef: ref,
        state: "st_1",
        authorizationUrl: `https://${app}.example/authorize?state=st_1`,
        authorizeUrl: `https://${app}.example/authorize?state=st_1`,
        serverTime: SIGN_IN_STARTED,
      });
    }
    const test = path.match(new RegExp(`^${base}/connections/([^/]+)/test$`));
    if (test && method === "POST") {
      if (server.refuse.test) return refusal(server.refuse.test, "CONNECTION_NOT_FOUND");
      // The server keeps what the test found, as the real one does.
      const ref = decodeURIComponent(test[1]!);
      const checkedAt = new Date().toISOString();
      const mark = (s: StudioSecretMetadata) => (s.ref === ref ? { ...s, status: "expired" as const, lastCheckedAt: checkedAt } : s);
      server.secrets = server.secrets.map(mark);
      server.connections = server.connections.map(mark);
      return json({ ok: false, ref, status: "expired", lastCheckedAt: checkedAt });
    }
    const reauth = path.match(new RegExp(`^${base}/connections/([^/]+)/reauthorize$`));
    if (reauth && method === "POST") {
      if (server.refuse.reauthorize) return refusal(server.refuse.reauthorize, "CONNECTION_NOT_FOUND");
      return json({
        ok: true,
        ref: decodeURIComponent(reauth[1]!),
        app: "slack",
        state: "st_2",
        authorizationUrl: server.reauthorizeUrl === undefined ? "https://slack.example/authorize?state=st_2" : server.reauthorizeUrl,
        status: "connected",
        serverTime: SIGN_IN_STARTED,
      });
    }
    const delConn = path.match(new RegExp(`^${base}/connections/([^/]+)$`));
    if (delConn && method === "DELETE") {
      const ref = decodeURIComponent(delConn[1]!);
      server.connections = server.connections.filter((c) => c.ref !== ref);
      return json({ deleted: true, ref });
    }
    if (path.startsWith("/api/orgs/org_1/cloudflare-tokens/tok_1/recheck")) {
      if (server.refuse.recheck) return refusal(server.refuse.recheck, "REQUEST_FAILED");
      return json({ ok: true, token: CF_TOKEN, verification: { ok: true, permissions: [], summaryMessage: "ok" } });
    }
    return new Promise<Response>(() => {});
  }) as typeof fetch;
}

function signIn(role: "owner" | "viewer") {
  useStudioStore.getState().resetStore({
    user: { id: "u_1", email: "owner@studio.dev", name: "Owner" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [{ project: PROJECT, orgId: "org_1", revision: 1, semanticHash: "h1", updatedAt: iso(0) }],
    activeProjectId: PROJECT,
    currentRevision: 1,
    projectState: blueprint(),
    activeNav: "connections",
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConnectionsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  server = {
    secrets: [
      secret("sec_stripe_wh", {
        kind: "webhook_secret",
        label: "Stripe webhook secret",
        appOrBrick: "webhook-gateway",
        keyHint: "••••9182",
        lastCheckedAt: iso(5),
        usedBy: [{ targetKind: "brick", targetId: "webhook-gateway", secretName: "WEBHOOK_SIGNING_SECRET" }],
      }),
      secret("sec_billing_api", {
        label: "Billing key",
        keyHint: "••••7341",
        usedBy: [{ targetKind: "node", targetId: "node_http_1", secretName: "AUTHORIZATION_BEARER" }],
      }),
    ],
    connections: [],
    requests: [],
    activeToken: null,
    refuse: {},
    clients: new Set(["discord", "github", "google", "slack", "stripe"]),
    managesClients: true,
    sent: [],
  };
  installServer();
  signIn("owner");
});

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

describe("the Connections page", () => {
  it("a key saved for another address says so, with Studio's reason (story 14.48)", async () => {
    server.secrets = server.secrets.map((secret) => ({ ...secret, saveAgain: 'the key "sec_stripe_wh" was saved for https://a.example. Save it again.' }));
    renderPage();
    await screen.findByTestId("secret-row-sec_stripe_wh");
    expect(screen.getByTestId("secret-status-sec_stripe_wh").textContent).toBe("Save again");
    expect(screen.getByTestId("secret-save-again-sec_stripe_wh").textContent).toMatch(/^The key "sec_stripe_wh" was saved for https:\/\/a\.example/);
  });

  it("shows the Cloudflare account, the secrets and the app connections, and no Case B, environment cards or deploy history", async () => {
    server.activeToken = CF_TOKEN;
    server.connections = [slackConnection()];
    renderPage();

    await screen.findByTestId("secret-row-sec_stripe_wh");
    expect(screen.getByTestId("view-connections")).toBeTruthy();
    // A typed secret is "Saved" (Studio holds it; nothing signed in with it), and its check reads the saved value back.
    expect(screen.getByTestId("secret-status-sec_stripe_wh").textContent).toBe("Saved");
    expect(screen.getByTestId("secret-key-hint-sec_stripe_wh").textContent).toBe("••••9182");
    expect(screen.getByTestId("secret-row-sec_stripe_wh").textContent).toContain("Saved value read 5 min ago");
    expect(screen.getByTestId("secret-row-sec_stripe_wh").textContent).not.toMatch(/Connected|Checked/);
    expect(screen.getByTestId("secret-test-sec_stripe_wh").textContent).toBe("Check the saved value");
    // The OAuth connection is an app connection, not a secret.
    expect(screen.queryByTestId("secret-row-sec_slack_oauth")).toBeNull();
    await screen.findByTestId("app-connection-row-sec_slack_oauth");
    expect(screen.getByTestId("app-connection-status-sec_slack_oauth").textContent).toBe("Connected");
    expect(screen.getByTestId("app-connection-row-sec_slack_oauth").textContent).toContain("Slack");

    await waitFor(() => expect(screen.getByTestId("cloudflare-connection-status").textContent).toBe("Connected"));
    expect(screen.getByTestId("cloudflare-connected-account-name").textContent).toBe("Acme Cloudflare");
    expect(screen.getByTestId("cloudflare-connected-account-id").textContent).toBe("acct_0123456789");
    expect(screen.getByTestId("cloudflare-connected-token-hint").textContent).toBe("••••9a8b");

    const html = document.body.innerHTML;
    for (const gone of ["case-b-", "env-drift-card", "cloudflare-environments-detail-grid", "deployment-row-", "open-deploy-plan-"])
      expect(html).not.toContain(gone);
    expect(screen.getByTestId("download-openapi-btn").getAttribute("data-openapi-url")).toBe(`/api/projects/${PROJECT}/openapi.json?rev=1`);
  });

  it("says who sees a token's last characters when the person does not (story 14.15)", async () => {
    server.activeToken = { ...CF_TOKEN, accountName: "Account acct_0", tokenLast4: "" };
    renderPage();
    expect((await screen.findByTestId("cloudflare-connected-token-hint")).textContent).toBe("Shown to owners and admins");
    expect(screen.getByTestId("cloudflare-connected-account-name").textContent).toBe("Account acct_0");
  });

  it("opens the brick or the step a used-by chip names", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("secret-used-by-target-sec_stripe_wh-webhook-gateway"));
    expect(useStudioStore.getState().activeNav).toBe("bricks");
    expect(useStudioStore.getState().selection).toEqual({ kind: "brick", id: "webhook-gateway" });

    const step = screen.getByTestId("secret-used-by-target-sec_billing_api-node_http_1");
    expect(step.textContent).toContain("Step Charge Customer API");
    fireEvent.click(step);
    expect(useStudioStore.getState().activeNav).toBe("workflows");
    expect(useStudioStore.getState().selection).toEqual({ kind: "node", id: "node_http_1", workflowId: "wf-billing" });
  });

  it("adds a secret: the handle follows the name, a bad handle or an empty value sends nothing, and the value never shows", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("add-secret-button"));
    const sheet = await screen.findByTestId("secret-sheet");
    expect(sheet).toBeTruthy();

    fireEvent.change(screen.getByTestId("secret-label-input"), { target: { value: "Resend API Key" } });
    expect((screen.getByTestId("secret-handle-input") as HTMLInputElement).value).toBe("sec_resend_api_key");

    // An empty value: a field error, nothing sent.
    fireEvent.click(screen.getByTestId("secret-sheet-submit"));
    await screen.findByText("Enter the value to save.");
    // A handle that doesn't start with sec_: a field error, nothing sent.
    fireEvent.change(screen.getByTestId("secret-handle-input"), { target: { value: "resend key" } });
    fireEvent.change(screen.getByTestId("secret-value-input"), { target: { value: "re_live_secret_value_8842" } });
    fireEvent.click(screen.getByTestId("secret-sheet-submit"));
    await screen.findByText("A handle starts with sec_ and has no spaces or quotes.");
    expect(server.sent.filter((r) => r.method === "POST" && r.path.endsWith("/secrets"))).toHaveLength(0);

    fireEvent.change(screen.getByTestId("secret-handle-input"), { target: { value: "sec_resend_api_key" } });
    fireEvent.click(screen.getByTestId("secret-sheet-submit"));
    await waitFor(() => expect(screen.queryByTestId("secret-sheet")).toBeNull());
    await screen.findByTestId("secret-row-sec_resend_api_key");
    expect(screen.getByTestId("secret-key-hint-sec_resend_api_key").textContent).toBe("••••8842");
    expect(screen.getByTestId("secret-status-sec_resend_api_key").textContent).toBe("Saved");
    expect(document.body.innerHTML).not.toContain("re_live_secret_value_8842");
    const posted = server.sent.find((r) => r.method === "POST" && r.path.endsWith("/secrets"))!.body as { ref: string; label: string; kind: string };
    expect(posted).toMatchObject({ ref: "sec_resend_api_key", label: "Resend API Key", kind: "api_key", createOnly: true });
  });

  it("keeps the sheet open with the reason when the API refuses a save", async () => {
    server.refuse.save = 409;
    renderPage();
    fireEvent.click(await screen.findByTestId("add-secret-button"));
    fireEvent.change(await screen.findByTestId("secret-label-input"), { target: { value: "Dup" } });
    fireEvent.change(screen.getByTestId("secret-value-input"), { target: { value: "v_1234" } });
    fireEvent.click(screen.getByTestId("secret-sheet-submit"));
    const error = await screen.findByTestId("secret-sheet-error");
    expect(error.textContent).toContain("A secret with that name already exists");
    expect(error.textContent).not.toMatch(/^SECRET_HANDLE_IN_USE/);
    expect(screen.getByTestId("secret-sheet")).toBeTruthy();
    expect(useStudioStore.getState().mutationError).toBeNull();
  });

  it("rotates a secret under its own handle, read-only, and shows the new key hint", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("secret-rotate-sec_billing_api"));
    const handle = (await screen.findByTestId("secret-handle-input")) as HTMLInputElement;
    expect(handle.value).toBe("sec_billing_api");
    expect(handle.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("secret-value-input"), { target: { value: "rotated_value_1199" } });
    fireEvent.click(screen.getByTestId("secret-sheet-submit"));
    await waitFor(() => expect(screen.getByTestId("secret-key-hint-sec_billing_api").textContent).toBe("••••1199"));
    expect(document.body.innerHTML).not.toContain("rotated_value_1199");
    expect(server.sent.find((r) => r.method === "POST" && r.path.endsWith("/secrets"))!.body).toMatchObject({ ref: "sec_billing_api" });
  });

  it("offers Add value and no Test for a handle the blueprint binds without a value", async () => {
    server.secrets.push(
      secret("sec_missing", {
        id: `missing:${PROJECT}:sec_missing`,
        status: "missing",
        keyHint: "••••(missing)",
        usedBy: [{ targetKind: "brick", targetId: "webhook-gateway", secretName: "X" }],
      }),
    );
    renderPage();
    await screen.findByTestId("secret-row-sec_missing");
    expect(screen.getByTestId("secret-status-sec_missing").textContent).toBe("No value yet");
    expect(screen.queryByTestId("secret-test-sec_missing")).toBeNull();
    expect(screen.queryByTestId("secret-key-hint-sec_missing")).toBeNull();
    expect(screen.getByTestId("secret-rotate-sec_missing").textContent).toBe("Add value");
    fireEvent.click(screen.getByTestId("secret-rotate-sec_missing"));
    expect((await screen.findByRole("dialog")).textContent).toContain("Add a value for sec_missing");
  });

  it("deletes a secret after a dialog that lists what it unbinds, and keeps the dialog with the reason on a refusal", async () => {
    server.refuse.deleteSecret = 404;
    renderPage();
    fireEvent.click(await screen.findByTestId("secret-delete-sec_stripe_wh"));
    const dialog = await screen.findByTestId("delete-secret-dialog");
    expect(within(dialog).getByTestId("delete-secret-impact").textContent).toContain("Brick webhook-gateway (WEBHOOK_SIGNING_SECRET)");

    fireEvent.click(screen.getByTestId("confirm-delete-secret"));
    await waitFor(() => expect(screen.getByTestId("delete-secret-dialog").textContent).toContain("The secret wasn't deleted"));
    expect(screen.getByTestId("secret-row-sec_stripe_wh")).toBeTruthy();

    delete server.refuse.deleteSecret;
    fireEvent.click(screen.getByTestId("confirm-delete-secret"));
    await waitFor(() => expect(screen.queryByTestId("secret-row-sec_stripe_wh")).toBeNull());
    expect(screen.queryByTestId("delete-secret-dialog")).toBeNull();
  });

  it("tests a secret and shows the status the API answers, or the refusal on the row", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("secret-test-sec_stripe_wh"));
    await waitFor(() => expect(screen.getByTestId("secret-status-sec_stripe_wh").textContent).toBe("Expired"));
    expect(screen.getByTestId("secret-row-sec_stripe_wh").textContent).toContain("Saved value read just now");

    server.refuse.test = 404;
    fireEvent.click(screen.getByTestId("secret-test-sec_billing_api"));
    const error = await screen.findByTestId("secret-error-sec_billing_api");
    expect(error.textContent).toContain("That connection doesn't exist.");
  });

  it("connects an app with OAuth only once the API lists the connection", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("connect-app-button"));
    const sheet = await screen.findByTestId("connect-app-sheet");
    for (const app of ["discord", "github", "google", "slack", "stripe"]) expect(await within(sheet).findByTestId(`connect-app-${app}`)).toBeTruthy();

    fireEvent.click(screen.getByTestId("connect-app-slack"));
    const link = (await screen.findByTestId("oauth-continue-link")) as HTMLAnchorElement;
    expect(link.href).toBe("https://slack.example/authorize?state=st_1");
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noreferrer");
    expect(link.textContent).toContain("Continue to Slack");
    // Nothing is connected yet.
    expect(screen.queryByTestId("app-connection-row-sec_slack_oauth")).toBeNull();

    fireEvent.click(screen.getByTestId("oauth-check-again"));
    expect((await screen.findByTestId("oauth-still-waiting")).textContent).toContain("Slack isn't connected yet");

    // Listed, but with no sign-in after this one began (a typed value under the handle): still waiting.
    server.connections = [slackConnection({ authorizedAt: null })];
    fireEvent.click(screen.getByTestId("oauth-check-again"));
    await waitFor(() => expect(screen.getByTestId("oauth-still-waiting")).toBeTruthy());
    expect(screen.queryByTestId("oauth-connected")).toBeNull();

    // The callback ran: the API lists a sign-in later than the start.
    server.connections = [slackConnection({ authorizedAt: SIGNED_IN_AFTER })];
    fireEvent.click(screen.getByTestId("oauth-check-again"));
    expect((await screen.findByTestId("oauth-connected")).textContent).toContain("Slack is connected");
    fireEvent.click(screen.getByTestId("oauth-done"));
    await waitFor(() => expect(screen.queryByTestId("connect-app-sheet")).toBeNull());
    expect(screen.getByTestId("app-connection-status-sec_slack_oauth").textContent).toBe("Connected");
  });

  it("connecting an app already connected under the same handle waits for a newer sign-in", async () => {
    server.connections = [slackConnection({ authorizedAt: "2026-12-09T08:00:00.000Z" })];
    renderPage();
    await screen.findByTestId("app-connection-row-sec_slack_oauth");
    fireEvent.click(await screen.findByTestId("connect-app-button"));
    fireEvent.click(await screen.findByTestId("connect-app-slack"));
    await screen.findByTestId("oauth-continue-link");
    fireEvent.click(screen.getByTestId("oauth-check-again"));
    expect((await screen.findByTestId("oauth-still-waiting")).textContent).toContain("Slack isn't connected yet");

    // A change that isn't a sign-in (updatedAt moves, authorizedAt doesn't) still doesn't count.
    server.connections = [slackConnection({ authorizedAt: "2026-12-09T08:00:00.000Z", updatedAt: "2026-12-10T09:00:00.000Z" })];
    fireEvent.click(screen.getByTestId("oauth-check-again"));
    await waitFor(() => expect(server.sent.filter((r) => r.method === "GET" && r.path.endsWith("/connections")).length).toBeGreaterThan(2));
    expect(screen.queryByTestId("oauth-connected")).toBeNull();

    server.connections = [slackConnection({ authorizedAt: SIGNED_IN_AFTER })];
    fireEvent.click(screen.getByTestId("oauth-check-again"));
    expect((await screen.findByTestId("oauth-connected")).textContent).toContain("Slack is connected");
  });

  it("shows a refused sign-in start in the sheet", async () => {
    server.refuse.start = 500;
    renderPage();
    fireEvent.click(await screen.findByTestId("connect-app-button"));
    fireEvent.click(await screen.findByTestId("connect-app-github"));
    expect((await screen.findByTestId("connect-app-error")).textContent).toContain("The sign-in didn't start");
    expect(screen.queryByTestId("oauth-continue-link")).toBeNull();
  });

  it("shows an agent's request and starts the sign-in under the handle it suggested", async () => {
    server.requests = [
      {
        requestId: "req_slack_1",
        app: "slack",
        reason: "Needed to post invoice alerts to #finance",
        scopes: ["chat:write"],
        suggestedRef: "sec_slack",
        connectUrl: "",
        status: "pending",
        requestedBy: "agent:claude-code",
        createdAt: iso(1),
      },
    ];
    renderPage();
    const row = await screen.findByTestId("connection-request-req_slack_1");
    expect(row.textContent).toContain("claude-code asked to connect Slack");
    expect(row.textContent).toContain("Needed to post invoice alerts to #finance");
    fireEvent.click(screen.getByTestId("connection-request-connect-req_slack_1"));
    await screen.findByTestId("oauth-continue-link");
    expect(server.sent.find((r) => r.path.endsWith("/oauth/slack/start"))!.body).toMatchObject({ ref: "sec_slack", orgId: "org_1" });
  });

  it("offers no sign-in without a client: an owner adds one, and the secret leaves the form", async () => {
    server.clients.clear();
    renderPage();
    fireEvent.click(await screen.findByTestId("connect-app-button"));
    fireEvent.click(await screen.findByTestId("connect-app-client-github"));
    expect(screen.queryByTestId("connect-app-github")).toBeNull();
    const form = await screen.findByTestId("oauth-client-form");
    expect(form.textContent).toContain("https://studio.test/api/connections/oauth/github/callback");
    fireEvent.click(screen.getByTestId("oauth-client-save"));
    expect(form.textContent).toContain("Paste the client secret.");
    fireEvent.change(screen.getByTestId("oauth-client-id"), { target: { value: " my-id " } });
    const secret = screen.getByTestId("oauth-client-secret") as HTMLInputElement;
    expect(secret.type).toBe("password");
    fireEvent.change(secret, { target: { value: "my-secret" } });
    fireEvent.click(screen.getByTestId("oauth-client-save"));
    expect(secret.value).toBe("");
    fireEvent.click(await screen.findByTestId("connect-app-github"));
    await screen.findByTestId("oauth-continue-link");
    expect(server.sent.filter((r) => r.method === "PUT")).toEqual([
      { method: "PUT", path: "/api/orgs/org_1/oauth-clients/github", body: { clientId: "my-id", clientSecret: "my-secret" } },
    ]);
  });

  it("replaces a client, and deletes it only after a second click", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("connect-app-button"));
    fireEvent.click(await screen.findByTestId("connect-app-client-slack"));
    expect((screen.getByTestId("oauth-client-id") as HTMLInputElement).value).toBe("id-of-slack");
    fireEvent.click(screen.getByTestId("oauth-client-delete"));
    expect(screen.getByTestId("oauth-client-delete-warning").textContent).toContain("any project of this organization");
    expect(server.sent.some((r) => r.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByTestId("oauth-client-keep"));
    expect(screen.queryByTestId("oauth-client-delete-warning")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("oauth-client-delete"));
    fireEvent.click(screen.getByTestId("oauth-client-delete"));
    fireEvent.click(screen.getByTestId("oauth-client-delete"));
    await waitFor(() => expect(screen.queryByTestId("oauth-client-form")).toBeNull());
    await waitFor(() => expect(screen.queryByTestId("connect-app-slack")).toBeNull());
    expect(server.clients.has("slack")).toBe(false);
  });

  it("tells a builder who can add the client, and takes them to saving a key; an agent's request goes on after a client is saved", async () => {
    server.clients.clear();
    server.managesClients = false;
    server.requests = [
      {
        requestId: "req_1",
        app: "slack",
        reason: "",
        scopes: [],
        suggestedRef: "sec_asked",
        connectUrl: "",
        status: "pending",
        requestedBy: "agent:a",
        createdAt: iso(1),
      },
    ];
    const page = renderPage();
    fireEvent.click(await screen.findByTestId("connection-request-connect-req_1"));
    const form = await screen.findByTestId("oauth-client-form");
    expect(form.textContent).toContain("An owner or admin of this organization can add them");
    expect(screen.queryByTestId("oauth-client-secret")).toBeNull();
    fireEvent.click(screen.getByTestId("oauth-client-save-key"));
    expect(((await screen.findByTestId("secret-app-input")) as HTMLInputElement).value).toBe("slack");
    page.unmount();

    server.managesClients = true;
    renderPage();
    fireEvent.click(await screen.findByTestId("connection-request-connect-req_1"));
    fireEvent.change(await screen.findByTestId("oauth-client-id"), { target: { value: "id" } });
    fireEvent.change(screen.getByTestId("oauth-client-secret"), { target: { value: "secret" } });
    fireEvent.click(screen.getByTestId("oauth-client-save"));
    await screen.findByTestId("oauth-continue-link");
    expect(server.sent.filter((r) => r.path.endsWith("/oauth/slack/start")).at(-1)!.body).toMatchObject({ ref: "sec_asked" });
  });

  it("tests, re-authorizes and deletes an app connection", async () => {
    server.connections = [slackConnection()];
    renderPage();
    fireEvent.click(await screen.findByTestId("app-connection-test-sec_slack_oauth"));
    await waitFor(() => expect(screen.getByTestId("app-connection-status-sec_slack_oauth").textContent).toBe("Expired"));

    fireEvent.click(screen.getByTestId("app-connection-reauthorize-sec_slack_oauth"));
    const link = (await screen.findByTestId("oauth-continue-link")) as HTMLAnchorElement;
    expect(link.href).toBe("https://slack.example/authorize?state=st_2");
    // Still the old sign-in: not done until the API lists a newer one.
    fireEvent.click(screen.getByTestId("oauth-check-again"));
    await screen.findByTestId("oauth-still-waiting");
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" })[0]!);
    await waitFor(() => expect(screen.queryByTestId("connect-app-sheet")).toBeNull());

    // A Test run while the re-authorization waits marks the connection checked (and Connected), but it is no sign-in:
    // "Check again" still waits.
    server.connections = [slackConnection({ authorizedAt: "2026-12-09T08:00:00.000Z" })];
    fireEvent.click(screen.getByTestId("app-connection-reauthorize-sec_slack_oauth"));
    await screen.findByTestId("oauth-continue-link");
    server.connections = [
      slackConnection({
        authorizedAt: "2026-12-09T08:00:00.000Z",
        status: "connected",
        lastCheckedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    ];
    fireEvent.click(screen.getByTestId("oauth-check-again"));
    await screen.findByTestId("oauth-still-waiting");
    expect(screen.queryByTestId("oauth-connected")).toBeNull();
    server.connections = [slackConnection({ authorizedAt: SIGNED_IN_AFTER })];
    fireEvent.click(screen.getByTestId("oauth-check-again"));
    expect((await screen.findByTestId("oauth-connected")).textContent).toContain("Slack is connected");
    fireEvent.click(screen.getByTestId("oauth-done"));
    await waitFor(() => expect(screen.queryByTestId("connect-app-sheet")).toBeNull());

    // An answer with no address to sign in at says so on the row.
    server.reauthorizeUrl = null;
    fireEvent.click(screen.getByTestId("app-connection-reauthorize-sec_slack_oauth"));
    expect((await screen.findByTestId("app-connection-error-sec_slack_oauth")).textContent).toContain("Studio got no address to sign in at");
    expect(screen.queryByTestId("connect-app-sheet")).toBeNull();
    server.reauthorizeUrl = undefined;

    server.refuse.reauthorize = 404;
    fireEvent.click(screen.getByTestId("app-connection-reauthorize-sec_slack_oauth"));
    expect((await screen.findByTestId("app-connection-error-sec_slack_oauth")).textContent).toContain("The new sign-in didn't start");

    fireEvent.click(screen.getByTestId("app-connection-delete-sec_slack_oauth"));
    await screen.findByTestId("delete-connection-dialog");
    fireEvent.click(screen.getByTestId("confirm-delete-connection"));
    await waitFor(() => expect(screen.queryByTestId("app-connection-row-sec_slack_oauth")).toBeNull());
    expect(server.sent.some((r) => r.method === "DELETE" && r.path.endsWith("/connections/sec_slack_oauth"))).toBe(true);
  });

  it("says Disconnect stops every project in the organization from deploying, and names them", async () => {
    server.activeToken = CF_TOKEN;
    useStudioStore.setState({
      projects: [
        { project: PROJECT, orgId: "org_1", revision: 1, semanticHash: "h1", updatedAt: iso(0) },
        { project: "billing-app", orgId: "org_1", revision: 3, semanticHash: "h2", updatedAt: iso(0) },
        { project: "elsewhere", orgId: "org_2", revision: 1, semanticHash: "h3", updatedAt: iso(0) },
      ],
    });
    renderPage();
    fireEvent.click(await screen.findByTestId("cloudflare-disconnect-button"));
    await screen.findByTestId("cloudflare-disconnect-dialog");
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Preview and Production deploys stop for every project in this organization that uses this account");
    const impact = within(dialog).getByTestId("cloudflare-disconnect-impact");
    expect(impact.textContent).toContain("These 2 projects can't deploy until then:");
    expect(impact.textContent).toContain(PROJECT);
    expect(impact.textContent).toContain("billing-app");
    expect(impact.textContent).not.toContain("elsewhere");
  });

  it("shows the Cloudflare account's Re-check refusal inline", async () => {
    server.activeToken = CF_TOKEN;
    server.refuse.recheck = 500;
    renderPage();
    fireEvent.click(await screen.findByTestId("cloudflare-recheck-button"));
    expect((await screen.findByTestId("cloudflare-recheck-error")).textContent).toContain("The token wasn't checked");
  });

  it("gives a viewer the lock and the reason, and no action that changes anything", async () => {
    signIn("viewer");
    server.activeToken = CF_TOKEN;
    server.connections = [slackConnection()];
    server.requests = [
      {
        requestId: "req_1",
        app: "github",
        reason: "r",
        scopes: [],
        suggestedRef: "sec_gh",
        connectUrl: "",
        status: "pending",
        requestedBy: "agent:a",
        createdAt: iso(1),
      },
    ];
    renderPage();
    await screen.findByTestId("secret-row-sec_stripe_wh");
    await screen.findByTestId("app-connection-row-sec_slack_oauth");
    await screen.findByTestId("cloudflare-connected-account-name");
    expect(screen.getByTestId("connections-read-only").textContent).toContain("Viewers");
    for (const id of [
      "add-secret-button",
      "secret-test-sec_stripe_wh",
      "secret-rotate-sec_stripe_wh",
      "secret-delete-sec_stripe_wh",
      "connect-app-button",
      "app-connection-test-sec_slack_oauth",
      "app-connection-reauthorize-sec_slack_oauth",
      "app-connection-delete-sec_slack_oauth",
      "connection-request-connect-req_1",
      "cloudflare-recheck-button",
      "cloudflare-replace-token-button",
      "cloudflare-disconnect-button",
      "connect-cloudflare-button",
    ]) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
    // The open sites refuse too: the Connect Cloudflare sheet's open event opens nothing for a viewer.
    window.dispatchEvent(new CustomEvent("studio:open-cf-wizard"));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("connect-cloudflare-sheet")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Connect Cloudflare" })).toBeNull();
    // Reading stays: the used-by chips and the OpenAPI download.
    expect(screen.getByTestId("secret-used-by-target-sec_stripe_wh-webhook-gateway")).toBeTruthy();
    expect(screen.getByTestId("download-openapi-btn")).toBeTruthy();
  });

  it("shows a refused section with Retry and names it, while the others show", async () => {
    server.refuse.secrets = 500;
    server.connections = [slackConnection()];
    renderPage();
    await screen.findByTestId("app-connection-row-sec_slack_oauth");
    const partial = await screen.findByTestId("connections-partial");
    expect(partial.textContent).toContain("Secrets didn't load");
    const section = screen.getByTestId("secrets-section");
    expect(section.textContent).toContain("Studio couldn't load the saved secrets.");
    expect(section.textContent).not.toMatch(/^SECRETS_LIST_FAILED/);
    expect(screen.queryByTestId("add-secret-button")).toBeNull();

    delete server.refuse.secrets;
    fireEvent.click(within(section).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("secret-row-sec_stripe_wh");
    await waitFor(() => expect(screen.queryByTestId("connections-partial")).toBeNull());
  });

  it("shows each section's skeleton while it loads", async () => {
    globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
    renderPage();
    expect(screen.getByTestId("cloudflare-account").getAttribute("data-state")).toBe("loading");
    expect(screen.getByTestId("secrets-section").textContent).not.toContain("No secrets yet");
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
  });
});

describe("the Connections page's faces", () => {
  it("words every status beside its dot", () => {
    expect(secretFace("valid")).toEqual({ status: "ok", word: STATUS_WORDS.connected });
    expect(secretFace("connected")).toEqual({ status: "ok", word: "Connected" });
    expect(secretFace("expired")).toEqual({ status: "warn", word: "Expired" });
    expect(secretFace("revoked")).toEqual({ status: "danger", word: "Revoked" });
    expect(secretFace("error")).toEqual({ status: "danger", word: "Check failed" });
    expect(secretFace("missing")).toEqual({ status: "warn", word: "No value yet" });
    // A typed secret is never "Connected": Studio holds it, nothing has signed in with it.
    expect(typedSecretFace("valid")).toEqual({ status: "ok", word: STATUS_WORDS.saved });
    expect(typedSecretFace("connected")).toEqual({ status: "ok", word: "Saved" });
    expect(typedSecretFace("expired")).toEqual({ status: "warn", word: "Expired" });
    expect(typedSecretFace("missing")).toEqual({ status: "warn", word: "No value yet" });
  });

  it("suggests and checks handles", () => {
    expect(suggestedHandle("Stripe Live Key!")).toBe("sec_stripe_live_key");
    expect(isValidHandle("sec_stripe_live_key")).toBe(true);
    expect(isValidHandle("stripe")).toBe(false);
    expect(isValidHandle("sec_")).toBe(false);
    expect(isValidHandle("sec_a b")).toBe(false);
  });

  it("lists the bricks' secrets and the HTTP and webhook steps as bind targets, and the catalog's OAuth apps", () => {
    const options = bindOptions(blueprint(), DEFAULT_CATALOG);
    expect(options.map((o) => o.value)).toEqual(
      expect.arrayContaining(["brick:webhook-gateway:PX_CONN_KEY", "node:node_trig_1:WEBHOOK_SIGNING_SECRET", "node:node_http_1:AUTHORIZATION_BEARER"]),
    );
    expect(options.find((o) => o.value === "node:node_http_1:AUTHORIZATION_BEARER")!.label).toBe(
      "Step Charge Customer API in Billing Flow: AUTHORIZATION_BEARER",
    );
    expect(bindOptions(null, DEFAULT_CATALOG)).toEqual([]);
    expect(oauthApps(DEFAULT_INTEGRATIONS)).toEqual(["discord", "github", "google", "slack", "stripe"]);
    // Only apps with an https authorize and token URL are offered, as studio-api's sign-in start requires.
    const slack = DEFAULT_INTEGRATIONS.slack!;
    const without = { ...slack, manifest: { ...slack.manifest, auth: { ...slack.manifest.auth, authorizeUrl: undefined, oauth2: undefined } } };
    const plainHttp = { ...slack, manifest: { ...slack.manifest, auth: { ...slack.manifest.auth, tokenUrl: "http://slack.example/token" } } };
    expect(oauthApps({ slack, nourl: without, plain: plainHttp })).toEqual(["slack"]);
  });
});
