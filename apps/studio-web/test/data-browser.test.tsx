// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedDataBrowserRequest } from "../../studio-api/src/telemetry-reads.ts";
import { handleDataBrowserRequest } from "../../../packages/deploy/src/worker/data-browser.ts";

/** The data routes take only the control-plane signature (story 1.4); the harness signs as Studio does. */
const DATA_BROWSER_SECRET = "studio_web_data_browser_test_secret_0123456789";

/**
 * Requests the mocked Studio API is still answering. Signing and verifying each request is asynchronous, so the view's
 * catalog and row loads can finish in either order; the test waits for them to settle before it starts an edit (a load
 * that lands afterwards re-renders the rows and closes the inline editor).
 */
let inflight = 0;
function trackInflight<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args: A) => {
    inflight += 1;
    try {
      return await fn(...args);
    } finally {
      inflight -= 1;
    }
  };
}
/**
 * Story 3.11: "no request in flight" alone was not enough. A load that finishes can make the view start the next one
 * only after React re-renders, so the count could read 0 between two loads (the CI flake: the table was caught empty).
 * Settled now means no request in flight, no rows load showing, and both still true after the view had three chances to
 * start another one.
 */
async function settled(): Promise<void> {
  for (let quiet = 0; quiet < 3;) {
    await waitFor(() => {
      expect(inflight).toBe(0);
      expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    quiet = inflight === 0 && document.querySelector('[aria-busy="true"]') === null ? quiet + 1 : 0;
  }
}
import { sqliteD1 } from "../../../test/support/sqlite-d1.ts";
import { RECORDS_COPY } from "../src/copy/data.ts";
import { DataPage } from "../src/pages/data/index.tsx";
import { useStudioStore } from "../src/store.ts";

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DataPage />
    </QueryClientProvider>,
  );
}

describe("Story 6.1 — Studio Web Workspace-Scoped Data Browser (Data -> Data Browser)", () => {
  const originalFetch = globalThis.fetch;
  let world: ReturnType<typeof sqliteD1>;
  /** The writes the page sent, with their bodies. */
  let writes: Array<{ method: string; body: Record<string, unknown> }> = [];

  beforeEach(() => {
    writes = [];
    window.sessionStorage.clear();
    world = sqliteD1();

    world.db.exec(`
      CREATE TABLE ent_invoices (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        invoice_number TEXT NOT NULL,
        amount INTEGER NOT NULL,
        status TEXT NOT NULL,
        secret_token TEXT,
        password_hash TEXT
      );

      CREATE TABLE webhooks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        target_url TEXT NOT NULL,
        event_type TEXT NOT NULL,
        signing_secret TEXT NOT NULL
      );

      CREATE TABLE px_connections (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        ciphertext TEXT NOT NULL
      );

      CREATE TABLE data_browser_audit_log (
        audit_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        env_name TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        table_name TEXT NOT NULL,
        row_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        actor TEXT NOT NULL,
        before_snapshot TEXT,
        after_snapshot TEXT,
        created_at TEXT NOT NULL
      );
    `);

    const insertInv = world.db.prepare(
      `INSERT INTO ent_invoices (id, workspace_id, invoice_number, amount, status, secret_token, password_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertWh = world.db.prepare(
      `INSERT INTO webhooks (id, workspace_id, target_url, event_type, signing_secret)
       VALUES (?, ?, ?, ?, ?)`,
    );

    insertInv.run("inv_A_01", "workspace_A", "INV-A-01", 150, "open", "sec_A_1", "hash_A_1");
    insertInv.run("inv_A_02", "workspace_A", "INV-A-02", 450, "paid", "sec_A_2", "hash_A_2");
    insertInv.run("inv_B_01", "workspace_B", "INV-B-01", 900, "void", "sec_B_1", "hash_B_1");

    insertWh.run("wh_A_01", "workspace_A", "https://a.example.com/hook", "invoice.paid", "whsec_A");
    insertWh.run("wh_B_01", "workspace_B", "https://b.example.com/hook", "invoice.void", "whsec_B");

    useStudioStore.setState({
      user: {
        id: "user_owner",
        name: "Ada Lovelace",
        email: "ada@example.com",
      },
      orgs: [
        {
          id: "org_default",
          slug: "default-org",
          name: "Default Org",
          role: "owner",
        },
      ],
      activeOrgId: "org_default",
      projects: [
        {
          project: "acme-billing",
          orgId: "org_default",
          revision: 1,
          semanticHash: "sem_r1",
          updatedAt: "2026-10-31T10:00:00Z",
        },
      ],
      activeProjectId: "acme-billing",
      currentRevision: 1,
      projectState: {
        project: "acme-billing",
        identity: "core-auth",
        bricks: [
          { id: "core-auth", config: {} },
          { id: "multi-workspace", config: {} },
          { id: "dynamic-entities", config: {} },
          { id: "outbound-webhooks", config: {} },
        ],
        entities: [
          {
            name: "invoices",
            workspaceScoped: true,
            fields: [
              { name: "invoice_number", type: "text", required: true },
              { name: "amount", type: "integer", required: true },
              {
                name: "status",
                type: "enum",
                required: true,
                values: ["open", "paid", "void"],
              },
            ],
          },
        ],
        workflows: [],
        secretRefs: [],
        metadata: {},
      },
      readiness: { ready: true, needs: [] },
      activeNav: "data",
      secrets: [],
    });

    globalThis.fetch = vi.fn(
      trackInflight(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const parsedUrl = new URL(rawUrl, "http://localhost");
        const m = /^\/api\/projects\/([^/]+)\/environments\/(preview|production)\/data\/(.*)$/.exec(parsedUrl.pathname);
        if (m) {
          const projectId = decodeURIComponent(m[1]!);
          const envName = m[2] as "preview" | "production";
          const subPath = m[3]!;

          if (subPath === "audit-log") {
            const ws = parsedUrl.searchParams.get("workspaceId");
            const rows = world.db
              .prepare(
                `SELECT * FROM data_browser_audit_log WHERE project_id = ? AND env_name = ? ${ws ? "AND workspace_id = ?" : ""} ORDER BY created_at DESC`,
              )
              .all(...(ws ? [projectId, envName, ws] : [projectId, envName])) as Array<Record<string, unknown>>;
            return new Response(
              JSON.stringify({
                ok: true,
                entries: rows.map((r) => ({
                  auditId: r.audit_id,
                  orgId: r.org_id,
                  projectId: r.project_id,
                  envName: r.env_name,
                  workspaceId: r.workspace_id,
                  tableName: r.table_name,
                  rowId: r.row_id,
                  operation: r.operation,
                  actor: r.actor,
                  beforeSnapshot: r.before_snapshot ? JSON.parse(String(r.before_snapshot)) : null,
                  afterSnapshot: r.after_snapshot ? JSON.parse(String(r.after_snapshot)) : null,
                  createdAt: r.created_at,
                })),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }

          const method = init?.method ?? "GET";
          const bodyText = typeof init?.body === "string" ? init.body : undefined;
          if (method !== "GET") writes.push({ method, body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {} });
          // The request studio-api's data browser forwarder builds (workspace into the signed query, signed).
          const workerRes = await handleDataBrowserRequest(
            await signedDataBrowserRequest({
              method,
              workerPathAndQuery: `/__px/data/${subPath}${parsedUrl.search}`,
              ...(bodyText ? { rawBody: bodyText } : {}),
              signingSecret: DATA_BROWSER_SECRET,
            }),
            {
              db: world.d1,
              pxEnv: envName,
              declaredEntities: ["invoices"],
              telemetrySecret: DATA_BROWSER_SECRET,
            },
          );
          if (!workerRes) {
            return new Response(JSON.stringify({ error: "not found" }), {
              status: 404,
            });
          }
          if ((method === "POST" || method === "PATCH" || method === "DELETE") && (workerRes.status === 200 || workerRes.status === 201)) {
            const payload = (await workerRes.json()) as Record<string, unknown>;
            const auditId = `dba_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            world.db
              .prepare(
                `INSERT INTO data_browser_audit_log (audit_id, org_id, project_id, env_name, workspace_id, table_name, row_id, operation, actor, before_snapshot, after_snapshot, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                auditId,
                "org_default",
                projectId,
                envName,
                String(payload.workspaceId),
                String(payload.tableName),
                String(payload.rowId),
                String(payload.operation),
                "user_owner",
                payload.beforeSnapshot ? JSON.stringify(payload.beforeSnapshot) : null,
                payload.afterSnapshot ? JSON.stringify(payload.afterSnapshot) : null,
                new Date().toISOString(),
              );
            return new Response(JSON.stringify({ ...payload, auditId }), {
              status: workerRes.status,
              headers: { "content-type": "application/json" },
            });
          }
          return workerRes;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    ) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("switches to Data Browser sub-tab, isolates rows by workspace selector, hides secret columns, enforces read-only in production, and commits confirmed preview entity writes with audit log (AC 4, AC 5)", async () => {
    // Story 10.8: the Data page opens on its first table's Records tab (the title keeps the story 6.1 wording).
    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId("records-tab")).toBeDefined();
      expect(screen.getByText("inv_A_01")).toBeDefined();
    });
    await settled();

    // workspace_A rows are shown and workspace_B rows are absent
    expect(screen.getByText("inv_A_02")).toBeDefined();
    expect(screen.queryByText("inv_B_01")).toBeNull();

    // Secret columns are absent; the header shows each column's type
    const grid = screen.getByRole("table", { name: "Records in invoices" });
    expect(within(grid).queryByText("secret_token")).toBeNull();
    expect(within(grid).queryByText("password_hash")).toBeNull();
    expect(
      within(grid)
        .getAllByRole("columnheader")
        .map((th) => th.textContent),
    ).toContain("amount, integer");

    // The workspace well (the URL's ws) to workspace_B -> only workspace_B's record
    act(() => useStudioStore.getState().setView({ browserWorkspace: "workspace_B" }));
    await waitFor(() => expect(screen.getByText("inv_B_01")).toBeDefined());
    expect(screen.queryByText("inv_A_01")).toBeNull();
    act(() => useStudioStore.getState().setView({ browserWorkspace: "workspace_A" }));
    await waitFor(() => expect(screen.getByText("inv_A_01")).toBeDefined());
    await settled();

    // Production -> the lock and its reason; Add record and the row actions are disabled with it
    act(() => useStudioStore.getState().setView({ environment: "production" }));
    await waitFor(() => expect(screen.getByTestId("records-tab").getAttribute("data-env")).toBe("production"));
    await waitFor(() => expect(screen.getByTestId("records-tab").textContent).toContain(RECORDS_COPY.lock.production));
    await settled();
    const addInProduction = screen.getByRole("button", { name: RECORDS_COPY.addRecord });
    expect(addInProduction.getAttribute("aria-disabled") === "true" || addInProduction.hasAttribute("disabled")).toBe(true);
    expect(screen.queryByTestId("records-editing-on")).toBeNull();

    // Back to preview -> editing is on
    act(() => useStudioStore.getState().setView({ environment: "preview" }));
    await screen.findByTestId("records-editing-on");
    await settled();

    // Edit inv_A_01 in a sheet; Save asks a confirm; only the changed field is sent
    fireEvent.click(screen.getByText("inv_A_01"));
    const amount = (await screen.findByTestId("record-field-amount")) as HTMLInputElement;
    fireEvent.change(amount, { target: { value: "275" } });
    fireEvent.click(screen.getByTestId("record-sheet-save"));
    fireEvent.click(await screen.findByRole("button", { name: RECORDS_COPY.confirm.editLabel }));

    await waitFor(() => {
      expect(screen.queryByTestId("record-sheet-save")).toBeNull();
      expect(screen.getByText("275")).toBeDefined();
    });
    const patches = writes.filter((w) => w.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]!.body.patch).toEqual({ amount: 275 });

    // The latest audit entry and the audit trail show the recorded update
    await waitFor(() => expect(screen.getByTestId("records-audit-latest").textContent).toContain("You changed inv_A_01 (amount)"));
    fireEvent.click(screen.getByTestId("records-audit-open"));
    const trail = await screen.findByTestId("records-audit-trail");
    await waitFor(() => {
      expect(trail.textContent).toContain("Changed");
      expect(trail.textContent).toContain("inv_A_01");
    });
  });
});
