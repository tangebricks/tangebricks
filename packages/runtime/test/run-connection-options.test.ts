// Story 14.29: a run reads stored connections from the host's own table when it names one, only for the steps the host
// allows, and tells the host which values to redact. A deployed app names none of these, and its runs are as before.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like, Executor } from "@tangebricks/sdk";
import {
  RuntimeGraphWorkflow,
  executeWorkflowRun,
  buildRegistryFromCatalog,
  ensureConnectionsTable,
  resolveCaseAConnection,
  upsertSealedConnection,
} from "../src/index.ts";
import { resolveConnectionForOperation } from "../src/integration/auth.ts";

const db = (env as unknown as { DB: D1Like }).DB;
const CONN_KEY = "run-connection-options-conn-key-2026";
const graph = { nodes: [{ id: "t", type: "trigger.manual", data: {} }], edges: [] };
const seed = (envName = "preview", credentials: Record<string, unknown> = { apiKey: "value-of-the-host" }) =>
  upsertSealedConnection(db, { ref: "conn_run", app: "acme", workspaceId: "default", projectId: "p1", envName, authType: "apiKey", credentials }, CONN_KEY);

async function run(options: Partial<Parameters<RuntimeGraphWorkflow["start"]>[0]> = {}) {
  let answer: unknown;
  const executor: Executor = async (ctx) => {
    try {
      answer = ((await ctx.connection!("conn_run")) as { apiKey: string }).apiKey;
    } catch (error) {
      answer = String(error);
    }
    return {};
  };
  const wf = new RuntimeGraphWorkflow(buildRegistryFromCatalog(), new Map([["trigger.manual", executor]]));
  await wf.start({ graph, workspaceId: "ws_a", ...options, env: { PX_CONN_KEY: CONN_KEY, PX_PROJECT_ID: "p1", ...options.env } });
  return answer;
}

describe("the host's connection options on a run", () => {
  beforeEach(async () => {
    await ensureConnectionsTable(db);
    await db.prepare("DELETE FROM px_connections").run();
  });

  test("start passes connectionDb on; without it a deployed app reads its own env.DB, for every step", async () => {
    await seed();
    expect(await run()).toMatch(/was not provided/);
    expect(await run({ connectionDb: db })).toBe("value-of-the-host");
    expect(await run({ env: { DB: db } })).toBe("value-of-the-host");
  });

  test("with connectionSteps only a named step gets one", async () => {
    await seed();
    expect(await run({ connectionDb: db, connectionSteps: new Set(["t"]) })).toBe("value-of-the-host");
    expect(await run({ connectionDb: db, connectionSteps: new Set(["other"]) })).toMatch(/CONNECTION_NOT_CONFIRMED/);
    expect(await run({ env: { DB: db }, connectionSteps: new Set() })).toMatch(/CONNECTION_NOT_CONFIRMED/);
  });

  test("the host's environment wins over env.PX_ENV; the values read are added to the host's set", async () => {
    await seed("production");
    const trackedSecrets = new Set<string>();
    const host = { connectionDb: db, separateProduction: true, trackedSecrets, env: { PX_ENV: "production" } };
    expect(await run({ ...host, connectionEnvName: "preview" })).toMatch(/production only/);
    expect(trackedSecrets.size).toBe(0);
    expect(await run(host)).toBe("value-of-the-host");
    expect(trackedSecrets).toContain("value-of-the-host");
  });

  test("a run that waits for another run's token refresh redacts the new token too", async () => {
    await seed("preview", { accessToken: "old-token-0001", refreshToken: "refresh-token-0001", expiresAt: 1 });
    const oauthFetcher = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return Response.json({ access_token: "new-token-0002", expires_in: 3600 });
    };
    const sets = [new Set<string>(), new Set<string>()];
    const both = sets.map((trackedSecrets) =>
      resolveCaseAConnection("conn_run", { db, connKey: CONN_KEY, projectId: "p1", workspaceId: "ws_a", trackedSecrets, oauthFetcher }),
    );
    await Promise.all(both);
    for (const set of sets) expect(set).toContain("new-token-0002");
  });

  test("an app step whose named connection is production's does not take another account of the app", async () => {
    await seed("production");
    await upsertSealedConnection(
      db,
      {
        ref: "conn_other",
        app: "acme",
        workspaceId: "default",
        projectId: "p1",
        envName: "preview",
        authType: "apiKey",
        credentials: { apiKey: "other-account" },
      },
      CONN_KEY,
    );
    const lookIn = { db, connKey: CONN_KEY, projectId: "p1", workspaceId: "ws_a", envName: "preview", separateProduction: true };
    const ctx = { data: { connectionRef: "conn_run" }, inputs: {}, connection: (name: string) => resolveCaseAConnection(name, lookIn) };
    const manifest = { app: "acme", auth: { type: "apiKey" } };
    await expect(resolveConnectionForOperation(ctx as never, manifest as never, new Set())).rejects.toThrow(/production only/);
  });

  test("a test run does not count an app step that was refused a connection as sent, and says what to do", async () => {
    const refusing: Executor = async (ctx) => {
      await ctx.connection!("conn_run");
      return {};
    };
    const type = "int:acme.send";
    const registry = new Map<string, unknown>(buildRegistryFromCatalog());
    registry.set(type, { type, inputs: [{ id: "in", dataType: "any" }], outputs: [], executor: type, configSchema: z.any() });
    const res = await executeWorkflowRun(
      {
        workspaceId: "ws_a",
        workflowId: "wf",
        revision: 1,
        graph: {
          nodes: [
            { id: "t", type: "trigger.manual", data: {} },
            { id: "send", type, data: {} },
          ],
          edges: [{ id: "e", source: "t", target: "send" }],
        },
      } as never,
      {
        registry: registry as never,
        executors: new Map<string, Executor>([
          ["trigger.manual", async () => ({ out: {} })],
          [type, refusing],
        ]),
        db,
        testMode: true,
        connectionSteps: new Set(),
      },
    );
    expect(res.failed.send).toMatch(/CONNECTION_NOT_CONFIRMED/);
    expect(res.sentForReal).toEqual([]);
    expect(res.stepErrors!.send!.whatToDo).toMatch(/lists the steps/);
  });
});
