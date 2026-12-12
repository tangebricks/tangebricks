import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createEmptyBlueprint } from "@tangebricks/blueprint";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { StudioShell } from "../src/components/StudioShell.tsx";
import { ConnectionsPage } from "../src/pages/connections/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState, StudioSecretMetadata } from "../src/types.ts";
import { DEFAULT_CATALOG, applyStudioOps, semanticHash } from "../src/types.ts";

// Story 11.10: the Connections page's own tests (secrets, app connections, the viewer) are test/connections-page.test.tsx;
// this file keeps the inspector's inline secret creation, which seals through the same store action.
describe("Connections & Secrets Center UI & Inline Inspector Secret Creation", () => {
  beforeEach(() => {
    const initialBp = applyStudioOps(
      createEmptyBlueprint("vault-ui-proj"),
      [
        {
          opId: "op-auth",
          type: "enable_brick",
          brickId: "core-auth",
          config: {},
        },
        {
          opId: "op-wh",
          type: "enable_brick",
          brickId: "webhook-gateway",
          config: {},
        },
        {
          opId: "op-wf",
          type: "add_workflow",
          workflow: {
            id: "wf-billing",
            name: "Billing Flow",
            trigger: { kind: "webhook", path: "/webhooks/stripe" },
            nodes: [
              {
                id: "node_trig_1",
                type: "core.webhook",
                label: "Webhook Trigger",
                data: { method: "post" },
              },
              {
                id: "node_http_1",
                type: "core.http_request",
                label: "Charge Customer API",
                data: { method: "post", timeoutMs: 5000 },
              },
            ],
            edges: [
              {
                id: "e-1",
                source: "node_trig_1",
                sourceHandle: "out",
                target: "node_http_1",
                targetHandle: "in",
              },
            ],
          },
        },
        {
          opId: "op-bind-wh",
          type: "bind_secret_ref",
          targetKind: "brick",
          targetId: "webhook-gateway",
          secretName: "WEBHOOK_SIGNING_SECRET",
          ref: "sec_stripe_wh",
        },
        {
          opId: "op-bind-http",
          type: "bind_secret_ref",
          targetKind: "connection",
          targetId: "node_http_1",
          secretName: "AUTHORIZATION_BEARER",
          ref: "sec_billing_api",
        },
      ],
      DEFAULT_CATALOG,
    );

    useStudioStore.getState().resetStore({
      user: { id: "u_owner", email: "owner@studio.dev", name: "Owner" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme Org", role: "owner" }],
      activeOrgId: "org_1",
      projects: [
        {
          project: "vault-ui-proj",
          orgId: "org_1",
          revision: 1,
          semanticHash: "h1",
          updatedAt: "2026-04-18T00:00:00Z",
        },
      ],
      activeProjectId: "vault-ui-proj",
      currentRevision: 1,
      projectState: initialBp,
      activeNav: "connections",
      secrets: [
        {
          id: "vault_vault-ui-proj_sec_stripe_wh",
          ref: "sec_stripe_wh",
          kind: "webhook_secret",
          label: "Stripe Webhook Signing Secret",
          appOrBrick: "webhook-gateway",
          envScope: "all",
          keyHint: "••••9182",
          status: "valid",
          usedBy: [
            {
              targetKind: "brick",
              targetId: "webhook-gateway",
              secretName: "WEBHOOK_SIGNING_SECRET",
            },
          ],
          updatedAt: "2026-04-18T00:00:00Z",
        },
        {
          id: "vault_vault-ui-proj_sec_billing_api",
          ref: "sec_billing_api",
          kind: "api_key",
          label: "Billing HTTP Bearer Key",
          appOrBrick: "core.http_request",
          envScope: "all",
          keyHint: "••••7341",
          status: "valid",
          usedBy: [
            {
              targetKind: "node",
              targetId: "node_http_1",
              secretName: "AUTHORIZATION_BEARER",
            },
          ],
          updatedAt: "2026-04-18T00:00:00Z",
        },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("supports inline secret creation and existing secret selection directly from the RightDock Inspector", async () => {
    // Story 10.4: the brick inspector (it replaced RightDock's) seals a new value under a fresh handle of the brick and
    // binds it in the same Save; a saved secret is picked from the same field.
    const sealed: Array<{ ref: string; bindTarget?: unknown }> = [];
    const committed: Array<Array<Record<string, unknown>>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/secrets") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { ref: string; kind: string; label: string; appOrBrick: string; value: string; bindTarget?: unknown };
        sealed.push(body);
        return new Response(
          JSON.stringify({
            secret: {
              id: `vault_vault-ui-proj_${body.ref}`,
              ref: body.ref,
              kind: body.kind,
              label: body.label,
              appOrBrick: body.appOrBrick,
              envScope: "all",
              keyHint: `••••${body.value.slice(-4)}`,
              status: "valid",
              usedBy: [],
              updatedAt: "2026-04-18T02:00:00Z",
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/ops") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { ops: Array<Record<string, unknown>> };
        committed.push(body.ops);
        const state = applyStudioOps(useStudioStore.getState().projectState!, body.ops, DEFAULT_CATALOG);
        return new Response(
          JSON.stringify({
            revision: 2 + committed.length,
            semanticHash: `h${committed.length}`,
            state,
            readiness: { state: "Ready", ready: true, bricksCount: state.bricks.length, entitiesCount: 0, workflowsCount: 0, needs: [] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ secrets: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Select brick `core-auth` in Inspector (which declares BETTER_AUTH_SECRET)
    useStudioStore.getState().selectItem({ kind: "brick", id: "core-auth" }, "bricks");

    render(<StudioShell />);

    const box = () => screen.getByTestId("inspector-secret-BETTER_AUTH_SECRET");
    const inspector = () => document.querySelector<HTMLElement>("[data-slot=inspector]")!;
    fireEvent.click(within(box()).getByRole("radio", { name: "Add new" }));
    fireEvent.change(within(box()).getByLabelText("Secret value"), { target: { value: "whsec_inline_secret_4455" } });
    fireEvent.click(within(inspector()).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(useStudioStore.getState().secrets.some((s) => s.ref === "sec_core_auth_better_auth_secret_key")).toBe(true);
    });
    await waitFor(() => expect(committed).toHaveLength(1));
    // Sealed without a binding of its own; the binding rides in the Save's one commit.
    expect(sealed[0]?.bindTarget).toBeUndefined();
    expect(committed[0]).toEqual([
      expect.objectContaining({
        type: "bind_secret_ref",
        targetKind: "brick",
        targetId: "core-auth",
        secretName: "BETTER_AUTH_SECRET",
        ref: "sec_core_auth_better_auth_secret_key",
      }),
    ]);
    expect(document.body.innerHTML).not.toContain("whsec_inline_secret_4455");
  });

  // The parity scorecard's N8N-11 row cites this test (docs/n8n-parity-scorecard.md). Story 11.10: the Connections page
  // shows the statuses (an error status reads "Check failed"), Test and Re-authorize on the real app connections, and
  // the agents' connection requests; the inline Connect {app} on the canvas is the step picker's, after an app step.
  it("renders Case A status chips (Connected/Expired/Revoked/Error), Test & Re-authorize actions, Agent Connection Consent Banner, and inline Connect {app} modal on canvas", async () => {
    const conn = (ref: string, status: StudioSecretMetadata["status"], app: string, authType = "oauth2"): StudioSecretMetadata => ({
      id: `conn_${ref}`,
      ref,
      kind: "api_key",
      authType,
      label: `${app} connection`,
      appOrBrick: app,
      envScope: "preview",
      keyHint: "••••5511",
      status,
      usedBy: [],
      updatedAt: "2026-04-18T00:00:00Z",
    });
    let listed: StudioSecretMetadata[] = [
      conn("sec_slack_oauth", "connected", "slack"),
      conn("sec_github_oauth", "expired", "github"),
      conn("sec_revoked_key", "revoked", "stripe", "api-key"),
      conn("sec_error_key", "error", "resend", "api-key"),
    ];
    const sent: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      sent.push({ method, path: url.pathname, body });
      const base = "/api/projects/vault-ui-proj";
      if (url.pathname === `${base}/environments`) return json({ project: "vault-ui-proj", activeToken: null, environments: [], sandbox: null });
      if (url.pathname === `${base}/secrets` && method === "GET") return json({ secrets: listed });
      if (url.pathname === `${base}/connections` && method === "GET") {
        return json({
          project: "vault-ui-proj",
          connections: listed,
          connectionRequests: [
            {
              requestId: "req_slack_1",
              app: "slack",
              reason: "Needed to post invoice alerts to #finance",
              scopes: ["chat:write"],
              suggestedRef: "sec_slack",
              connectUrl: "/p/vault-ui-proj/connections",
              status: "pending",
              requestedBy: "agent:claude-code",
              createdAt: "2026-04-18T00:00:00Z",
            },
          ],
        });
      }
      if (url.pathname === `${base}/connections/sec_github_oauth/test` && method === "POST") {
        listed = listed.map((c) => (c.ref === "sec_github_oauth" ? { ...c, status: "connected", lastCheckedAt: "2026-04-18T03:00:00Z" } : c));
        return json({ ok: true, ref: "sec_github_oauth", status: "connected", lastCheckedAt: "2026-04-18T03:00:00Z" });
      }
      if (url.pathname === `${base}/connections/sec_github_oauth/reauthorize` && method === "POST") {
        return json({
          ok: true,
          ref: "sec_github_oauth",
          app: "github",
          state: "st_2",
          authorizationUrl: "https://github.example/authorize?state=st_2",
          status: "connected",
          serverTime: "2026-04-18T04:00:00Z",
        });
      }
      const start = url.pathname.match(/^\/api\/projects\/vault-ui-proj\/connections\/oauth\/([^/]+)\/start$/);
      if (start && method === "POST") {
        const ref = typeof body?.ref === "string" ? body.ref : `sec_${start[1]}_oauth`;
        return json({
          ok: true,
          app: start[1],
          ref,
          state: "st_1",
          authorizeUrl: `https://${start[1]}.example/authorize?state=st_1`,
          serverTime: "2026-04-18T04:00:00Z",
        });
      }
      return new Promise<Response>(() => {});
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ConnectionsPage />
      </QueryClientProvider>,
    );

    // Case A status chips: each status a word beside its dot, on the app connections and on the secrets
    expect((await screen.findByTestId("app-connection-status-sec_slack_oauth")).textContent).toBe("Connected");
    expect(screen.getByTestId("app-connection-status-sec_github_oauth").textContent).toBe("Expired");
    expect((await screen.findByTestId("secret-status-sec_revoked_key")).textContent).toBe("Revoked");
    expect(screen.getByTestId("secret-status-sec_error_key").textContent).toBe("Check failed");
    for (const id of [
      "app-connection-status-sec_slack_oauth",
      "app-connection-status-sec_github_oauth",
      "secret-status-sec_revoked_key",
      "secret-status-sec_error_key",
    ]) {
      expect(screen.getByTestId(id).querySelector("[data-slot=status-dot]")).not.toBeNull();
    }

    // Test: the status the API answers replaces the expired one
    fireEvent.click(screen.getByTestId("app-connection-test-sec_github_oauth"));
    await waitFor(() => expect(screen.getByTestId("app-connection-status-sec_github_oauth").textContent).toBe("Connected"));
    expect(sent.some((r) => r.method === "POST" && r.path.endsWith("/connections/sec_github_oauth/test"))).toBe(true);

    // Re-authorize: a fresh sign-in, with where to sign in
    fireEvent.click(screen.getByTestId("app-connection-reauthorize-sec_github_oauth"));
    const reauthLink = (await screen.findByTestId("oauth-continue-link")) as HTMLAnchorElement;
    expect(reauthLink.href).toBe("https://github.example/authorize?state=st_2");
    expect(sent.some((r) => r.method === "POST" && r.path.endsWith("/connections/sec_github_oauth/reauthorize"))).toBe(true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("connect-app-sheet")).toBeNull());

    // Agent Connection Consent Banner: the agent's request, with its reason; Connect starts the sign-in under its handle
    const request = await screen.findByTestId("connection-request-req_slack_1");
    expect(request.textContent).toContain("Needed to post invoice alerts to #finance");
    fireEvent.click(within(request).getByTestId("connection-request-connect-req_slack_1"));
    const link = (await screen.findByTestId("oauth-continue-link")) as HTMLAnchorElement;
    expect(link.href).toBe("https://slack.example/authorize?state=st_1");
    expect(sent.find((r) => r.method === "POST" && r.path.endsWith("/connections/oauth/slack/start"))?.body).toMatchObject({ ref: "sec_slack" });
    cleanup();

    // Inline Connect {app} on the canvas: an app step with no saved key asks for it in the step picker, there
    const workflowBlueprint: BlueprintState = {
      schemaVersion: 2,
      project: "wf-editing-demo",
      identity: "core-auth",
      bricks: [
        { id: "core-auth", config: { sessionDuration: 7200 } },
        { id: "multi-workspace", config: {} },
        { id: "in-app-notifications", config: {} },
      ],
      entities: [],
      workflows: [
        {
          id: "wf-apps",
          name: "App Flow",
          trigger: { kind: "webhook" as const },
          nodes: [{ id: "trigger", type: "core.webhook", label: "Webhook", data: {} }],
          edges: [],
        },
      ],
      secretRefs: [],
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/secrets")) return json({ secrets: [] });
      if (url.endsWith("/ops") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { baseRevision: number; ops: Array<Record<string, unknown>> };
        const next = applyStudioOps(useStudioStore.getState().projectState!, body.ops as never);
        return json({
          revision: (body.baseRevision ?? 0) + 1,
          semanticHash: semanticHash(next),
          state: next,
          author: { type: "human", id: "usr_1" },
          summary: "r",
          createdAt: new Date().toISOString(),
        });
      }
      return new Response(JSON.stringify({ error: "unexpected request" }), { status: 404 });
    });
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "wf-editing-demo",
      activeNav: "workflows",
      currentRevision: 1,
      projectState: workflowBlueprint,
    });
    render(<StudioApp />);
    fireEvent.click(await screen.findByTestId("step-add-trigger-out"));
    fireEvent.change(await screen.findByTestId("step-picker-search"), { target: { value: "slack post message" } });
    fireEvent.click(screen.getAllByTestId(/^step-picker-item-int:slack\./)[0]!);
    const connect = await screen.findByTestId("step-picker-connect");
    expect(connect.textContent).toContain("Connect Slack");
    expect(screen.getByTestId("step-picker-connect-value")).toBeTruthy();
  });
});
