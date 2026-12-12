import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration from "../migrations/0001_omnichannel_outbound.sql?raw";
import migration2 from "../migrations/0002_sender_verification_and_credentials.sql?raw";
import migration3 from "../migrations/0003_outbox.sql?raw";
import {
  MessageDispatcherService,
  MockDeliveryAdapter,
  OUTBOX_MAX_PER_SCOPE,
  OUTBOX_NOTE,
  OUTBOX_TTL_MS,
  OUTBOX_READS_PER_MINUTE,
  TRANSACTIONAL_OUTBOX_TTL_MS,
  createMessageRoutes,
  createSendOutboundMessageExecutor,
  createTransactionalEmail,
  executeSendOutboundMessage,
  listOutbox,
  listTransactional,
  storeInOutbox,
  storeTransactional,
  transactionalEmail,
} from "../src/index.ts";
import { createZeptoMailAdapter } from "@tangebricks/gateway-adapters/zeptomail";
import type { MessageEnv } from "../src/routes.ts";
import manifest from "../brick.manifest.json";

// Story 3.3: the outbox provider, its gated read route, its TTL and cap, and the transactional-email capability.

const db = env.DB as D1Like;
const WS_A = "ws_outbox_alpha";
const WS_B = "ws_outbox_beta";
const ACCESS_KEY = "outbox-test-access-key-0123456789";
const OPERATOR = "usr_operator";

async function resetDb(): Promise<void> {
  for (const table of ["msg_outbox", "msg_transactional_outbox", "msg_dispatches", "msg_dispatches_v2", "msg_channels", "px_rate_limits"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await applyMigration(db, migration);
  await applyMigration(db, migration2);
  await applyMigration(db, migration3);
  await applyMigration(db, PX_RATE_LIMITS_DDL);
}

beforeEach(async () => {
  expect.hasAssertions();
  await resetDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const outboxRows = async (scope?: string) =>
  scope
    ? ((await db.prepare("SELECT * FROM msg_outbox WHERE workspace_id = ?").bind(scope).all()).results ?? [])
    : ((await db.prepare("SELECT * FROM msg_outbox").all()).results ?? []);
const transactionalRows = async () => (await db.prepare("SELECT * FROM msg_transactional_outbox").all()).results ?? [];

/** An app shaped like the assembled one: identity first (a user or none), the brick's routes at /api, its own 404. */
function appFor(user?: { uid: string }, workspace?: { id: string; role: string }) {
  const app = new Hono<MessageEnv>();
  app.use("*", async (c, next) => {
    if (user) c.set("user", user);
    if (workspace && user) {
      c.set("workspace", workspace);
      c.set("ctx", Object.freeze({ userId: user.uid, workspaceId: workspace.id, role: workspace.role }) as never);
    }
    await next();
  });
  app.route("/api", createMessageRoutes());
  app.notFound((c) => c.json({ error: "Not Found" }, 404));
  return app;
}

const envWith = (extra: Record<string, unknown> = {}) => ({ DB: db, POC_ACCESS_KEY: ACCESS_KEY, PX_PLATFORM_OPERATORS: OPERATOR, ...extra });

async function get(app: ReturnType<typeof appFor>, path: string, headers: Record<string, string> = {}, extraEnv: Record<string, unknown> = {}) {
  const res = await app.fetch(new Request(`https://app.example.test${path}`, { headers }), envWith(extraEnv));
  return { status: res.status, text: await res.text(), headers: res.headers };
}

describe("the outbox as a channel provider", () => {
  it("an outbox email channel needs no configuration: verified at once, a send is stored and says it was not delivered", async () => {
    const service = new MessageDispatcherService(db);
    const created = await service.createChannel(WS_A, "email", "outbox", "noreply@example.com");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.channel.verified).toBe(true);
    const sent = await service.sendMessage(WS_A, "email", { recipient: "ada@example.com", subject: "Hi", body: "Hello Ada" });
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    expect(sent.dispatch.status).toBe("sent");
    expect(sent.dispatch.external_id).toMatch(/^outbox_obx_[0-9a-f]{32}$/);
    expect(sent.outbox).toEqual({ delivered: false, note: OUTBOX_NOTE });
    const stored = await listOutbox(db, WS_A);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      kind: "channel",
      channelId: created.channel.id,
      sender: "noreply@example.com",
      recipient: "ada@example.com",
      subject: "Hi",
    });
    expect(stored[0]!.body).toBe("Hello Ada");
    expect(`outbox_${stored[0]!.id}`).toBe(sent.dispatch.external_id);
  });

  it("the send route answers delivery { delivered: false } next to the dispatch", async () => {
    const app = appFor({ uid: "usr_owner" }, { id: WS_A, role: "owner" });
    await new MessageDispatcherService(db).createChannel(WS_A, "email", "outbox", "noreply@example.com");
    const res = await app.fetch(
      new Request("https://app.example.test/api/messages/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: "email", recipient: "ada@example.com", body: "Hello" }),
      }),
      envWith(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { dispatch: { status: string }; delivery: { delivered: boolean; note: string } };
    expect(body.dispatch.status).toBe("sent");
    expect(body.delivery).toEqual({ delivered: false, note: OUTBOX_NOTE });
  });

  it("the outbox stores email only: an SMS channel through it is refused", async () => {
    const res = await new MessageDispatcherService(db).createChannel(WS_A, "sms", "outbox", "+15550001111");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe(400);
    expect(await outboxRows()).toHaveLength(0);
  });

  it("other providers are unchanged: with no adapter, still 503 NOT_CONFIGURED and nothing stored", async () => {
    const service = new MessageDispatcherService(db);
    await service.createChannel(WS_A, "email", "zeptomail", "noreply@example.com");
    const res = await service.sendMessage(WS_A, "email", { recipient: "ada@example.com", body: "Hello" });
    expect(res.ok === false && res.errorCode).toBe("NOT_CONFIGURED");
    expect(await outboxRows()).toHaveLength(0);
  });

  it("with host adapters, a channel through a real provider is delivered by it and the outbox stays empty", async () => {
    const adapter = new MockDeliveryAdapter();
    const service = new MessageDispatcherService(db, { adapters: { mockmail: adapter } });
    await service.createChannel(WS_A, "email", "mockmail", "noreply@example.com");
    const sent = await service.sendMessage(WS_A, "email", { recipient: "ada@example.com", body: "Hello" });
    expect(sent.ok && sent.dispatch.external_id).toMatch(/^msg_/);
    expect(sent.ok && sent.outbox).toBeUndefined();
    expect(adapter.sentMessages).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(0);
    // The outbox stays selectable next to host adapters.
    const outboxChannel = await service.createChannel(WS_A, "email", "outbox", "other@example.com");
    expect(outboxChannel.ok).toBe(true);
  });

  it("the workflow executor reports an outbox send as dispatched but not delivered", async () => {
    const channel = await new MessageDispatcherService(db).createChannel(WS_A, "email", "outbox", "noreply@example.com", {}, undefined, {
      workflowSendAllowed: true,
    });
    expect(channel.ok).toBe(true);
    const ctx = {
      nodeId: "n_send",
      workspaceId: WS_A,
      data: { channel: "email" },
      inputs: { in: { recipient: "ada@example.com", body: "Hello" } },
      secret: () => {
        throw new Error("was not provided");
      },
      binding: (() => db) as never,
    };
    // No adapters at all: the outbox is built in, for the executor and for the assembled node alike.
    const out = await createSendOutboundMessageExecutor({ adapters: {} })(ctx);
    expect(out.out).toMatchObject({ dispatched: true, delivered: false, note: OUTBOX_NOTE });
    const assembled = await executeSendOutboundMessage(ctx);
    expect(assembled.out).toMatchObject({ dispatched: true, delivered: false });
    expect(await listOutbox(db, WS_A)).toHaveLength(2);
  });

  it("the assembled node still fails NOT_CONFIGURED for a provider with no adapter", async () => {
    await new MessageDispatcherService(db).createChannel(WS_A, "email", "zeptomail", "noreply@example.com", {}, undefined, { workflowSendAllowed: true });
    const ctx = {
      nodeId: "n_send",
      workspaceId: WS_A,
      data: { channel: "email" },
      inputs: { in: { recipient: "ada@example.com", body: "Hello" } },
      secret: () => {
        throw new Error("was not provided");
      },
      binding: (() => db) as never,
    };
    await expect(executeSendOutboundMessage(ctx)).rejects.toThrow(/^NOT_CONFIGURED/);
    expect(await outboxRows()).toHaveLength(0);
  });
});

describe("outbox expiry and cap", () => {
  it("messages expire after 7 days: not listed, and deleted on the next store", async () => {
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    await storeInOutbox(db, WS_A, { kind: "test", recipient: "a@example.com", body: "old" }, t0);
    expect(await listOutbox(db, WS_A, {}, t0 + OUTBOX_TTL_MS - 1000)).toHaveLength(1);
    expect(await listOutbox(db, WS_A, {}, t0 + OUTBOX_TTL_MS + 1000)).toHaveLength(0);
    await storeInOutbox(db, WS_A, { kind: "test", recipient: "a@example.com", body: "new" }, t0 + OUTBOX_TTL_MS + 1000);
    const rows = (await outboxRows(WS_A)) as Array<{ body_text: string }>;
    expect(rows.map((r) => r.body_text)).toEqual(["new"]);
  });

  it(`at most ${OUTBOX_MAX_PER_SCOPE} messages are kept per workspace (the newest), and a full workspace never trims another`, async () => {
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    await storeInOutbox(db, WS_B, { kind: "test", recipient: "b@example.com", body: "b-only" }, t0);
    for (let i = 0; i < OUTBOX_MAX_PER_SCOPE + 5; i += 1) {
      await storeInOutbox(db, WS_A, { kind: "test", recipient: "a@example.com", body: `m${i}` }, t0 + i);
    }
    const rows = (await outboxRows(WS_A)) as Array<{ body_text: string }>;
    expect(rows).toHaveLength(OUTBOX_MAX_PER_SCOPE);
    const bodies = new Set(rows.map((r) => r.body_text));
    for (let i = 0; i < 5; i += 1) expect(bodies.has(`m${i}`)).toBe(false);
    expect(bodies.has(`m${OUTBOX_MAX_PER_SCOPE + 4}`)).toBe(true);
    expect(await outboxRows(WS_B)).toHaveLength(1);
  });
});

describe("GET /message-outbox is gated by the access key or a platform operator", () => {
  beforeEach(async () => {
    await storeTransactional(db, { kind: "password-reset", recipient: "Ada@Example.com", subject: "Reset", body: "secret-link-body", userId: "usr_ada" });
    await storeInOutbox(db, WS_A, { kind: "channel", recipient: "bob@example.com", body: "workspace-a-body" });
  });

  it("without the key or an operator it answers exactly as an unmounted path does (no body, no hint)", async () => {
    const app = appFor();
    const unmounted = await get(app, "/api/no-such-route");
    const variants = [
      await get(app, "/api/message-outbox"),
      await get(app, "/api/message-outbox", { "x-poc-key": "wrong-key-wrong-key-wrong" }),
      await get(app, "/api/message-outbox", { "x-poc-key": "" }),
      await get(app, "/api/message-outbox?workspaceId=ws_outbox_alpha"),
      await get(appFor({ uid: "usr_someone" }), "/api/message-outbox"),
      // A workspace owner is not a platform operator.
      await get(appFor({ uid: "usr_owner" }, { id: WS_A, role: "owner" }), `/api/message-outbox?workspaceId=${WS_A}`),
    ];
    expect(unmounted.status).toBe(404);
    for (const res of variants) {
      expect(res.status).toBe(unmounted.status);
      expect(res.text).toBe(unmounted.text);
      expect(res.text).not.toContain("secret-link-body");
      expect(res.text).not.toContain("workspace-a-body");
    }
  });

  it("a configured key shorter than 16 characters opens nothing, even when sent back exactly", async () => {
    const res = await get(appFor(), "/api/message-outbox", { "x-poc-key": "short-key" }, { POC_ACCESS_KEY: "short-key" });
    expect(res.status).toBe(404);
    const none = await get(appFor(), "/api/message-outbox", { "x-poc-key": "undefined" }, { POC_ACCESS_KEY: undefined });
    expect(none.status).toBe(404);
  });

  it("with the access key: the app's own transactional mail, filtered by recipient in any letter case, never cached", async () => {
    const res = await get(appFor(), "/api/message-outbox?recipient=ada@example.com", { "x-poc-key": ACCESS_KEY });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = JSON.parse(res.text) as {
      outbox: { scope: string; delivered: boolean; note: string };
      transactional: { provider: string; ready: boolean };
      messages: Array<{ kind: string; body: string }>;
    };
    expect(body.outbox).toEqual({ scope: "platform", delivered: false, note: OUTBOX_NOTE });
    expect(body.transactional).toEqual({ provider: "outbox", ready: true, delivered: false });
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]).toMatchObject({ kind: "password-reset", body: "secret-link-body" });
    expect(res.text).not.toContain("workspace-a-body");
    const other = await get(appFor(), "/api/message-outbox?recipient=nobody@example.com", { "x-poc-key": ACCESS_KEY });
    expect((JSON.parse(other.text) as { messages: unknown[] }).messages).toHaveLength(0);
  });

  it("a platform operator's session reads it too, and ?workspaceId= reads that workspace's outbox only", async () => {
    const res = await get(appFor({ uid: OPERATOR }), `/api/message-outbox?workspaceId=${WS_A}`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text) as { outbox: { scope: string }; messages: Array<{ body: string }> };
    expect(body.outbox.scope).toBe("workspace");
    expect(body.messages.map((m) => m.body)).toEqual(["workspace-a-body"]);
    const b = await get(appFor({ uid: OPERATOR }), `/api/message-outbox?workspaceId=${WS_B}`);
    expect((JSON.parse(b.text) as { messages: unknown[] }).messages).toHaveLength(0);
  });

  it("a refused caller never reaches the limiter: request after request is the same 404; an allowed reader is limited", async () => {
    // The limiter counts in fixed 60 s windows aligned to the epoch. On the real clock the reads can straddle a window
    // edge, split their count across two windows and never reach the limit (CI: "expected 200 to be 429"). Date is held
    // inside one window for this test.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 5, 30));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const app = appFor();
    const unmounted = await get(app, "/api/no-such-route");
    for (let i = 0; i < OUTBOX_READS_PER_MINUTE + 5; i += 1) {
      const res = await get(app, "/api/message-outbox", { "x-forwarded-for": "198.51.100.9" });
      expect(res.status).toBe(404);
      expect(res.text).toBe(unmounted.text);
    }
    expect(await db.prepare("SELECT COUNT(*) AS n FROM px_rate_limits").first<{ n: number }>()).toEqual({ n: 0 });
    const statuses: number[] = [];
    for (let i = 0; i < OUTBOX_READS_PER_MINUTE + 1; i += 1) {
      statuses.push((await get(app, "/api/message-outbox", { "x-poc-key": ACCESS_KEY, "x-forwarded-for": "198.51.100.9" })).status);
    }
    expect(statuses.slice(0, OUTBOX_READS_PER_MINUTE).every((s) => s === 200)).toBe(true);
    expect(statuses[OUTBOX_READS_PER_MINUTE]).toBe(429);
  });

  it("GET /message-outbox/status is gated the same way and answers 503 while a configured provider cannot send", async () => {
    expect((await get(appFor(), "/api/message-outbox/status")).status).toBe(404);
    const ok = await get(appFor(), "/api/message-outbox/status", { "x-poc-key": ACCESS_KEY });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ transactional: { provider: "outbox", ready: true, delivered: false } });
    const broken = await get(
      appFor(),
      "/api/message-outbox/status",
      { "x-poc-key": ACCESS_KEY },
      { PX_EMAIL_PROVIDER: "zeptomail", PX_EMAIL_FROM: "noreply@example.com" },
    );
    expect(broken.status).toBe(503);
    expect(JSON.parse(broken.text)).toMatchObject({ transactional: { provider: "zeptomail", ready: false, problem: "PX_EMAIL_CREDENTIALS_MISSING" } });
    const unknown = await get(appFor(), "/api/message-outbox/status", { "x-poc-key": ACCESS_KEY }, { PX_EMAIL_PROVIDER: "sendgridx" });
    expect(unknown.status).toBe(503);
    expect(JSON.parse(unknown.text).transactional.problem).toMatch(/^UNKNOWN_PROVIDER/);
  });

  it("bad parameters are refused 400 (only for a caller who may read)", async () => {
    const key = { "x-poc-key": ACCESS_KEY };
    for (const query of [
      "workspaceId=platform:transactional",
      "workspaceId=" + "x".repeat(65),
      "limit=0",
      "limit=51",
      "limit=abc",
      "recipient=" + "a".repeat(256),
    ]) {
      const res = await get(appFor(), `/api/message-outbox?${query}`, key);
      expect(res.status, query).toBe(400);
    }
  });
});

describe("the transactional-email capability", () => {
  it("by default stores the mail in the transactional outbox (with its user), says it was not delivered, and never logs the body", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const result = await transactionalEmail.send(
      { DB: db },
      {
        to: "ada@example.com",
        subject: "Reset your password",
        text: "link https://app.example.test/#reset-token=SECRETTOKEN",
        kind: "password-reset",
        userId: "usr_ada",
      },
    );
    expect(result).toMatchObject({ status: "stored", delivered: false });
    const rows = (await transactionalRows()) as Array<{ kind: string; body_text: string; user_id: string | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "password-reset", user_id: "usr_ada" });
    expect(await outboxRows()).toHaveLength(0);
    expect(rows[0]!.body_text).toContain("SECRETTOKEN");
    const logged = info.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toMatch(/stored, not delivered/);
    expect(logged).not.toContain("SECRETTOKEN");
    expect(logged).not.toContain("ada@example.com");
  });

  it("transactional mail expires after 24 hours (personal data holding live links)", async () => {
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    await storeTransactional(db, { kind: "magic-link", recipient: "a@example.com", subject: "s", body: "old" }, t0);
    expect(await listTransactional(db, {}, t0 + TRANSACTIONAL_OUTBOX_TTL_MS - 1000)).toHaveLength(1);
    expect(await listTransactional(db, {}, t0 + TRANSACTIONAL_OUTBOX_TTL_MS + 1000)).toHaveLength(0);
    await storeTransactional(db, { kind: "magic-link", recipient: "a@example.com", subject: "s", body: "new" }, t0 + TRANSACTIONAL_OUTBOX_TTL_MS + 1000);
    expect(((await transactionalRows()) as Array<{ body_text: string }>).map((r) => r.body_text)).toEqual(["new"]);
    expect(TRANSACTIONAL_OUTBOX_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("PX_EMAIL_PROVIDER=zeptomail selects the built-in ZeptoMail adapter: with its settings it sends there, the outbox stays empty", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const zepto = createZeptoMailAdapter({
      resolveHost: null,
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ data: [{ message_id: "zm-123" }], request_id: "r-1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const mailer = createTransactionalEmail({ adapters: { zeptomail: zepto } });
    const env = {
      DB: db,
      PX_EMAIL_PROVIDER: "zeptomail",
      PX_EMAIL_FROM: "noreply@example.com",
      PX_EMAIL_CONFIG: JSON.stringify({ region: "in" }),
      PX_EMAIL_CREDENTIALS: JSON.stringify({ apiKey: "zoho-test-key" }),
    };
    expect(mailer.status(env)).toEqual({ provider: "zeptomail", ready: true, delivered: true });
    const result = await mailer.send(env, { to: "ada@example.com", subject: "Hi", text: "Hello", kind: "password-reset" });
    expect(result).toMatchObject({ status: "sent", delivered: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.zeptomail.in/v1.1/email");
    expect(await transactionalRows()).toHaveLength(0);
    // The default export registers the same built-in adapter: with no credentials it is reported, never silent.
    expect(
      transactionalEmail.status({ DB: db, PX_EMAIL_PROVIDER: "zeptomail", PX_EMAIL_FROM: "noreply@example.com", PX_EMAIL_CONFIG: '{"region":"in"}' }),
    ).toEqual({
      provider: "zeptomail",
      ready: false,
      delivered: false,
      problem: "PX_EMAIL_CREDENTIALS_MISSING",
    });
  });

  it("a real provider configured: delivered through its adapter, the outbox stays empty", async () => {
    const adapter = new MockDeliveryAdapter();
    const mailer = createTransactionalEmail({ adapters: { mockmail: adapter } });
    const result = await mailer.send(
      { DB: db, PX_EMAIL_PROVIDER: "mockmail", PX_EMAIL_FROM: "noreply@example.com", PX_EMAIL_CREDENTIALS: JSON.stringify({ apiKey: "k-123" }) },
      { to: "ada@example.com", subject: "Hi", text: "Hello", kind: "magic-link" },
    );
    expect(result).toMatchObject({ status: "sent", delivered: true });
    expect(adapter.sentMessages).toHaveLength(1);
    expect(adapter.sentMessages[0]!.channel).toMatchObject({ sender_address: "noreply@example.com", provider: "mockmail" });
    expect(adapter.sentMessages[0]!.credentials).toEqual({ apiKey: "k-123" });
    expect(await outboxRows()).toHaveLength(0);
    expect(await transactionalRows()).toHaveLength(0);
  });

  it("a provider that fails, or one unknown or incomplete, sends nothing, logs why, and never falls back to the outbox", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = new MockDeliveryAdapter();
    failing.shouldFail = true;
    const mailer = createTransactionalEmail({ adapters: { mockmail: failing }, from: "noreply@example.com", credentials: { apiKey: "k-1" } });
    const email = { to: "ada@example.com", subject: "Hi", text: "Hello", kind: "password-reset" };
    expect(await mailer.send({ DB: db, PX_EMAIL_PROVIDER: "mockmail" }, email)).toMatchObject({ status: "failed", delivered: false });
    expect(await mailer.send({ DB: db, PX_EMAIL_PROVIDER: "zeptomail" }, email)).toMatchObject({ status: "not-configured", delivered: false });
    expect(await transactionalEmail.send({ DB: db, PX_EMAIL_PROVIDER: "zeptomail" }, email)).toMatchObject({ status: "not-configured" });
    expect(await transactionalEmail.send({ DB: db, PX_EMAIL_PROVIDER: "nosuchmail" }, email)).toMatchObject({ status: "not-configured" });
    expect(errors.mock.calls.map((a) => a.join(" ")).join("\n")).toMatch(/NOT sent: provider "nosuchmail" is not configured: UNKNOWN_PROVIDER/);
    // No sender address for a real provider: not configured.
    expect(
      await createTransactionalEmail({ adapters: { mockmail: new MockDeliveryAdapter() } }).send({ DB: db, PX_EMAIL_PROVIDER: "mockmail" }, email),
    ).toMatchObject({
      status: "not-configured",
    });
    // The test-only mock is refused in production.
    expect(await mailer.send({ DB: db, PX_EMAIL_PROVIDER: "mockmail", PX_ENVIRONMENT: "production" }, email)).toMatchObject({ status: "not-configured" });
    expect(await outboxRows()).toHaveLength(0);
    expect(await transactionalRows()).toHaveLength(0);
  });

  it("refuses a header break or a second recipient, and a database-less env, without storing anything", async () => {
    const base = { subject: "Hi", text: "Hello", kind: "password-reset" };
    expect(await transactionalEmail.send({ DB: db }, { ...base, to: "a@example.com\r\nBcc: b@example.com" })).toMatchObject({ status: "failed" });
    expect(await transactionalEmail.send({ DB: db }, { ...base, to: "a@example.com, b@example.com" })).toMatchObject({ status: "failed" });
    expect(await transactionalEmail.send({ DB: db }, { ...base, to: "a@example.com", subject: "x\nBcc: y" })).toMatchObject({ status: "failed" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await transactionalEmail.send({}, { ...base, to: "a@example.com" })).toMatchObject({ status: "not-configured" });
    expect(await transactionalRows()).toHaveLength(0);
  });
});

describe("manifest (story 3.3)", () => {
  it("provides transactional-email with its export, declares the outbox table and its read route, and keeps secrets optional", () => {
    expect(manifest.provides).toContain("transactional-email");
    expect(manifest.worker.capabilityExports).toEqual({ "transactional-email": ["transactionalEmail"] });
    expect(manifest.migrations).toContain("migrations/0003_outbox.sql");
    expect(manifest.routePrefixes).toContain("message-outbox");
    expect(manifest.workspaceData.tables).toContainEqual({ table: "msg_outbox" });
    expect(manifest.privacy.tables.msg_outbox).toEqual({ subject: "workspace", erase: "delete", export: true });
    expect(manifest.globalTables).toContainEqual(expect.objectContaining({ table: "msg_transactional_outbox" }));
    expect(manifest.privacy.tables.msg_transactional_outbox).toMatchObject({
      subject: "user",
      userColumn: "user_id",
      platformWide: true,
      erase: "retain",
      export: true,
    });
    expect(manifest.privacy.tables.msg_transactional_outbox.retainReason).toMatch(/24 hours/);
    expect(manifest.secrets).toEqual(
      ["PX_CHANNEL_CREDENTIALS_KEY", "PX_EMAIL_PROVIDER", "PX_EMAIL_FROM", "PX_EMAIL_CONFIG", "PX_EMAIL_CREDENTIALS"].map((name) => ({ name, optional: true })),
    );
    // The read route has no manifest limiter: it limits allowed readers itself, after its gate.
    expect(manifest.rateLimits.some((r) => r.path.startsWith("/message-outbox"))).toBe(false);
    // The read route is outside the workspace guard (it has its own gate), and the /messages paths stay guarded.
    expect(manifest.worker.routes[0]!.guardPaths).toEqual(["/api/messages", "/api/messages/*"]);
    expect(manifest.ui.maturityReason).not.toMatch(/NOT_CONFIGURED/);
  });
});
