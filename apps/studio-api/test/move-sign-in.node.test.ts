// Story 14.15, part 13: people can sign in to an app right after its sandbox was moved to a Cloudflare account, though nobody
// saved a session secret. Studio, its Cloudflare client and its bundler are the real ones and Cloudflare is the fake (no
// network). The app that answers is the text Studio uploaded, run in this process with the secrets and the database the fake holds.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, test } from "vitest";
import type { D1Like, D1Result, D1Statement } from "@tangebricks/sdk";
import { createStudioApiApp } from "../src/index.ts";
import { createFakeCloudflare } from "../../../packages/deploy/test/support/fake-cloudflare.ts";
import { createCookieClient } from "../../../scripts/lib/cookie-client.ts";
import { nodeBundler } from "../../../scripts/lib/live-studio.ts";
import { createNodeStudioEnv } from "../../../scripts/lib/studio-node-env.ts";
import { OUT_DIR } from "../../../test/support/emitted.ts";

const TOKEN = "cfut_MoveSignInToken00000000000000000000000000000000";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const PROJECT = "move-sign-in-app";
const SECRET = "BETTER_AUTH_SECRET";
const ENVIRONMENTS = ["preview", "production"] as const;
type EnvName = (typeof ENVIRONMENTS)[number];
const scriptOf = (envName: EnvName) => `px-${PROJECT}-${envName}`;

const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT });
const node = createNodeStudioEnv({ rootSecret: "move-sign-in-root-secret-0123456789abcdef" });
const dir = mkdtempSync(join(tmpdir(), "move-sign-in-"));
afterAll(() => {
  node.close();
  rmSync(dir, { recursive: true, force: true });
  for (const envName of ENVIRONMENTS) rmSync(join(OUT_DIR, "live-studio", `${PROJECT}-${envName}`), { recursive: true, force: true });
});

/** The fake's D1 as the app's binding, over Cloudflare's query route. */
function database(uuid: string): D1Like {
  const inside = new WeakMap<object, { sql: string; params: unknown[] }>();
  const send = async (batch: Array<{ sql: string; params: unknown[] }>): Promise<D1Result[]> => {
    const res = await fake.fetch(
      new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${uuid}/query`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        // The fake gives rows back only for a statement that starts with SELECT, PRAGMA or WITH. The unused WITH changes nothing else.
        body: JSON.stringify({
          batch: batch.map((s) => (/^\s*(insert|update|delete)\b.*\breturning\b/is.test(s.sql) ? { ...s, sql: `WITH unused AS (SELECT 1) ${s.sql}` } : s)),
        }),
      }),
    );
    const body = (await res.json()) as { result: D1Result[]; errors?: Array<{ message: string }> };
    if (!res.ok) throw new Error(`D1_ERROR: ${body.errors?.[0]?.message ?? res.status}`);
    return body.result;
  };
  const statement = (sql: string, params: unknown[] = []): D1Statement => {
    const one = async () => (await send([{ sql, params }]))[0]!;
    const made = {
      bind: (...values: unknown[]) => statement(sql, values),
      first: async () => (await one()).results?.[0] ?? null,
      run: one,
      all: one,
    } as unknown as D1Statement;
    inside.set(made, { sql, params });
    return made;
  };
  return {
    prepare: (sql) => statement(sql),
    batch: (list) => send(list.map((s) => inside.get(s)!)),
    exec: async (sql) => void (await send([{ sql, params: [] }])),
  } as D1Like;
}

type App = { default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> } };
/** Node asks for `duplex` when a request is made with a stream as its body; Workers do not. */
const LIKE_A_WORKER = `const Request = new Proxy(globalThis.Request, {
  construct: (target, [input, init]) =>
    new target(input, init?.body ? { method: init.method, headers: init.headers, body: init.body, redirect: init.redirect, signal: init.signal, duplex: "half" } : init),
});
`;
const loaded = new Map<string, Promise<App>>();
function load(code: string): Promise<App> {
  const known = loaded.get(code);
  if (known) return known;
  const runtime = join(dir, "workers.mjs");
  writeFileSync(
    runtime,
    ["WorkflowEntrypoint", "DurableObject", "WorkerEntrypoint", "NonRetryableError"].map((n) => `export class ${n} {}\n`).join("") + "export const env = {};\n",
  );
  const file = join(dir, `app-${loaded.size}.mjs`);
  writeFileSync(file, LIKE_A_WORKER + code.replaceAll(/(["'])cloudflare:(?:workers|workflows)\1/g, JSON.stringify(pathToFileURL(runtime).href)));
  const app = import(/* @vite-ignore */ pathToFileURL(file).href) as Promise<App>;
  loaded.set(code, app);
  return app;
}

/** The secrets the version that serves now was given. */
function secretsOf(script: string): Record<string, string> {
  const version = fake.deployedVersionSecrets(script).at(-1);
  return version ? fake.versionSecretEnv(script, version.versionId) : {};
}

/** One request to a deployed app. `without` leaves a secret out of its env. */
async function askApp(request: Request, without?: string): Promise<Response> {
  const script = new URL(request.url).hostname.split(".")[0]!;
  const code = fake.codeOf(script);
  if (!code) return new Response("error code: 1042", { status: 404 });
  const bindings = (fake.metadataOf(script)?.bindings ?? []) as Array<{ name: string; type: string; text?: string }>;
  const env: Record<string, unknown> = {
    ...Object.fromEntries(bindings.filter((b) => b.type === "plain_text").map((b) => [b.name, b.text])),
    ...secretsOf(script),
    DB: database(fake.state().databases.find((d) => d.name === `${script}-db`)!.uuid),
  };
  if (without) delete env[without];
  const headers = new Headers(request.headers);
  headers.set("cf-connecting-ip", "192.0.2.1");
  const later: Array<Promise<unknown>> = [];
  const context = { waitUntil: (work: Promise<unknown>) => void later.push(work), passThroughOnException() {} };
  const response = await (await load(code)).default.fetch(new Request(request, { headers }), env, context);
  await Promise.allSettled(later);
  return response;
}

/** What a person does: asks for a code, reads it in the mail, signs in with it, and opens the app again. */
async function signIn(envName: EnvName, origin: string, email: string, without?: string) {
  const client = createCookieClient((request) => askApp(request, without), origin);
  const asked = await client.request("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const mails = fake.rows(`${scriptOf(envName)}-db`, "SELECT recipient, body_text FROM msg_transactional_outbox WHERE kind = 'email-otp' ORDER BY rowid DESC");
  const otp = /\b\d{6}\b/.exec(String(mails.find((m) => m.recipient === email)?.body_text ?? ""))?.[0];
  const signed = await client.request("POST", "/api/auth/sign-in/email-otp", { email, otp: otp ?? "000000", name: "A Person" });
  const me = await client.request("GET", "/api/auth/me");
  return { statuses: { asked: asked.status, mailed: otp !== undefined, signed: signed.status, me: me.status }, me: me.text, said: [asked.text, signed.text] };
}

test("after a move, people sign in on preview and on production with the secret Studio made", { timeout: 300_000 }, async () => {
  const studio = createStudioApiApp({ deploy: { fetch: fake.fetch, workerFetch: askApp, sleep: async () => {}, bundle: nodeBundler } });
  const answers: string[] = [];
  let session = "";
  let orgId = "";
  const ok = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await studio.fetch(
      new Request(`https://studio.local${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(session ? { authorization: `Bearer ${session}` } : {}),
          ...(orgId ? { "x-org-id": orgId } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      node.env,
    );
    const text = await res.text();
    answers.push(text, JSON.stringify([...res.headers]));
    expect(res.status, `${method} ${path}: ${text.slice(0, 800)}`).toBeLessThan(300);
    return JSON.parse(text);
  };
  session = (await ok("POST", "/api/auth/signup", { email: "owner@move.test", password: "Password12345!", name: "Owner" })).token;
  orgId = (await ok("POST", "/api/orgs", { name: "Move", slug: "move" })).id;
  await ok("POST", `/api/orgs/${orgId}/projects`, { project: PROJECT });
  await ok("POST", `/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: TOKEN, accountId: ACCOUNT, projectId: PROJECT });
  const bricks = ["multi-workspace", "core-auth", "omnichannel-outbound", "dynamic-entities"];
  const ops = [
    ...bricks.map((brickId) => ({ type: "enable_brick", brickId, config: brickId === "core-auth" ? { authProfile: "free" } : {} })),
    { type: "set_identity", identity: "core-auth" },
    { type: "add_entity", entity: { name: "notes", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] } },
  ];
  await ok("POST", `/api/projects/${PROJECT}/ops`, { summary: "the app", ops: ops.map((op, i) => ({ opId: `op_${i}`, ...op })) });
  await ok("POST", `/api/projects/${PROJECT}/sandbox/deploy`, {});
  expect((await ok("GET", `/api/projects/${PROJECT}`)).state.secretRefs ?? []).toEqual([]);
  expect(fake.state().scripts).toEqual([]);

  const moved = await ok("POST", `/api/projects/${PROJECT}/sandbox/promote-to-byoc`, { deployProduction: true });
  expect(moved).toMatchObject({ ok: true, buildHashMatched: true });
  const origins: Record<EnvName, string> = {
    preview: new URL(moved.byocDeploy.url).origin,
    production: new URL(moved.byocProductionDeployment.deployment.url).origin,
  };

  for (const envName of ENVIRONMENTS) {
    const email = `person@${envName}.test`;
    const works = { asked: 200, mailed: true, signed: 200, me: 200 };
    const first = await signIn(envName, origins[envName], email);
    expect(first.statuses, `${envName}: ${first.said.join(" ")}`).toEqual(works);
    expect(first.me).toContain(email);
    // The same person again: now a sign-in and not a sign-up.
    expect((await signIn(envName, origins[envName], email)).statuses, envName).toEqual(works);
    // The app as a move used to leave it: the same code and database, and no session secret.
    const before = await signIn(envName, origins[envName], `before@${envName}.test`, SECRET);
    expect(before.statuses, `${envName}: ${before.said.join(" ")}`).toEqual({ asked: 500, mailed: false, signed: 500, me: 401 });
  }

  const { [SECRET]: made } = secretsOf(scriptOf("preview"));
  expect(made).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(secretsOf(scriptOf("production"))[SECRET]).toBe(made);
  await ok("GET", `/api/projects/${PROJECT}`);
  await ok("GET", `/api/projects/${PROJECT}/secrets`);
  const values = [TOKEN, ...ENVIRONMENTS.flatMap((envName) => Object.values(secretsOf(scriptOf(envName))))];
  for (const value of values) for (const answer of answers) expect(answer.includes(value)).toBe(false);
});
