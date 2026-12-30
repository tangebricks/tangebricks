// Story 14.33: a step that names a connection uses that one or fails, saying which is missing, before anything is sent. A
// step that names none uses the app's connection, as before. The same for Test Step, a run and a deployed app (env.DB).
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import {
  buildExecutorsFromCatalog,
  buildRegistryFromCatalog,
  ensureConnectionsTable,
  rehearseStep,
  resolveCaseAConnection,
  runGraph,
  upsertSealedConnection,
} from "../src/index.ts";
import { sealWorkspaceCredentialsWithAad } from "../src/connections.ts";

const db = (env as unknown as { DB: D1Like }).DB;
const CONN_KEY = "named-connection-conn-key-2026";
const WS = "ws_a";

const operation = (operationId: string, extra: Record<string, unknown> = {}) => ({
  operationId,
  label: operationId,
  method: "POST",
  path: "/send",
  params: [{ name: "connection_note", in: "query", required: false, schema: { type: "string" } }],
  sideEffects: true,
  ...extra,
});
const catalog = {
  schemaVersion: 1,
  bricks: {},
  nodePacks: {},
  integrations: {
    acme: {
      id: "acme",
      dir: "integrations/acme",
      manifest: {
        id: "acme",
        app: "acme",
        version: "1.0.0",
        specHash: "sha256:test",
        ui: { displayName: "Acme", description: "Test app" },
        auth: { type: "apiKey", headerName: "X-Key" },
        baseUrl: "https://api.acme.com",
        allowedHosts: ["api.acme.com"],
        operations: [
          operation("send"),
          // Some providers have a parameter of their own called `connection` (which login database to use, say).
          operation("create_user", { params: [{ name: "connection", in: "query", required: true, schema: { type: "string" } }] }),
        ],
      },
    },
  },
} as never;
const registry = buildRegistryFromCatalog(catalog);

interface Sent {
  key: string | null;
  url: string;
}
let sent: Sent[] = [];
const executors = buildExecutorsFromCatalog(catalog, {
  integration: {
    fetcher: async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ key: new Headers(init?.headers).get("x-key"), url: String(input instanceof Request ? input.url : input) });
      return Response.json({ ok: true });
    },
    resolveHost: async () => ["93.184.216.34"],
  },
} as never);

type Data = Record<string, unknown>;
interface Case {
  type?: string;
  payload?: Data;
  connections?: Record<string, Data>;
}

/** One step, run three ways: a deployed app's run, a run with the host's own table, and Test Step. Each answers its error or null. */
const WAYS = {
  "a deployed app's run": (data: Data, c: Case = {}) => graphRun(data, c, { env: { DB: db, PX_CONN_KEY: CONN_KEY, PX_PROJECT_ID: "p1" } }),
  "a run in Studio": (data: Data, c: Case = {}) => graphRun(data, c, { connectionDb: db, env: { PX_CONN_KEY: CONN_KEY, PX_PROJECT_ID: "p1" } }),
  "Test Step": async (data: Data, c: Case = {}) => {
    const res = await rehearseStep(
      { workspaceId: WS, nodeId: "n_send", nodeType: c.type ?? "int:acme.send", config: data, input: c.payload ?? {}, payload: c.payload ?? {} } as never,
      {
        registry,
        executors,
        connectionDb: db,
        env: { PX_CONN_KEY: CONN_KEY, PX_PROJECT_ID: "p1" },
        ...(c.connections ? { connections: c.connections } : {}),
      } as never,
    );
    return res.ok ? null : (res.error?.message ?? "failed");
  },
};

async function graphRun(data: Data, c: Case, options: Record<string, unknown>): Promise<string | null> {
  const res = await runGraph(
    {
      nodes: [
        { id: "trig", type: "trigger.manual", data: {} },
        { id: "n_send", type: c.type ?? "int:acme.send", data },
      ],
      edges: [{ id: "e1", source: "trig", target: "n_send" }],
    },
    registry,
    executors,
    { workspaceId: WS, runId: "run_named", payload: c.payload ?? {}, ...(c.connections ? { connections: c.connections } : {}), ...options } as never,
  );
  return res.failed.n_send ?? null;
}

const save = (ref: string, apiKey: string, more: { app?: string; workspaceId?: string; projectId?: string } = {}) =>
  upsertSealedConnection(
    db,
    {
      ref,
      app: more.app ?? "acme",
      workspaceId: more.workspaceId ?? "default",
      projectId: more.projectId ?? "p1",
      authType: "apiKey",
      credentials: { apiKey },
    },
    CONN_KEY,
  );

beforeEach(async () => {
  sent = [];
  await ensureConnectionsTable(db);
  await db.prepare("DELETE FROM px_connections").run();
  await save("sec_other", "key-of-the-other-account");
});

describe.each(Object.entries(WAYS))("%s", (_way, step) => {
  test.each<[string, Data]>([
    ["by ref", { connectionRef: "sec_gone" }],
    ["under `connection`", { connection: "sec_gone" }],
    ["with the project: prefix", { connectionRef: "project:sec_gone" }],
    ["as a reference", { connectionRef: { scope: "project", ref: "sec_gone" } }],
    ["as a reference with its app", { connectionRef: { ref: "sec_gone", app: "acme" } }],
    ["as an object with a name", { connectionRef: { name: "sec_gone" } }],
    ["as an object with an id and a name", { connectionRef: { id: "sec_gone", name: "Sales" } }],
  ])("a missing connection named %s fails with its name, and nothing is sent", async (_how, data) => {
    const error = await step(data);
    expect(error).toMatch(/INTEGRATION_CONNECTION_MISSING/);
    expect(error).toContain("sec_gone");
    expect(error).toContain("n_send");
    expect(sent).toEqual([]);
  });

  test("the named connection is used when it exists, whichever was saved last", async () => {
    await save("sec_mine", "key-of-my-account");
    await save("sec_other", "key-of-the-other-account");
    for (const data of [{ connectionRef: "sec_mine" }, { connectionRef: { scope: "project", ref: "sec_mine", app: "acme" } }, { connection: "sec_mine" }]) {
      expect(await step(data)).toBeNull();
    }
    expect(sent.map((s) => s.key)).toEqual(["key-of-my-account", "key-of-my-account", "key-of-my-account"]);
  });

  test("a step that names none, or only the app, uses the app's connection as before", async () => {
    for (const data of [
      {},
      { connectionRef: "" },
      { connectionRef: null },
      { connectionRef: "acme" },
      { connectionRef: " Acme " },
      { connectionRef: { app: "acme" } },
    ]) {
      expect(await step(data), JSON.stringify(data)).toBeNull();
    }
    expect(new Set(sent.map((s) => s.key))).toEqual(new Set(["key-of-the-other-account"]));
    expect(sent).toHaveLength(6);
  });

  test("a name that comes out empty fails instead of meaning the app's connection", async () => {
    const payload = { blank: "", none: null, bare: {}, half: { ref: "" } };
    const names = ["{{trigger.output.account}}", "{{trigger.output.a}}{{trigger.output.b}}", "{{trigger.output.blank}}", "{{trigger.output.none}}"];
    const values = [...names, ...names.flatMap((n) => [{ ref: n }, { id: n }, { name: n, app: "acme" }]), "{{trigger.output.bare}}", "{{trigger.output.half}}"];
    for (const value of values) {
      for (const field of ["connectionRef", "connection"]) {
        expect(await step({ [field]: value }, { payload }), JSON.stringify({ [field]: value })).toMatch(/INTEGRATION_CONNECTION_MISSING.*empty/);
      }
    }
    expect(sent).toEqual([]);
  });

  test("a name in a form that can't be read fails too", async () => {
    for (const connectionRef of [["sec_x"], true, { ref: ["sec_x"] }, { ref: true }, { ref: { id: "sec_x" } }, { connection: "sec_x" }]) {
      expect(await step({ connectionRef }), JSON.stringify(connectionRef)).toMatch(/INTEGRATION_CONNECTION_MISSING/);
    }
    expect(sent).toEqual([]);
  });

  test("a connection saved under the app's name in other letters is that one, also when it can't be opened", async () => {
    await save("Acme", "key-saved-as-Acme");
    await save("acme", "key-saved-as-acme");
    expect(await step({ connectionRef: "Acme" })).toBeNull();
    expect(await step({ connectionRef: "project:acme" })).toBeNull();
    expect(sent.map((s) => s.key)).toEqual(["key-saved-as-Acme", "key-saved-as-acme"]);
    await db.prepare("UPDATE px_connections SET ciphertext_b64 = 'AAAA' WHERE ref = 'Acme'").run();
    expect(await step({ connectionRef: "Acme" })).toMatch(/INTEGRATION_CONNECTION_MISSING/);
    expect(sent).toHaveLength(2);
  });

  test("an id counts, whatever the name beside it says", async () => {
    await save("sec_mine", "key-of-my-account");
    await save("sec_other", "key-of-the-other-account");
    expect(await step({ connectionRef: { id: "sec_mine", name: "Acme" } })).toBeNull();
    expect(sent.map((s) => s.key)).toEqual(["key-of-my-account"]);
    expect(await step({ connectionRef: { id: "sec_gone", name: "Acme" } })).toContain("sec_gone");
    expect(await step({ connectionRef: { id: "sec_gone", name: "sec_other" } })).toContain("sec_gone");
    expect(sent).toHaveLength(1);
    await save("acme", "key-saved-as-acme");
    expect(await step({ connectionRef: { id: "acme", name: "Sales" } })).toBeNull();
    // The app's name in other letters: the one saved as the app before the one saved last.
    await save("sec_last", "key-saved-last");
    for (const connectionRef of ["Acme", "project:Acme"]) expect(await step({ connectionRef })).toBeNull();
    expect(sent.slice(1).map((s) => s.key)).toEqual(["key-saved-as-acme", "key-saved-as-acme", "key-saved-as-acme"]);
  });

  test("a connection of another project or workspace is missing, not replaced", async () => {
    await save("sec_theirs", "key-of-another-workspace", { workspaceId: "ws_b" });
    await save("sec_far", "key-of-another-project", { projectId: "p2" });
    expect(await step({ connectionRef: "sec_theirs" })).toMatch(/INTEGRATION_CONNECTION_MISSING.*sec_theirs/);
    expect(await step({ connectionRef: "sec_far" })).toMatch(/INTEGRATION_CONNECTION_MISSING.*sec_far/);
    expect(sent).toEqual([]);
  });

  test("a named connection that can't be opened is not replaced by another account", async () => {
    await save("sec_mine", "key-of-my-account");
    await db.prepare("UPDATE px_connections SET ciphertext_b64 = 'AAAA' WHERE ref = 'sec_mine'").run();
    expect(await step({ connectionRef: "sec_mine" })).toContain("sec_mine");
    expect(sent).toEqual([]);
  });

  test("data that reaches the step does not change the connection its settings name", async () => {
    await save("sec_mine", "key-of-my-account");
    expect(await step({ connectionRef: "sec_mine" }, { payload: { connectionRef: "sec_other", connection: "sec_other" } })).toBeNull();
    expect(sent.map((s) => s.key)).toEqual(["key-of-my-account"]);
  });

  test("data that reaches a step names no connection for it when its settings name none", async () => {
    await save("sec_mine", "key-of-my-account");
    await save("sec_other", "key-of-the-other-account");
    await db.prepare("UPDATE px_connections SET updated_at = '2099-01-01' WHERE ref = 'sec_other'").run();
    const names: unknown[] = ["sec_mine", "project:sec_mine", { ref: "sec_mine" }, { scope: "workspace", app: "acme" }, { app: "another" }];
    const payloads = names.flatMap((name) => [{ connectionRef: name }, { connection: name }, { in: { connectionRef: name } }]);
    for (const payload of payloads) {
      for (const data of [{}, { connectionRef: "acme" }]) expect(await step(data, { payload }), JSON.stringify(payload)).toBeNull();
    }
    // An operation's own parameter of that name is a value for the operation only.
    expect(await step({}, { type: "int:acme.create_user", payload: { connection: "sec_mine" } })).toBeNull();
    expect(new Set(sent.map((s) => s.key))).toEqual(new Set(["key-of-the-other-account"]));
    // The step's settings can still take the name from the data, by an expression.
    expect(await step({ connectionRef: "{{trigger.output.account}}" }, { payload: { account: "sec_mine" } })).toBeNull();
    expect(sent.at(-1)!.key).toBe("key-of-my-account");
  });

  test("an operation's own parameter called `connection` is no connection name", async () => {
    expect(await step({ connection: "Username-Password" }, { type: "int:acme.create_user" })).toBeNull();
    expect(sent[0]!.key).toBe("key-of-the-other-account");
    expect(sent[0]!.url).toContain("connection=Username-Password");
  });

  test("a workspace's connection: missing says so; a name it does not have is missing too", async () => {
    await db.prepare("DROP TABLE IF EXISTS int_connections").run();
    await db
      .prepare(
        "CREATE TABLE int_connections (id TEXT, workspace_id TEXT, provider TEXT, external_account_id TEXT, account_label TEXT, sealed_credentials TEXT, scopes TEXT, status TEXT, expires_at INTEGER, refresh_lock_until INTEGER, created_at TEXT, updated_at TEXT)",
      )
      .run();
    expect(await step({ connectionRef: { scope: "workspace", app: "acme" } })).toMatch(/WORKSPACE_CONNECTION_NOT_FOUND/);
    await db
      .prepare("INSERT INTO int_connections VALUES ('ic_1', ?, 'acme', 'acct_1', 'Sales', ?, '[]', 'connected', NULL, NULL, '', '')")
      .bind(WS, await sealWorkspaceCredentialsWithAad({ apiKey: "key-of-the-workspace" }, WS, CONN_KEY))
      .run();
    expect(await step({ connectionRef: { scope: "workspace", app: "acme", ref: "acct_2" } })).toMatch(/WORKSPACE_CONNECTION_NOT_FOUND.*acct_2/);
    expect(sent).toEqual([]);
    for (const ref of [undefined, "ic_1", "acct_1", "Sales", "acme"]) {
      expect(await step({ connectionRef: { scope: "workspace", app: "acme", ...(ref ? { ref } : {}) } })).toBeNull();
    }
    expect(new Set(sent.map((s) => s.key))).toEqual(new Set(["key-of-the-workspace"]));
  });

  test("connections the host hands in follow the same rule", async () => {
    const connections = { acme: { app: "acme", apiKey: "key-handed-in" }, sec_mine: { app: "acme", apiKey: "mine-handed-in" } };
    expect(await step({ connectionRef: "sec_gone" }, { connections })).toContain("sec_gone");
    expect(await step({ connectionRef: "__proto__" }, { connections })).toContain("INTEGRATION_CONNECTION_MISSING");
    expect(sent).toEqual([]);
    expect(await step({ connectionRef: "sec_mine" }, { connections })).toBeNull();
    expect(await step({}, { connections })).toBeNull();
    expect(await step({ connectionRef: "project:sec_mine" }, { connections })).toBeNull();
    expect(sent.map((s) => s.key)).toEqual(["mine-handed-in", "key-handed-in", "mine-handed-in"]);
    // The workspace's connection is asked for: never a project's of that name.
    expect(await step({ connectionRef: { scope: "workspace", app: "acme", ref: "sec_mine" } }, { connections })).toMatch(/WORKSPACE_CONNECTION_NOT_FOUND/);
    const ofWorkspace = { ...connections, [`workspace:${WS}:acme`]: { app: "acme", id: "acct_1", apiKey: "workspace-handed-in" } };
    expect(await step({ connectionRef: { scope: "workspace", app: "acme", ref: "acct_1" } }, { connections: ofWorkspace })).toBeNull();
    expect(sent.at(-1)!.key).toBe("workspace-handed-in");
  });
});

test("a platform binding is no connection, and a name with project: is the app's when no app is known", async () => {
  expect(await WAYS["a deployed app's run"]({ connectionRef: "DB" })).toMatch(/INTEGRATION_CONNECTION_MISSING.*"DB"/);
  expect(sent).toEqual([]);
  const found = await resolveCaseAConnection("project:acme", { db, connKey: CONN_KEY, projectId: "p1", workspaceId: WS });
  expect(found.ref).toBe("sec_other");
});

test("Test Step says where to add the missing connection", async () => {
  const res = await rehearseStep(
    { workspaceId: WS, nodeId: "n_send", nodeType: "int:acme.send", config: { connectionRef: "sec_gone" }, input: {} } as never,
    { registry, executors, connectionDb: db, env: { PX_CONN_KEY: CONN_KEY } } as never,
  );
  expect(res.error?.field).toBe("connectionRef");
  expect(res.error?.whatToDo).toMatch(/Connections/);
});

test("an OAuth client the host can't open is what the step says, and no other account of the app stands in", async () => {
  await save("acme_other", "key_other");
  await upsertSealedConnection(
    db,
    {
      ref: "acme",
      app: "acme",
      projectId: "p1",
      authType: "oauth2",
      expiresAt: 1000,
      credentials: { accessToken: "old_access", refreshToken: "old_refresh", oauthClientId: "client-1" },
    },
    CONN_KEY,
  );
  const oauthClients = async () => {
    throw new Error("OAUTH_CLIENT_UNREADABLE: save it again");
  };
  const options = { connectionDb: db, env: { PX_CONN_KEY: CONN_KEY, PX_PROJECT_ID: "p1" }, oauthClients };
  for (const connectionRef of ["acme", "Acme"]) expect(await graphRun({ connectionRef }, {}, options)).toMatch(/OAUTH_CLIENT_UNREADABLE/);
  expect(sent).toEqual([]);
});
