// Story 14.15: what the two public intake routes accept, count and store.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration, type D1Like } from "@tangebricks/sdk";
import manifest from "../brick.manifest.json" with { type: "json" };
import m0001 from "../migrations/0001_webhook_gateway.sql?raw";
import m0002 from "../migrations/0002_webhook_signature_scheme.sql?raw";
import {
  createWebhookRoutes,
  sha256HexString,
  signHmacSha256,
  signStripeWebhookPayload,
  toHex,
  verifyWithScheme,
  WebhookService,
  type CreateSubscriptionInput,
  type WebhookEnv,
  type WebhookGatewayAdapter,
} from "../src/index.ts";
import { MAX_WEBHOOK_BODY_BYTES, WEBHOOK_LIMITS } from "../src/intake.ts";

const db = env.DB as D1Like;
const WS = "ws_intake_a";
const OTHER_WS = "ws_intake_b";
const SECRET = "intake_signing_secret_0123456789abcdef";
const CONN_KEY = "intake-test-connection-key";

const TABLES = ["px_webhook_deliveries", "wh_subscriptions", "px_connections", "wh_deliveries", "wh_endpoints", "px_logs", "px_rate_limits"];

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of TABLES) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [m0001, m0002, PX_RATE_LIMITS_DDL]) await applyMigration(db, sql);
});
afterEach(() => vi.restoreAllMocks());

function appWith(adapter?: WebhookGatewayAdapter, as?: { ws: string }): Hono<WebhookEnv> {
  const app = new Hono<WebhookEnv>();
  if (as) {
    app.use("*", async (c, next) => {
      c.set("ctx", Object.freeze({ userId: "usr_a", workspaceId: as.ws, role: "owner" }));
      c.set("user", { uid: "usr_a" });
      await next();
    });
  }
  app.route("/api", createWebhookRoutes({ adapter }));
  return app;
}

const subscribe = (input: Partial<CreateSubscriptionInput> = {}) =>
  new WebhookService(db).registerSubscription({
    workspaceId: WS,
    workflowId: "wf_intake",
    app: "custom",
    triggerId: "event",
    verifier: "hmac-sha256",
    signingSecret: SECRET,
    ...input,
  });

async function send(
  app: Hono<WebhookEnv>,
  path: string,
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
  vars: Record<string, unknown> = {},
): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
  const request = new Request(`http://localhost/api/webhooks/${path}`, { method: "POST", headers, body });
  const res = await app.fetch(request, { DB: db, ...vars } as unknown as WebhookEnv["Bindings"]);
  return { status: res.status, json: (await res.json()) as Record<string, unknown>, headers: res.headers };
}

const signed = async (body: string, secret = SECRET) => ({ "x-hub-signature-256": `sha256=${await signHmacSha256(body, secret)}` });

const rows = async (table: string) => (await db.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>()).results;

describe("the event id comes from the signed body", () => {
  it("a repeat with other id headers is the same event", async () => {
    const sub = await subscribe();
    const body = JSON.stringify({ kind: "no id here" });
    const headers = await signed(body);
    const first = await send(appWith(), `in/${sub.id}`, body, { ...headers, "x-request-id": "one" });
    expect(first.json).toMatchObject({ deduplicated: false, eventId: `body:${await sha256HexString(body)}` });
    for (const name of ["x-request-id", "x-webhook-delivery", "x-delivery-id", "x-event-id"]) {
      const again = await send(appWith(), `in/${sub.id}`, body, { ...headers, [name]: "two" });
      expect(again.json, name).toMatchObject({ received: true, deduplicated: true, eventId: first.json.eventId });
    }
    expect(await rows("px_webhook_deliveries")).toHaveLength(1);
  });

  it("another spelling of a valid signature is the same event", async () => {
    const sub = await subscribe();
    const body = JSON.stringify({ n: 1 });
    const hex = await signHmacSha256(body, SECRET);
    await send(appWith(), `in/${sub.id}`, body, { "x-hub-signature-256": `sha256=${hex}` });
    const upper = await send(appWith(), `in/${sub.id}`, body, { "x-hub-signature-256": `sha256=${hex.toUpperCase()}` });
    expect(upper.json).toMatchObject({ received: true, deduplicated: true });
  });

  it("a retry that is signed again with a new time is the same event", async () => {
    const sub = await subscribe({ verifier: "stripe-signature" });
    const body = JSON.stringify({ no: "id" });
    const now = Math.floor(Date.now() / 1000);
    const one = await signStripeWebhookPayload(body, SECRET, now - 20);
    const two = await signStripeWebhookPayload(body, SECRET, now);
    expect((await send(appWith(), `in/${sub.id}`, body, { "stripe-signature": one })).json.deduplicated).toBe(false);
    expect((await send(appWith(), `in/${sub.id}`, body, { "stripe-signature": two })).json.deduplicated).toBe(true);
    // A second signature in the header (a secret that is being changed) changes nothing either.
    const both = await send(appWith(), `in/${sub.id}`, body, { "stripe-signature": `${two},v1=${"0".repeat(64)}` });
    expect(both.json.deduplicated).toBe(true);
  });

  it("the signature covers the body exactly as it was sent", async () => {
    const scheme = {
      algorithm: "hmac-sha256",
      signedPayload: "{timestamp}.{body}",
      signatureHeader: "x-sig",
      timestampHeader: "x-time",
      encoding: "hex",
    } as const;
    const check = async (signedBody: string, sentBody: string) => {
      const sig = await signHmacSha256(`1700000000.${signedBody}`, SECRET);
      return verifyWithScheme(scheme, { rawBody: sentBody, headers: { "x-sig": sig, "x-time": "1700000000" } }, SECRET, 1700000000);
    };
    for (const body of ['{"price":"$$5"}', '{"a":"$&"}', '{"a":"{timestamp}"}', '{"a":"{body}"}']) {
      expect(await check(body, body), body).toEqual({ ok: true });
    }
    expect(await check('{"price":"$5"}', '{"price":"$$5"}')).toMatchObject({ ok: false });
    expect(await check('{"t":"1700000000"}', '{"t":"{timestamp}"}')).toMatchObject({ ok: false });
  });

  it.each([
    ["a text", '{"id":" evt_1 "}', "evt_1"],
    ["a whole number", '{"id":42}', "42"],
    ["a number too large to be exact", '{"id":12345678901234567890}', null],
    ["an empty text", '{"id":"  "}', null],
    ["an object", '{"id":{"a":1}}', null],
    ["a list", '{"id":["evt_1"]}', null],
    ["true", '{"id":true}', null],
    ["null", '{"id":null}', null],
    ["no JSON", "id=evt_1", null],
  ])("an id that is %s", async (_name, body, id) => {
    const sub = await subscribe();
    const res = await send(appWith(), `in/${sub.id}`, body, await signed(body));
    expect(res.json.eventId).toBe(id ?? `body:${await sha256HexString(body)}`);
  });

  it("a very long id is stored as its digest, and still names one event", async () => {
    const sub = await subscribe();
    const id = "e".repeat(5000);
    const bodies = [JSON.stringify({ id, n: 1 }), JSON.stringify({ id, n: 2 })];
    const first = await send(appWith(), `in/${sub.id}`, bodies[0]!, await signed(bodies[0]!));
    expect(first.json.eventId).toBe(`id:${await sha256HexString(id)}`);
    expect((await send(appWith(), `in/${sub.id}`, bodies[1]!, await signed(bodies[1]!))).json.deduplicated).toBe(true);
  });

  it.each(["header", "signature", "long id", "large number"])("a delivery stored by an earlier version under its %s is not taken again", async (kind) => {
    const sub = await subscribe();
    const body = { "long id": JSON.stringify({ id: "e".repeat(300) }), "large number": '{"id":12345678901234567890}' }[kind] ?? '{"old":true}';
    const headers = { ...(await signed(body)), "x-delivery-id": "old-delivery-1" };
    const oldId = {
      header: "old-delivery-1",
      signature: `sig:${await sha256HexString(headers["x-hub-signature-256"])}`,
      "long id": "e".repeat(300),
      "large number": "12345678901234567000",
    }[kind]!;
    await db
      .prepare(
        "INSERT INTO px_webhook_deliveries (id, workspace_id, subscription_id, provider_event_id, workflow_id, run_id) VALUES ('old', ?, ?, ?, 'wf_intake', 'run_old')",
      )
      .bind(WS, sub.id, oldId)
      .run();
    expect((await send(appWith(), `in/${sub.id}`, body, headers)).json).toMatchObject({ received: true, deduplicated: true });
    expect(await rows("px_webhook_deliveries")).toHaveLength(1);
  });

  it("an id header is not compared with the ids of this version's deliveries", async () => {
    const sub = await subscribe();
    await send(appWith(), `in/${sub.id}`, '{"id":42}', await signed('{"id":42}'));
    expect((await send(appWith(), `in/${sub.id}`, '{"n":1}', { ...(await signed('{"n":1}')), "x-request-id": "42" })).json.deduplicated).toBe(false);
  });

  it("an id header that the scheme signs tells events with the same body apart", async () => {
    const verifier = {
      algorithm: "hmac-sha256",
      signedPayload: "{id}.{timestamp}.{body}",
      signatureHeader: "x-sig",
      idHeader: "x-msg-id",
      timestampHeader: "x-time",
      encoding: "hex",
    } as const;
    const sub = await subscribe({ verifier });
    const now = Math.floor(Date.now() / 1000);
    const event = async (id: string, time: number) =>
      (
        await send(appWith(), `in/${sub.id}`, "{}", {
          "x-sig": await signHmacSha256(`${id}.${time}.{}`, SECRET),
          "x-msg-id": id,
          "x-time": String(time),
        })
      ).json.deduplicated;
    expect([await event("m1", now), await event("m2", now), await event("m1", now - 5)]).toEqual([false, false, true]);
  });

  it("with a shared secret, a delivery stored by an earlier version does not stand for every later event", async () => {
    const sub = await subscribe({ verifier: "shared-secret" });
    await db
      .prepare(
        "INSERT INTO px_webhook_deliveries (id, workspace_id, subscription_id, provider_event_id, workflow_id, run_id) VALUES ('old', ?, ?, ?, 'wf_intake', 'run_old')",
      )
      .bind(WS, sub.id, `sig:${await sha256HexString(SECRET)}`)
      .run();
    expect((await send(appWith(), `in/${sub.id}`, '{"a":1}', { "x-webhook-secret": SECRET })).json.deduplicated).toBe(false);
  });

  it("a shared-secret subscription also takes the id from the body", async () => {
    const sub = await subscribe({ verifier: "shared-secret" });
    const headers = { "x-webhook-secret": SECRET };
    await send(appWith(), `in/${sub.id}`, '{"a":1}', { ...headers, "x-request-id": "one" });
    expect((await send(appWith(), `in/${sub.id}`, '{"a":1}', { ...headers, "x-request-id": "two" })).json.deduplicated).toBe(true);
    expect((await send(appWith(), `in/${sub.id}`, '{"a":2}', headers)).json.deduplicated).toBe(false);
  });
});

describe("a subscription checks with its own scheme and secret", () => {
  const ed25519 = async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as {
      publicKey: Awaited<ReturnType<typeof crypto.subtle.importKey>>;
      privateKey: Awaited<ReturnType<typeof crypto.subtle.importKey>>;
    };
    return {
      publicKey: toHex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
      sign: async (text: string) => toHex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(text))),
    };
  };

  it("a request in another workspace that names its id changes nothing", async () => {
    const sub = await subscribe();
    const key = await ed25519();
    const verifier = { algorithm: "ed25519", signedPayload: "{body}", signatureHeader: "x-sig", encoding: "hex", publicKey: key.publicKey };
    const app = appWith(undefined, { ws: OTHER_WS });
    app.onError((_error, c) => c.json({ error: "failed" }, 500));
    const taken = await send(app, "subscriptions", JSON.stringify({ id: sub.id, workflowId: "wf", app: "x", triggerId: "t", verifier, signingSecret: "x" }));
    expect(taken.status).toBe(500);
    const body = '{"id":"evt_other"}';
    expect((await send(appWith(), `in/${sub.id}`, body, { "x-sig": await key.sign(body) })).status).toBe(401);
    expect((await send(appWith(), `in/${sub.id}`, body, await signed(body))).status).toBe(200);
  });

  it("a scheme has to sign the body, also one that is stored already", async () => {
    const verifier = { algorithm: "hmac-sha256", signedPayload: "{timestamp}", signatureHeader: "x-sig", timestampHeader: "x-time", encoding: "hex" } as const;
    await expect(subscribe({ verifier })).rejects.toThrow("WEBHOOK_SCHEME_INVALID: signedPayload");
    const sub = await subscribe();
    await db.prepare("UPDATE wh_subscriptions SET scheme_json = ? WHERE id = ?").bind(JSON.stringify(verifier), sub.id).run();
    const now = String(Math.floor(Date.now() / 1000));
    expect((await send(appWith(), `in/${sub.id}`, "{}", { "x-sig": await signHmacSha256(now, SECRET), "x-time": now })).status).toBe(401);
  });

  it("a verifier that nothing knows lets no call in", async () => {
    const sub = await subscribe({ verifier: "no-such-scheme" });
    expect((await send(appWith(), `in/${sub.id}`, "{}")).json).toMatchObject({ error: "WEBHOOK_VERIFIER_UNKNOWN" });
    expect(await rows("px_webhook_deliveries")).toEqual([]);
  });

  it("an Ed25519 call signed with a time needs that time", async () => {
    const key = await ed25519();
    const sub = await subscribe({ verifier: "discord-ed25519", signingSecret: key.publicKey });
    const now = Math.floor(Date.now() / 1000);
    const body = '{"id":"evt_ed"}';
    const sig = await key.sign(`${now}${body}`);
    expect((await send(appWith(), `in/${sub.id}`, `${now}${body}`, { "x-signature-ed25519": sig })).json).toMatchObject({ error: "WEBHOOK_TIMESTAMP_MISSING" });
    expect((await send(appWith(), `in/${sub.id}`, body, { "x-signature-ed25519": sig, "x-signature-timestamp": String(now) })).status).toBe(200);
  });

  async function connection(ref: string, workspaceId: string, secret: string, projectId = "default"): Promise<void> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`projectx-studio-vault-v1:${CONN_KEY}`));
    const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify({ webhookSecret: secret }))),
    );
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    await db
      .prepare(
        "INSERT INTO px_connections (ref, project_id, workspace_id, app, ciphertext_b64, iv_b64, key_hint, updated_at) VALUES (?, ?, ?, 'custom', ?, ?, '', '2026-01-01')",
      )
      .bind(ref, projectId, workspaceId, b64(sealed), b64(iv))
      .run();
  }

  it("connection_ref finds the workspace's own connection and the shared one, and no other", async () => {
    await connection("own", WS, "secret_own");
    await connection("shared", "default", "secret_shared");
    await connection("theirs", OTHER_WS, "secret_theirs");
    const vars = { PX_CONN_KEY: CONN_KEY };
    const body = '{"id":"evt_conn"}';
    for (const [ref, secret] of [
      ["own", "secret_own"],
      ["shared", "secret_shared"],
    ] as const) {
      const sub = await subscribe({ connectionRef: ref, signingSecret: null });
      expect((await send(appWith(), `in/${sub.id}`, body, await signed(body, secret), vars)).status, ref).toBe(200);
    }
    const theirs = await subscribe({ connectionRef: "theirs", signingSecret: null });
    const missing = await subscribe({ connectionRef: "no-such-connection", signingSecret: null });
    const headers = await signed(body, "secret_theirs");
    const a = await send(appWith(), `in/${theirs.id}`, body, headers, vars);
    const b = await send(appWith(), `in/${missing.id}`, body, headers, vars);
    expect(a.status).toBe(401);
    expect({ status: a.status, json: a.json }).toEqual({ status: b.status, json: b.json });
  });

  it("creating a subscription answers the same for another workspace's connection as for none", async () => {
    await connection("theirs", OTHER_WS, "secret_theirs");
    const create = async (connectionRef: string) => {
      const input = { id: `sub_${connectionRef}`, workflowId: "wf", app: "custom", triggerId: "t", verifier: "hmac-sha256", connectionRef };
      const res = await send(appWith(undefined, { ws: WS }), "subscriptions", JSON.stringify(input));
      return {
        status: res.status,
        text: JSON.stringify(res.json)
          .replaceAll(connectionRef, "REF")
          .replace(/"created_at":"[^"]*"/, ""),
      };
    };
    expect(await create("theirs")).toEqual(await create("absent"));
  });

  it("in an app that knows its project, connection_ref stays inside it", async () => {
    await connection("elsewhere", "default", "secret_elsewhere", "project-b");
    const sub = await subscribe({ connectionRef: "elsewhere", signingSecret: null });
    const body = '{"id":"evt_project"}';
    const headers = await signed(body, "secret_elsewhere");
    expect((await send(appWith(), `in/${sub.id}`, body, headers, { PX_CONN_KEY: CONN_KEY, PX_PROJECT_ID: "project-a" })).status).toBe(401);
    expect((await send(appWith(), `in/${sub.id}`, body, headers, { PX_CONN_KEY: CONN_KEY, PX_PROJECT_ID: "project-b" })).status).toBe(200);
  });
});

describe("a body is at most 256 KB", () => {
  const streamOf = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(text);
        for (let at = 0; at < bytes.length; at += 50_000) controller.enqueue(bytes.slice(at, at + 50_000));
        controller.close();
      },
    });

  it.each(["in", "ingress"])("/webhooks/%s: exactly 256 KB passes; one byte more is 413, also without or with a wrong content-length", async (route) => {
    let path: string;
    if (route === "in") path = `in/${(await subscribe()).id}`;
    else {
      await new WebhookService(db).createEndpoint(WS, "Hook", "size-hook", { customSecret: SECRET });
      path = "ingress/size-hook";
    }
    const exact = "x".repeat(MAX_WEBHOOK_BODY_BYTES);
    const over = `${exact}x`;
    expect(MAX_WEBHOOK_BODY_BYTES).toBe(262_144);
    expect((await send(appWith(), path, exact, await signed(exact))).status).toBe(200);
    const headers = await signed(over);
    expect((await send(appWith(), path, over, headers)).status).toBe(413);
    expect((await send(appWith(), path, streamOf(over), headers)).status).toBe(413);
    expect((await send(appWith(), path, streamOf(over), { ...headers, "content-length": "10" })).status).toBe(413);
    expect((await send(appWith(), path, "{}", { ...(await signed("{}")), "content-length": "262145" })).status).toBe(413);
    // Bytes count, not characters.
    const wide = "é".repeat(MAX_WEBHOOK_BODY_BYTES / 2 + 1);
    expect((await send(appWith(), path, streamOf(wide), await signed(wide))).status).toBe(413);
    expect(await rows(route === "in" ? "px_webhook_deliveries" : "wh_deliveries")).toHaveLength(1);
  });

  it("a byte order mark is part of what was signed, and the id behind it is found", async () => {
    const sub = await subscribe();
    const body = '\uFEFF{"id":"evt_bom"}';
    expect((await send(appWith(), `in/${sub.id}`, body, await signed(body))).json).toMatchObject({ deduplicated: false, eventId: "evt_bom" });
  });

  it("text that is split in the middle of a character keeps its signature", async () => {
    const sub = await subscribe();
    const body = `x${"é".repeat(60_000)}`;
    expect((await send(appWith(), `in/${sub.id}`, streamOf(body), await signed(body))).status).toBe(200);
  });
});

describe("only genuine new events count towards the rate limit", () => {
  const low = { PX_RATE_LIMITS: JSON.stringify({ "webhook-in": { limit: 2, windowSeconds: 86_400 }, "webhook-ingress": { limit: 2, windowSeconds: 86_400 } }) };

  it("the numbers are those the manifest declares", () => {
    const declared = manifest.rateLimits.map(({ bucket, limit, windowSeconds, countedBy }) => ({ bucket, limit, windowSeconds, countedBy }));
    expect(declared).toEqual([WEBHOOK_LIMITS.subscription, WEBHOOK_LIMITS.endpoint].map((rule) => ({ ...rule, countedBy: "brick" })));
  });

  it("/webhooks/in: calls with a wrong signature, and repeats, leave the allowance as it was", async () => {
    const sub = await subscribe();
    for (let i = 0; i < 5; i += 1) expect((await send(appWith(), `in/${sub.id}`, "{}", await signed("{}", "wrong"), low)).status).toBe(401);
    expect(await rows("px_rate_limits")).toEqual([]);
    const event = async (id: string) => {
      const body = JSON.stringify({ id });
      return send(appWith(), `in/${sub.id}`, body, await signed(body), low);
    };
    expect((await event("e1")).status).toBe(200);
    for (let i = 0; i < 3; i += 1) expect((await event("e1")).json.deduplicated).toBe(true);
    expect((await event("e2")).status).toBe(200);
    const limited = await event("e3");
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({ code: "RATE_LIMITED" });
    expect(limited.headers.get("retry-after")).toBe(String(limited.json.retryAfter));
    expect(await rows("px_webhook_deliveries")).toHaveLength(2);
    const other = await subscribe();
    expect((await send(appWith(), `in/${other.id}`, "{}", await signed("{}"), low)).status).toBe(200);
  });

  it("/webhooks/ingress: calls with a wrong signature leave the allowance as it was", async () => {
    await new WebhookService(db).createEndpoint(WS, "Hook", "rate-hook", { customSecret: SECRET });
    for (let i = 0; i < 5; i += 1) expect((await send(appWith(), "ingress/rate-hook", "{}", await signed("{}", "wrong"), low)).status).toBe(401);
    expect(await rows("px_rate_limits")).toEqual([]);
    const good = await signed("{}");
    // The slug is not case-sensitive, so its spellings share one allowance.
    expect((await send(appWith(), "ingress/rate-hook", "{}", good, low)).status).toBe(200);
    expect((await send(appWith(), "ingress/RATE-hook", "{}", good, low)).status).toBe(200);
    expect((await send(appWith(), "ingress/rate-hook", "{}", good, low)).status).toBe(429);
    expect(await rows("wh_deliveries")).toHaveLength(2);
  });

  it("when the limiter cannot count, a genuine call is taken and the error is logged", async () => {
    await db.prepare("DROP TABLE px_rate_limits").run();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const sub = await subscribe();
    expect((await send(appWith(), `in/${sub.id}`, "{}", await signed("{}"))).status).toBe(200);
    expect(log.mock.calls.flat().join(" ")).toContain("webhook-in");
  });
});

describe("what is recorded says what happened", () => {
  it("nothing starts a workflow: no run id in the answer or the delivery, and no trigger.fired", async () => {
    const onTelemetryEvent = vi.fn();
    const sub = await subscribe();
    const body = JSON.stringify({ id: "evt_none" });
    const res = await send(appWith({ onTelemetryEvent }), `in/${sub.id}`, body, await signed(body));
    expect(res.json).toMatchObject({ received: true, deduplicated: false, runId: null });
    expect(await rows("px_webhook_deliveries")).toMatchObject([{ run_id: null, provider_event_id: "evt_none" }]);
    expect(onTelemetryEvent).not.toHaveBeenCalled();
  });

  it("without a log table the line goes to the Worker's log; another failure is an error there", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const sub = await subscribe();
    expect((await send(appWith(), `in/${sub.id}`, '{"id":"a"}', await signed('{"id":"a"}'))).status).toBe(200);
    expect(info.mock.calls.flat().join(" ")).toContain("webhook.received");
    expect(error).not.toHaveBeenCalled();
    await db.prepare("CREATE TABLE px_logs (other TEXT)").run();
    expect((await send(appWith(), `in/${sub.id}`, '{"id":"b"}', await signed('{"id":"b"}'))).status).toBe(200);
    expect(error.mock.calls.flat().join(" ")).toContain("px_logs");
  });

  it("when the adapter fails to start the workflow, the sender's retry is taken as new", async () => {
    let fail = true;
    const started: string[] = [];
    const app = appWith({
      onTriggerWorkflow: ({ eventId }) => {
        if (fail) throw new Error("not started");
        started.push(eventId);
        return { runId: "run_1" };
      },
    });
    app.onError((_error, c) => c.json({ error: "failed" }, 500));
    const sub = await subscribe();
    const body = '{"id":"evt_retry"}';
    expect((await send(app, `in/${sub.id}`, body, await signed(body))).status).toBe(500);
    expect(await rows("px_webhook_deliveries")).toEqual([]);
    fail = false;
    expect((await send(app, `in/${sub.id}`, body, await signed(body))).json).toMatchObject({ deduplicated: false, runId: "run_1" });
    expect((await send(app, `in/${sub.id}`, body, await signed(body))).json).toMatchObject({ deduplicated: true });
    expect(started).toEqual(["evt_retry"]);
  });

  it("an error after the workflow started does not make a retry start it again", async () => {
    let starts = 0;
    const app = appWith({
      onTriggerWorkflow: () => {
        starts += 1;
        return { runId: "run_1" };
      },
      onTelemetryEvent: () => {
        throw new Error("telemetry down");
      },
    });
    app.onError((_error, c) => c.json({ error: "failed" }, 500));
    const sub = await subscribe();
    const body = '{"id":"evt_once"}';
    expect((await send(app, `in/${sub.id}`, body, await signed(body))).status).toBe(500);
    expect((await send(app, `in/${sub.id}`, body, await signed(body))).json).toMatchObject({ deduplicated: true });
    expect(starts).toBe(1);
  });
});
