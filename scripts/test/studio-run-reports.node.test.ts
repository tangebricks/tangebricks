import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { createStudioApiApp } from "../../apps/studio-api/src/index.ts";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { deriveWorkerAccessKey } from "../../apps/studio-api/src/deploy-client.ts";
import { secretValueHashes } from "../../apps/studio-api/src/deploy-secrets.ts";
import { TELEMETRY_SIGNATURE_HEADER, checkControlPlaneSignature, deriveProjectSecret, signTelemetryWebhook } from "../../packages/telemetry/src/index.ts";
import { createNodeStudioEnv } from "../lib/studio-node-env.ts";

// Story 14.37: an app's run reports are accepted for the project it was deployed from. Studio runs in-process under Node on
// the real HTTP client, so the secrets are the ones a deploy really binds; Cloudflare is the fake (no network).

const TOKEN = "cfut_R1437RunReportsTokenhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ROOT = "run-reports-root-0123456789abcdef";
const APP_SECRETS = ["PX_TELEMETRY_WEBHOOK_SECRET", "PX_TELEMETRY_SECRET", "POC_ACCESS_KEY"] as const;
type AppSecrets = Record<(typeof APP_SECRETS)[number], string>;

function openStudio() {
  const fake = createFakeCloudflare({
    token: TOKEN,
    accountId: ACCOUNT,
    tokenGroups: ["Account Settings Read", "Workers Scripts Write", "D1 Write", "Queues Write"],
  });
  const deploy = {
    fetch: fake.fetch,
    workerFetch: fake.fetch,
    sleep: async () => {},
    bundle: async () => ({ code: "export class GraphRunner {}\nexport default {};" }),
  };
  const app = createStudioApiApp({ deploy });
  const studio = createNodeStudioEnv({ rootSecret: ROOT });
  const send = async (method: string, path: string, body: string | undefined, headers: Record<string, string>) => {
    const res = await app.fetch(
      new Request(`https://studio.local${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(body !== undefined ? { body } : {}),
      }),
      studio.env,
    );
    const text = await res.text();
    return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, unknown> };
  };
  let people = 0;
  /** A person with an organization of their own. */
  const owner = async () => {
    const n = ++people;
    const signUp = await send("POST", "/api/auth/signup", JSON.stringify({ email: `p${n}@reports.test`, password: "Password12345!", name: `P${n}` }), {});
    const session = String(signUp.body.token);
    const orgId = String(
      (await send("POST", "/api/orgs", JSON.stringify({ name: `Org ${n}`, slug: `reports-${n}` }), { authorization: `Bearer ${session}` })).body.id,
    );
    const call = (method: string, path: string, body?: unknown) =>
      send(method, path, body === undefined ? undefined : JSON.stringify(body), { authorization: `Bearer ${session}`, "x-org-id": orgId });
    const ok = async (method: string, path: string, body?: unknown) => {
      const res = await call(method, path, body);
      expect(res.status, `${method} ${path}: ${res.text.slice(0, 400)}`).toBeLessThan(300);
      return res;
    };
    return {
      orgId,
      call,
      ok,
      create: (project: string) => ok("POST", `/api/orgs/${orgId}/projects`, { project }),
      connect: (project: string) =>
        ok("POST", `/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: TOKEN, accountId: ACCOUNT, projectId: project }),
      edit: (project: string) =>
        ok("POST", `/api/projects/${project}/ops`, {
          summary: "an app with a sign-in",
          ops: [
            { opId: "op_ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
            { opId: "op_auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
            { opId: "op_id", type: "set_identity", identity: "core-auth" },
          ],
        }),
      deploy: (project: string, envName = "preview") => ok("POST", `/api/projects/${project}/environments/${envName}/deploy`, {}),
      remove: (project: string) => ok("DELETE", `/api/projects/${project}`, { confirmProject: project }),
    };
  };
  /** The secrets the deployed app holds, as its own code reads them. */
  const secretsOf = (project: string, envName = "preview") =>
    Object.fromEntries(APP_SECRETS.map((name) => [name, fake.secretOf(`px-${project}-${envName}`, name)!])) as AppSecrets;
  /** The report an app sends to Studio, signed with `secret`. */
  const report = async (project: string, runId: string, secret: string) => {
    const at = new Date().toISOString();
    const body = JSON.stringify({
      project,
      events: [
        {
          eventId: `${runId}:n:succeeded:1`,
          runId,
          workflowId: "wf",
          revision: 1,
          workspaceId: "ws_report",
          nodeId: "n",
          status: "succeeded",
          durationMs: 1,
          retries: 0,
          inputPreview: "{}",
          outputPreview: "{}",
          errorStack: null,
          createdAt: at,
        },
      ],
      logs: [],
    });
    return send("POST", `/api/projects/${project}/telemetry/webhook`, body, { [TELEMETRY_SIGNATURE_HEADER]: await signTelemetryWebhook(body, secret) });
  };
  const stored = async (project: string) =>
    (
      (await studio.env.STUDIO_DB.prepare("SELECT run_id FROM px_step_events WHERE project_id = ? ORDER BY run_id").bind(project).all<{ run_id: string }>())
        .results ?? []
    ).map((r) => r.run_id);
  /**
   * The project as the Studio before the upgrade left it: no id in its row, and in each environment named an app holding (and a
   * record saying that it holds) the secrets made from the project's name.
   */
  const asBeforeUpgrade = async (project: string, envNames: string[]) => {
    const db = studio.env.STUDIO_DB;
    await db.prepare("UPDATE projects SET unique_id = NULL WHERE project_id = ?").bind(project).run();
    for (const envName of envNames) {
      const old: AppSecrets = {
        PX_TELEMETRY_WEBHOOK_SECRET: await deriveProjectSecret(ROOT, project, "telemetry-webhook"),
        PX_TELEMETRY_SECRET: await deriveProjectSecret(ROOT, project, "control-plane"),
        POC_ACCESS_KEY: await deriveWorkerAccessKey(ROOT, project, envName),
      };
      for (const [name, text] of Object.entries(old)) {
        const put = await fake.fetch(
          new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/px-${project}-${envName}/secrets`, {
            method: "PUT",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify({ name, text, type: "secret_text" }),
          }),
        );
        expect(put.status).toBe(200);
      }
      const where = "WHERE project_id = ? AND env_name = ?";
      const row = await db
        .prepare(`SELECT deployed_state_json FROM project_environments ${where}`)
        .bind(project, envName)
        .first<{ deployed_state_json: string }>();
      const state = JSON.parse(row!.deployed_state_json) as { secretHashes: Record<string, string> };
      const secretHashes = { ...state.secretHashes, ...(await secretValueHashes(ROOT, project, envName, old)) };
      expect(Object.keys(secretHashes).sort()).toEqual(Object.keys(state.secretHashes).sort());
      await db
        .prepare(`UPDATE project_environments SET deployed_state_json = ? ${where}`)
        .bind(JSON.stringify({ ...state, secretHashes }), project, envName)
        .run();
    }
  };
  const nameSecret = (project: string) => deriveProjectSecret(ROOT, project, "telemetry-webhook");
  return { fake, studio, send, owner, secretsOf, report, stored, asBeforeUpgrade, nameSecret };
}

describe("run reports belong to the project an app was deployed from", () => {
  test("a later project of the same name takes no report of the earlier project's app", { timeout: 60_000 }, async () => {
    const s = openStudio();
    try {
      const first = await s.owner();
      await first.create("acme");
      await first.connect("acme");
      await first.edit("acme");
      await first.deploy("acme");
      const earlier = s.secretsOf("acme");
      const own = await s.report("acme", "run_a", earlier.PX_TELEMETRY_WEBHOOK_SECRET);
      expect(own.status, own.text).toBe(200);
      expect(await s.stored("acme")).toEqual(["run_a"]);
      await first.remove("acme");
      expect((await s.report("acme", "run_gone", earlier.PX_TELEMETRY_WEBHOOK_SECRET)).status).toBe(401);

      const second = await s.owner();
      await second.create("acme");
      expect((await s.report("acme", "run_b", earlier.PX_TELEMETRY_WEBHOOK_SECRET)).status).toBe(401);
      expect(await s.stored("acme")).toEqual([]);

      await second.connect("acme");
      await second.edit("acme");
      await second.deploy("acme");
      const later = s.secretsOf("acme");
      for (const name of APP_SECRETS) expect(later[name], name).not.toBe(earlier[name]);
      expect((await s.report("acme", "run_c", earlier.PX_TELEMETRY_WEBHOOK_SECRET)).status).toBe(401);
      expect((await s.report("acme", "run_d", later.PX_TELEMETRY_WEBHOOK_SECRET)).status).toBe(200);
      expect(await s.stored("acme")).toEqual(["run_d"]);
    } finally {
      s.studio.close();
    }
  });

  test("an app deployed before the upgrade reports until its environment is deployed again", { timeout: 60_000 }, async () => {
    const s = openStudio();
    try {
      const own = await s.owner();
      await own.create("shop");
      await own.connect("shop");
      await own.edit("shop");
      const v1 = await own.deploy("shop");
      await own.ok("POST", "/api/projects/shop/environments/production/promote", {});
      await s.asBeforeUpgrade("shop", ["preview", "production"]);
      const old = await s.nameSecret("shop");
      expect(s.secretsOf("shop").PX_TELEMETRY_WEBHOOK_SECRET).toBe(old);

      expect((await s.report("shop", "run_1", old)).status).toBe(200);
      await own.ok("PATCH", "/api/projects/shop", { displayName: "The shop" });
      expect((await s.report("shop", "run_2", old)).status).toBe(200);

      // Nothing changed in the app: the deploy still gives it the project's own secrets. Production still holds the old one.
      await own.deploy("shop");
      const preview = s.secretsOf("shop");
      for (const name of APP_SECRETS)
        expect(preview[name], name).not.toBe(name === "POC_ACCESS_KEY" ? await deriveWorkerAccessKey(ROOT, "shop", "preview") : old);
      expect((await s.report("shop", "run_3", preview.PX_TELEMETRY_WEBHOOK_SECRET)).status).toBe(200);
      expect((await s.report("shop", "run_4", old)).status).toBe(200);
      await own.ok("POST", "/api/projects/shop/environments/production/promote", {});
      expect(s.secretsOf("shop", "production").PX_TELEMETRY_WEBHOOK_SECRET).toBe(preview.PX_TELEMETRY_WEBHOOK_SECRET);
      expect((await s.report("shop", "run_5", old)).status).toBe(401);
      expect((await s.report("shop", "run_6", preview.PX_TELEMETRY_WEBHOOK_SECRET)).status).toBe(200);

      // A rollback to a deployment made before the upgrade does not bring the old secret back.
      await own.ok("POST", "/api/projects/shop/environments/preview/rollback", { targetDeploymentId: v1.body.deployId, confirmDestructive: true });
      expect(s.secretsOf("shop")).toEqual(preview);
      expect((await s.report("shop", "run_7", old)).status).toBe(401);
      expect(await s.stored("shop")).toEqual(["run_1", "run_2", "run_3", "run_4", "run_6"]);
    } finally {
      s.studio.close();
    }
  });

  test("the secret made from a name is taken only from a project whose own app was deployed with it", { timeout: 60_000 }, async () => {
    const s = openStudio();
    try {
      const own = await s.owner();
      for (const project of ["never-deployed", "made-later"]) await own.create(project);
      await own.connect("made-later");
      await own.edit("made-later");
      await own.deploy("made-later");
      // Made before the upgrade under a name an earlier project had, and never deployed by this one.
      await s.asBeforeUpgrade("never-deployed", []);
      for (const project of ["never-deployed", "made-later", "nobodys"])
        expect((await s.report(project, "run_x", await s.nameSecret(project))).status, project).toBe(401);

      // A project made after the upgrade: not even when its record names the old secret.
      const id = await s.studio.env.STUDIO_DB.prepare("SELECT unique_id FROM projects WHERE project_id = 'made-later'").first<{ unique_id: string }>();
      expect(id!.unique_id).toMatch(/^[0-9a-f]{32}$/);
      await s.asBeforeUpgrade("made-later", ["preview"]);
      await s.studio.env.STUDIO_DB.prepare("UPDATE projects SET unique_id = ? WHERE project_id = 'made-later'").bind(id!.unique_id).run();
      expect((await s.report("made-later", "run_y", await s.nameSecret("made-later"))).status).toBe(401);
      expect(await s.stored("made-later")).toEqual([]);
    } finally {
      s.studio.close();
    }
  });

  test("Studio's pull of an app's runs is signed with the secret that app holds, before and after its next deploy", { timeout: 60_000 }, async () => {
    const s = openStudio();
    const realFetch = globalThis.fetch;
    const answers: number[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const refused = await checkControlPlaneSignature(request, { secret: s.secretsOf("pulled").PX_TELEMETRY_SECRET });
      answers.push(refused?.status ?? 200);
      return refused ? Response.json({}, { status: refused.status }) : Response.json({ runs: [], events: [] });
    }) as typeof fetch;
    try {
      const own = await s.owner();
      await own.create("pulled");
      await own.connect("pulled");
      await own.edit("pulled");
      await own.deploy("pulled");
      const pull = () => own.call("POST", "/api/projects/pulled/telemetry/reconcile", { workspaceId: "ws_a" });
      expect((await pull()).status).toBe(200);
      expect(answers.splice(0)).toEqual([200]);
      await s.asBeforeUpgrade("pulled", ["preview"]);
      expect((await pull()).status).toBe(200);
      expect(answers.splice(0)).toEqual([401, 200]);
      await own.deploy("pulled");
      expect((await pull()).status).toBe(200);
      expect(answers.splice(0)).toEqual([200]);
    } finally {
      globalThis.fetch = realFetch;
      s.studio.close();
    }
  });

  test("no answer of Studio shows a secret of the app or the project's id", { timeout: 60_000 }, async () => {
    const s = openStudio();
    try {
      const own = await s.owner();
      const answers: string[] = [];
      const keep = async (res: Promise<{ text: string }>) => answers.push((await res).text);
      await keep(own.create("quiet"));
      await own.connect("quiet");
      await own.edit("quiet");
      await keep(own.deploy("quiet"));
      await keep(own.ok("POST", "/api/projects/quiet/environments/production/promote", {}));
      const routes = readFileSync(new URL("../../apps/studio-api/route-inventory.txt", import.meta.url), "utf8").match(/^GET \/api\/projects\/:project.*$/gm)!;
      expect(routes.length).toBeGreaterThan(30);
      for (const route of routes.filter((r) => !r.endsWith("/ws")))
        for (const envName of ["preview", "production"])
          await keep(own.call("GET", route.slice(4).replace(":project", "quiet").replace(":envName", envName).replace(":revision", "1").replace(/:\w+/g, "x")));
      await keep(own.call("GET", "/api/projects"));
      await keep(own.call("GET", `/api/orgs/${own.orgId}/audit-logs`));
      const id = await s.studio.env.STUDIO_DB.prepare("SELECT unique_id FROM projects WHERE project_id = 'quiet'").first<{ unique_id: string }>();
      const values = [id!.unique_id, ...Object.values(s.secretsOf("quiet")), ...Object.values(s.secretsOf("quiet", "production"))];
      expect(values.every((v) => v.length >= 32)).toBe(true);
      for (const value of values) expect(answers.some((text) => text.includes(value))).toBe(false);
    } finally {
      s.studio.close();
    }
  });
});
