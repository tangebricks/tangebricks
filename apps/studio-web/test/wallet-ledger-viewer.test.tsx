import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import type { D1Like, D1Result, D1Statement } from "@tangebricks/sdk";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedDataBrowserRequest } from "../../studio-api/src/telemetry-reads.ts";
import { handleDataBrowserRequest } from "../../../packages/deploy/src/worker/data-browser.ts";

/** Five days before now: inside the wallet ledger's 30-day window. */
const RECENT = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
/** The data routes take only the control-plane signature (story 1.4); the harness signs as Studio does. */
const DATA_BROWSER_SECRET = "studio_web_ledger_viewer_test_secret_0123456789";
import { DATA_COPY, RECORDS_COPY, WALLET_LEDGER_COPY } from "../src/copy/data.ts";
import { can } from "../src/data/permissions.ts";
import { formatCreditChange, formatCredits } from "../src/data/wallet-ledger.ts";
import { DataPage } from "../src/pages/data/index.tsx";
import { recordsLockReason } from "../src/pages/data/records-lock.ts";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";

function createTestD1(sqlite: DatabaseSync): D1Like {
  const inside = new WeakMap<object, { sql: string; params: SQLInputValue[] }>();
  const execute = ({ sql, params }: { sql: string; params: SQLInputValue[] }): D1Result => {
    const prepared = sqlite.prepare(sql);
    if (/^\s*(pragma|select|explain)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
      const rows = prepared.all(...params).map((r) => ({ ...r }));
      return { results: rows, success: true, meta: { changes: 0 } };
    }
    const res = prepared.run(...params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(res.changes),
        last_row_id: Number(res.lastInsertRowid ?? 0),
      } as D1Result["meta"],
    };
  };
  const statement = (sql: string, params: SQLInputValue[] = []): D1Statement => {
    const stmt: D1Statement = {
      bind: (...values) => statement(sql, values as SQLInputValue[]),
      async first<Row>() {
        const row = sqlite.prepare(sql).get(...params);
        return row ? ({ ...row } as Row) : null;
      },
      async run() {
        return execute({ sql, params });
      },
      async all<Row>() {
        const rows = sqlite
          .prepare(sql)
          .all(...params)
          .map((r) => ({ ...r }) as Row);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
    };
    inside.set(stmt, { sql, params });
    return stmt;
  };
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      return statements.map((s) => execute(inside.get(s)!));
    },
    async exec(sql) {
      sqlite.exec(sql);
    },
  };
}

describe("Story 6.2 — Studio Web Read-Only Credit Wallet & Usage Ledger Viewer", () => {
  let sqlite: DatabaseSync;
  let d1: D1Like;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    sqlite = new DatabaseSync(":memory:");
    d1 = createTestD1(sqlite);

    sqlite.exec(`
      CREATE TABLE credit_wallets (
        workspace_id TEXT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
        created_at TEXT NOT NULL
      );
      CREATE TABLE credit_ledger (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL,
        amount INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        reason TEXT NOT NULL,
        metadata TEXT,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE usage_rollups (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        metric_key TEXT NOT NULL,
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        total_quantity INTEGER NOT NULL
      );
    `);

    sqlite.prepare("INSERT INTO credit_wallets (workspace_id, balance, created_at) VALUES (?, ?, ?)").run("workspace_A", 650, "2026-04-19T10:00:00Z");
    sqlite.prepare("INSERT INTO credit_wallets (workspace_id, balance, created_at) VALUES (?, ?, ?)").run("workspace_B", 3000, "2026-04-19T11:00:00Z");

    sqlite
      .prepare(
        "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount, balance_after, reason, metadata, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "led_a_1",
        "workspace_A",
        "alice",
        "topup",
        1000,
        1000,
        "Initial credit grant",
        JSON.stringify({ orderId: "ord_a_1" }),
        "idem_a_1",
        "2026-04-19T10:01:00Z",
      );

    sqlite
      .prepare(
        "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount, balance_after, reason, metadata, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "led_a_2",
        "workspace_A",
        "alice",
        "deduction",
        -350,
        650,
        "Invoice Billing Flow execution",
        JSON.stringify({ runId: "run_inv_01", nodeId: "node-pick" }),
        "idem_a_2",
        // Story 10.11: five days ago, so the last 30 days hold this deduction only (-350) while the balance is 650.
        RECENT,
      );

    sqlite
      .prepare(
        "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount, balance_after, reason, metadata, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "led_b_1",
        "workspace_B",
        "bob",
        "topup",
        3000,
        3000,
        "Workspace B credit grant",
        JSON.stringify({ orderId: "ord_b_1" }),
        "idem_b_1",
        "2026-04-19T11:01:00Z",
      );

    sqlite
      .prepare("INSERT INTO usage_rollups (id, workspace_id, metric_key, period_start, period_end, total_quantity) VALUES (?, ?, ?, ?, ?, ?)")
      .run("ur_a_1", "workspace_A", "workflow_executions", "2026-04-01", "2026-04-30", 18);

    useStudioStore.getState().resetStore({
      user: { id: "u_alice", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_acme", name: "Acme", slug: "acme", role: "owner" }],
      activeOrgId: "org_acme",
      activeProjectId: "acme-saas",
      activeNav: "data",
      currentRevision: 2,
      catalog: DEFAULT_CATALOG,
      projectState: {
        project: "acme-saas",
        identity: "core-auth",
        bricks: [
          { id: "multi-workspace", config: {} },
          { id: "credit-wallet", config: { creditsPerUnit: 10, minOrderAmount: 100 } },
          { id: "dynamic-entities", config: {} },
        ],
        entities: [
          {
            name: "invoices",
            workspaceScoped: true,
            fields: [
              { name: "title", type: "text", required: true, maxLength: 160 },
              { name: "amount_cents", type: "number", required: true, min: 0 },
            ],
          },
        ],
        workflows: [
          {
            id: "wf-billing",
            name: "Invoice Billing Flow",
            nodes: [
              { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
              {
                id: "node-pick",
                type: "transform.pick",
                label: "Pick Invoice Title",
                data: { path: "title" },
              },
            ],
            edges: [
              {
                id: "edge-1",
                source: "node-trigger",
                target: "node-pick",
                sourceHandle: "out",
                targetHandle: "in",
              },
            ],
          },
        ],
        secretRefs: [],
        metadata: {},
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input.toString();
        const url = new URL(rawUrl, "http://localhost");
        const method = init?.method ?? "GET";

        if (url.pathname.includes("/runs/run_inv_01")) {
          return new Response(
            JSON.stringify({
              run: {
                runId: "run_inv_01",
                workflowId: "wf-billing",
                revision: 2,
                triggerType: "manual",
                workspaceId: "workspace_A",
                status: "succeeded",
                durationMs: 38,
                retries: 0,
                startedAt: "2026-04-19T10:05:00Z",
                endedAt: "2026-04-19T10:05:01Z",
                failedNodeId: null,
                stepCount: 2,
              },
              stepEvents: [
                {
                  runId: "run_inv_01",
                  workflowId: "wf-billing",
                  revision: 2,
                  nodeId: "node-pick",
                  status: "succeeded",
                  durationMs: 19,
                  retries: 0,
                  inputPreview: '{"title":"INV-A-1"}',
                  outputPreview: '{"title":"INV-A-1"}',
                  errorStack: null,
                  createdAt: "2026-04-19T10:05:00Z",
                },
              ],
              currentRevision: 2,
              historicalRevision: 2,
              isHistoricalRevision: false,
              historicalState: useStudioStore.getState().projectState,
              historicalWorkflow: useStudioStore.getState().projectState?.workflows[0] ?? null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        const envMatch = /^\/api\/projects\/[^/]+\/environments\/(preview|production)\/(?:data\/)?(workspaces|tables(?:\/[^/]+\/rows)?|ledger.*)$/.exec(
          url.pathname,
        );
        if (envMatch) {
          const envName = envMatch[1] as "preview" | "production";
          const restPath = envMatch[2]!;
          const bodyText = typeof init?.body === "string" ? init.body : undefined;
          // The request studio-api's data browser forwarder builds (workspace into the signed query, signed).
          const workerReq = await signedDataBrowserRequest({
            method,
            workerPathAndQuery: `/__px/data/${restPath}${url.search}`,
            ...(bodyText ? { rawBody: bodyText } : {}),
            signingSecret: DATA_BROWSER_SECRET,
          });
          const workerRes = await handleDataBrowserRequest(workerReq, {
            db: d1,
            pxEnv: envName,
            declaredEntities: ["invoices"],
            telemetrySecret: DATA_BROWSER_SECRET,
          });
          if (workerRes) return workerRes;
        }
        return new Response("Not Found", { status: 404 });
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    sqlite.close();
  });

  // Story 10.11: the page loads through react-query on a real data-browser handler; every wait has room under a loaded
  // machine (the full suite runs many workers), so the test never fails on timing alone.
  const WAIT = { timeout: 10_000 };

  function renderPage() {
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DataPage />
      </QueryClientProvider>,
    );
  }

  it("renders the wallet ledger under System ledgers, isolates workspace_A's balance and journal from workspace_B, shows the lock and its reason with no write control, and opens the run's replay from an entry's run link (AC 4, AC 5)", async () => {
    const user = userEvent.setup();
    // Story 10.7: the wallet ledger sits under "System ledgers" on the Data page. Story 10.11: its own page, read-only
    // with the lock and the reason, the journal in the ui Table, the run link to its replay URL.
    renderPage();
    fireEvent.click(screen.getByTestId("data-ledger-item-wallet-ledger"));

    const view = await screen.findByTestId("wallet-ledger-view", {}, WAIT);
    const journal = await screen.findByRole("table", { name: WALLET_LEDGER_COPY.journal }, WAIT);
    await within(journal).findByText("Invoice Billing Flow execution", {}, WAIT);

    // The lock and its reason; no write control anywhere on the page.
    expect(screen.getByTestId("wallet-ledger-lock").textContent).toContain(WALLET_LEDGER_COPY.lock);
    expect(view.getAttribute("data-read-only")).toBe("");
    for (const name of [/^add\b/i, /^edit\b/i, /^delete\b/i, /^save\b/i]) expect(within(view).queryByRole("button", { name })).toBeNull();

    expect(screen.getByTestId("wallet-ledger-balance-value").textContent).toBe("650");
    // The last 30 days: led_a_2 only (led_a_1's +1000 is from April), not the balance.
    expect(screen.getByTestId("wallet-ledger-net-change-value").textContent).toBe("-350");
    expect(screen.getByTestId("wallet-ledger-net-change").textContent).toContain(WALLET_LEDGER_COPY.entries(1));
    expect(screen.getByTestId("wallet-ledger-usage-workflow_executions").textContent).toContain("18");

    // Positive (+1000) and negative (-350) changes, and workspace_B isolation
    expect(screen.getByTestId("wallet-ledger-change-led_a_1").textContent).toBe("+1000");
    expect(screen.getByTestId("wallet-ledger-change-led_a_2").textContent).toBe("-350");
    expect(within(journal).queryByText("Workspace B credit grant")).toBeNull();

    // The workspace well (the URL's ws) to workspace_B -> 3000 and led_b_1 only
    expect(screen.getByTestId("wallet-ledger-workspace").getAttribute("data-workspace")).toBe("workspace_A");
    const pickWorkspace = async (name: string) => {
      const well = within(screen.getByTestId("wallet-ledger-workspace")).getByRole("combobox");
      act(() => well.focus());
      await user.keyboard("{ArrowDown}");
      await user.click(await screen.findByRole("option", { name }, WAIT));
    };
    await pickWorkspace("workspace_B");
    await waitFor(() => expect(useStudioStore.getState().view.browserWorkspace).toBe("workspace_B"), WAIT);
    await within(await screen.findByRole("table", { name: WALLET_LEDGER_COPY.journal }, WAIT)).findByText("Workspace B credit grant", {}, WAIT);
    expect(screen.queryByText("Initial credit grant")).toBeNull();
    expect(screen.getByTestId("wallet-ledger-balance-value").textContent).toBe("3000");

    // Back to workspace_A; led_a_2's run link is the replay's URL, and a click opens the replay on the entry's step.
    await pickWorkspace("workspace_A");
    const link = await screen.findByTestId("wallet-ledger-run-led_a_2", {}, WAIT);
    expect(link.getAttribute("href")).toBe("/p/acme-saas/workflows?run=run_inv_01");
    expect(screen.getByRole("link", { name: "Open the replay of run run_inv_01 at step node-pick" })).toBe(link);
    expect(screen.queryByTestId("wallet-ledger-run-led_a_1")).toBeNull();
    // Story 11.9: and its logs in Monitor: the Logs tab filtered to the run (Runs has no run filter).
    const logs = screen.getByRole("link", { name: "Open the logs of run run_inv_01 in Monitor" });
    expect(logs).toBe(screen.getByTestId("wallet-ledger-run-logs-led_a_2"));
    expect(logs.getAttribute("href")).toBe("/p/acme-saas/monitor?tab=logs&run=run_inv_01");
    expect(screen.queryByTestId("wallet-ledger-run-logs-led_a_1")).toBeNull();

    fireEvent.click(link);

    await waitFor(() => {
      const st = useStudioStore.getState();
      expect(st.activeNav).toBe("workflows");
      expect(st.view.replayRun).toBe("run_inv_01");
      expect(st.activeReplayRun?.run.runId).toBe("run_inv_01");
      expect(st.selection).toEqual({
        kind: "node",
        id: "node-pick",
        workflowId: "wf-billing",
      });
    }, WAIT);
  });

  it("story 2.5: reads credit-wallet's thousandths columns (migration 0004) and shows fractional credits exactly", async () => {
    // The real schema since 0004: balance_milli, amount_milli, balance_after_milli. The legacy case above stays.
    sqlite.exec(`
      DROP TABLE credit_wallets;
      DROP TABLE credit_ledger;
      CREATE TABLE credit_wallets (
        workspace_id TEXT PRIMARY KEY,
        balance_milli INTEGER NOT NULL DEFAULT 0 CHECK (balance_milli >= 0),
        created_at TEXT NOT NULL
      );
      CREATE TABLE credit_ledger (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL,
        amount_milli INTEGER NOT NULL,
        balance_after_milli INTEGER NOT NULL CHECK (balance_after_milli >= 0),
        reason TEXT NOT NULL,
        metadata TEXT,
        idempotency_key TEXT,
        transfer_code TEXT,
        created_at TEXT NOT NULL
      );
    `);
    sqlite.prepare("INSERT INTO credit_wallets (workspace_id, balance_milli, created_at) VALUES (?, ?, ?)").run("workspace_A", 12_145, "2026-04-19T10:00:00Z");
    sqlite.prepare("INSERT INTO credit_wallets (workspace_id, balance_milli, created_at) VALUES (?, ?, ?)").run("workspace_B", 7_000, "2026-04-19T11:00:00Z");
    const insert = sqlite.prepare(
      "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, metadata, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("led_m_1", "workspace_A", "alice", "topup", 12_345, 12_345, "Balance import", "{}", "import:x:workspace_A", "2026-04-19T10:01:00Z");
    insert.run("led_m_2", "workspace_A", "alice", "deduction", -200, 12_145, "email.send", "{}", "job-1", "2026-04-19T10:05:00Z");

    renderPage();
    fireEvent.click(screen.getByTestId("data-ledger-item-wallet-ledger"));
    await screen.findByTestId("wallet-ledger-change-led_m_2", {}, WAIT);
    expect(screen.getByTestId("wallet-ledger-balance-value").textContent).toBe("12.145");
    // Both entries are from April: nothing changed in the last 30 days, whatever the balance.
    expect(screen.getByTestId("wallet-ledger-net-change-value").textContent).toBe("0");
    expect(screen.getByTestId("wallet-ledger-net-change").textContent).toContain(WALLET_LEDGER_COPY.entries(0));
    expect(screen.getByTestId("wallet-ledger-change-led_m_1").textContent).toBe("+12.345");
    expect(screen.getByTestId("wallet-ledger-change-led_m_2").textContent).toBe("-0.2");
    expect(screen.getByTestId("wallet-ledger-balance-led_m_2").textContent).toBe("12.145");
    expect(screen.getByTestId("wallet-ledger-balance-led_m_1").textContent).toBe("12.345");
    // An entry with no run says so instead of linking.
    expect(screen.queryByTestId("wallet-ledger-run-led_m_2")).toBeNull();
  });

  it("story 10.11: shows the same read-only page in Production, with the lock and the reason", async () => {
    useStudioStore.setState((state) => ({ view: { ...state.view, environment: "production" } }));
    renderPage();
    fireEvent.click(screen.getByTestId("data-ledger-item-wallet-ledger"));
    await screen.findByTestId("wallet-ledger-change-led_a_2", {}, WAIT);
    const view = screen.getByTestId("wallet-ledger-view");
    expect(view.getAttribute("data-env")).toBe("production");
    expect(screen.getByTestId("wallet-ledger-lock").textContent).toContain(WALLET_LEDGER_COPY.lock);
    for (const name of [/^add\b/i, /^edit\b/i, /^delete\b/i, /^save\b/i]) expect(within(view).queryByRole("button", { name })).toBeNull();
    // The run link replays the run from Production.
    expect(screen.getByTestId("wallet-ledger-run-led_a_2").getAttribute("href")).toBe("/p/acme-saas/workflows?run=run_inv_01&env=production");
    // Story 11.9: its logs link opens Monitor in Production.
    expect(screen.getByTestId("wallet-ledger-run-logs-led_a_2").getAttribute("href")).toBe("/p/acme-saas/monitor?tab=logs&run=run_inv_01&env=production");
    // A click opens Monitor's Logs tab filtered to the run, in Production.
    fireEvent.click(screen.getByTestId("wallet-ledger-run-logs-led_a_2"));
    await waitFor(() => {
      const st = useStudioStore.getState();
      expect(st.activeNav).toBe("monitor");
      expect(st.view.environment).toBe("production");
      expect(st.view.monitorTab).toBe("logs");
      expect(st.view.monitorLogs).toMatchObject({ runId: "run_inv_01", workflowId: "" });
    }, WAIT);
  });

  it("story 10.11: a ledger read that fails shows one alert with a sentence, the code under Details, and Try again", async () => {
    const real = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
        if (url.pathname.endsWith("/ledger")) {
          return new Response(JSON.stringify({ error: { code: "FORBIDDEN", message: "nope" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
        }
        return real(input, init);
      }),
    );
    renderPage();
    fireEvent.click(screen.getByTestId("data-ledger-item-wallet-ledger"));
    const alert = await screen.findByRole("alert", {}, WAIT);
    expect(alert.textContent).toContain(WALLET_LEDGER_COPY.failed);
    expect(alert.textContent).toContain("Details");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeDefined();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    // The lock stays.
    expect(screen.getByTestId("wallet-ledger-lock")).toBeDefined();
  });

  it("story 10.11: a system ledger table opens read-only in every environment, with the ledger reason and no edit actions", async () => {
    useStudioStore.setState({ selection: { kind: "entity", id: "credit_ledger" } });
    renderPage();
    const records = await screen.findByTestId("records-tab", {}, WAIT);
    const grid = await screen.findByRole("table", { name: RECORDS_COPY.gridLabel("credit_ledger") }, WAIT);
    await within(grid).findByText("led_a_2", {}, WAIT);
    const reason = RECORDS_COPY.lock.ledger(DEFAULT_CATALOG["credit-wallet"]?.ui?.displayName ?? "credit-wallet");
    expect(records.textContent).toContain(reason);
    expect(within(records).queryByRole("button", { name: RECORDS_COPY.addRecord })).toBeNull();
    expect(within(records).queryByRole("button", { name: /More actions|actions for/i })).toBeNull();
    expect(screen.queryByTestId("records-audit")).toBeNull();
    expect(screen.queryByTestId("records-editing-on")).toBeNull();
    // A row opens nothing: no record sheet, no dialog.
    fireEvent.click(within(grid).getByText("led_a_2"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("record-sheet-save")).toBeNull();
  });
});

describe("Story 10.11: the system ledgers' lock and amounts", () => {
  it("puts a ledger's reason first, whatever the environment, the role or a replay", () => {
    const owner = can("edit_records", "owner");
    const viewer = can("edit_records", "viewer");
    const table = { category: "brick" as const, readOnly: true };
    const reason = RECORDS_COPY.lock.ledger("Credit wallet");
    for (const environment of ["preview", "production", "sandbox"] as const) {
      expect(recordsLockReason({ environment, edit: owner, canvas: null, table, brickName: "Credit wallet", ledger: true })).toBe(reason);
    }
    expect(recordsLockReason({ environment: "preview", edit: viewer, canvas: "replay", table, brickName: "Credit wallet", ledger: true })).toBe(reason);
    expect(recordsLockReason({ environment: "preview", edit: owner, canvas: null, table: null, ledger: true })).toBe(RECORDS_COPY.lock.ledger(null));
  });

  it("formats credits exactly from thousandths, with a sign on a change", () => {
    expect(formatCredits(12.145, 12_145)).toBe("12.145");
    expect(formatCredits(3, 3_000)).toBe("3");
    expect(formatCredits(7)).toBe("7");
    expect(formatCreditChange(-0.2, -200)).toBe("-0.2");
    expect(formatCreditChange(1, 1_000)).toBe("+1");
    expect(formatCreditChange(0, 0)).toBe("0");
    expect(DATA_COPY.ledgersGroup).toBe("System ledgers");
  });
});
