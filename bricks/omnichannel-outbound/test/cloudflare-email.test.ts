import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration3 from "../migrations/0003_outbox.sql?raw";
import { EMAIL_BINDING_MISSING, OUTBOX_ONLY_WARNING, createTransactionalEmail, sendWithCloudflare, transactionalEmail } from "../src/index.ts";
import type { SendEmailBinding } from "../src/index.ts";

// Story 4.27: the built-in `cloudflare` provider (Cloudflare Email Sending's send_email binding) and the readiness
// /readyz shows. The binding is a fake: no mail leaves the test.

const db = env.DB as D1Like;
const transactionalRows = async () => (await db.prepare("SELECT * FROM msg_transactional_outbox").all()).results ?? [];
const SIGN_IN = { to: "ada@example.com", subject: "Your sign-in code", text: "Your code is 123456", kind: "sign-in-code" };

/** A fake send_email binding that records each message and answers like Cloudflare's (or throws `failWith`). */
function fakeBinding(failWith?: unknown): SendEmailBinding & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    sent,
    async send(message) {
      sent.push(message);
      if (failWith !== undefined) throw failWith;
      return { messageId: "cf-msg-1" };
    },
  };
}

const serviceError = (code: string) => Object.assign(new Error(`${code}: details that must not be logged`), { code });

beforeEach(async () => {
  expect.hasAssertions();
  await db.prepare("DROP TABLE IF EXISTS msg_transactional_outbox").run();
  await db.prepare("DROP TABLE IF EXISTS msg_outbox").run();
  await applyMigration(db, migration3);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PX_EMAIL_PROVIDER=cloudflare (story 4.27)", () => {
  it("sends a sign-in mail to the binding once, with from, to, subject and text, and needs no PX_EMAIL_CREDENTIALS", async () => {
    const binding = fakeBinding();
    const appEnv = { DB: db, PX_EMAIL_PROVIDER: "cloudflare", PX_EMAIL_FROM: "noreply@mail.example.com", EMAIL: binding };
    expect(transactionalEmail.status(appEnv)).toEqual({ provider: "cloudflare", ready: true, delivered: true });
    expect(transactionalEmail.readiness(appEnv)).toEqual({ provider: "cloudflare", delivered: true });
    const result = await transactionalEmail.send(appEnv, SIGN_IN);
    expect(result).toEqual({ status: "sent", externalId: "cf-msg-1", delivered: true });
    expect(binding.sent).toEqual([{ from: "noreply@mail.example.com", to: "ada@example.com", subject: "Your sign-in code", text: "Your code is 123456" }]);
    expect(await transactionalRows()).toHaveLength(0);
  });

  it("uses PX_EMAIL_CONFIG's fromName as the display name, and refuses an unusable one", async () => {
    const binding = fakeBinding();
    const base = { DB: db, PX_EMAIL_PROVIDER: "cloudflare", PX_EMAIL_FROM: "noreply@mail.example.com", EMAIL: binding };
    expect(await transactionalEmail.send({ ...base, PX_EMAIL_CONFIG: '{"fromName":"Acme"}' }, SIGN_IN)).toMatchObject({ status: "sent" });
    expect(binding.sent[0]).toMatchObject({ from: { email: "noreply@mail.example.com", name: "Acme" } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = { ...base, PX_EMAIL_CONFIG: JSON.stringify({ fromName: "Acme\r\nBcc: x@example.com" }) };
    expect(transactionalEmail.status(bad)).toMatchObject({ ready: false, problem: "PX_EMAIL_CONFIG_REFUSED" });
    expect(await transactionalEmail.send(bad, SIGN_IN)).toMatchObject({ status: "not-configured" });
    expect(binding.sent).toHaveLength(1);
  });

  it("with no binding: status names the binding problem, the send is refused, and nothing goes to the outbox", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const appEnv = { DB: db, PX_EMAIL_PROVIDER: "cloudflare", PX_EMAIL_FROM: "noreply@mail.example.com" };
    expect(transactionalEmail.status(appEnv)).toEqual({ provider: "cloudflare", ready: false, delivered: false, problem: EMAIL_BINDING_MISSING });
    expect(transactionalEmail.readiness(appEnv)).toEqual({ provider: "cloudflare", delivered: false, problem: "EMAIL_BINDING_MISSING" });
    expect(await transactionalEmail.send(appEnv, SIGN_IN)).toEqual({ status: "not-configured", error: "EMAIL_BINDING_MISSING", delivered: false });
    // A binding of the wrong shape (no send function) is no binding.
    expect(transactionalEmail.status({ ...appEnv, EMAIL: { fetch() {} } })).toMatchObject({ problem: EMAIL_BINDING_MISSING });
    expect(await transactionalRows()).toHaveLength(0);
    expect(errors.mock.calls.join("\n")).not.toContain("123456");
  });

  it("with the binding but no PX_EMAIL_FROM: not configured, nothing sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const binding = fakeBinding();
    const appEnv = { DB: db, PX_EMAIL_PROVIDER: "cloudflare", EMAIL: binding };
    expect(transactionalEmail.status(appEnv)).toMatchObject({ ready: false, problem: "PX_EMAIL_FROM_MISSING_OR_INVALID" });
    expect(await transactionalEmail.send(appEnv, SIGN_IN)).toMatchObject({ status: "not-configured" });
    expect(binding.sent).toHaveLength(0);
  });

  it("a binding error is a failed send with the binding's code, logged without the body or the error text", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const binding = fakeBinding(serviceError("E_RECIPIENT_PLAN_RESTRICTED"));
    const appEnv = { DB: db, PX_EMAIL_PROVIDER: "cloudflare", PX_EMAIL_FROM: "noreply@mail.example.com", EMAIL: binding };
    expect(await transactionalEmail.send(appEnv, SIGN_IN)).toEqual({ status: "failed", error: "CLOUDFLARE_E_RECIPIENT_PLAN_RESTRICTED", delivered: false });
    expect(binding.sent).toHaveLength(1);
    const logged = errors.mock.calls.map((a) => a.join(" ")).join("\n");
    expect(logged).toMatch(/failed through cloudflare: CLOUDFLARE_E_RECIPIENT_PLAN_RESTRICTED/);
    expect(logged).not.toContain("123456");
    expect(logged).not.toContain("details that must not be logged");
    expect(await transactionalRows()).toHaveLength(0);
  });

  it("maps every way the binding can answer to a short code", async () => {
    const mail = { from: "noreply@mail.example.com", to: "ada@example.com", subject: "s", text: "t" };
    expect(await sendWithCloudflare(fakeBinding(serviceError("E_SENDER_DOMAIN_NOT_AVAILABLE")), mail)).toEqual({
      status: "failed",
      error: "CLOUDFLARE_E_SENDER_DOMAIN_NOT_AVAILABLE",
    });
    expect(await sendWithCloudflare(fakeBinding(new TypeError("no recipients")), mail)).toEqual({ status: "failed", error: "CLOUDFLARE_INVALID_MESSAGE" });
    expect(await sendWithCloudflare(fakeBinding(serviceError("not a code")), mail)).toEqual({ status: "failed", error: "CLOUDFLARE_SEND_ERROR" });
    expect(await sendWithCloudflare(fakeBinding("thrown string"), mail)).toEqual({ status: "failed", error: "CLOUDFLARE_SEND_ERROR" });
    const noId: SendEmailBinding = { send: async () => ({}) };
    expect(await sendWithCloudflare(noId, mail)).toEqual({ status: "failed", error: "CLOUDFLARE_NO_MESSAGE_ID" });
  });
});

describe("readiness: what /readyz shows about email (story 4.27)", () => {
  it("outbox-only carries the warning; a ready provider none; a broken one only its problem's name", () => {
    expect(transactionalEmail.readiness({ DB: db })).toEqual({ provider: "outbox", delivered: false, warning: OUTBOX_ONLY_WARNING });
    expect(OUTBOX_ONLY_WARNING).toBe("sign-in email is stored in the outbox, not delivered; set PX_EMAIL_PROVIDER");
    const zepto = {
      DB: db,
      PX_EMAIL_PROVIDER: "zeptomail",
      PX_EMAIL_FROM: "noreply@example.com",
      PX_EMAIL_CONFIG: '{"region":"in"}',
      PX_EMAIL_CREDENTIALS: '{"apiKey":"zoho-secret-key-123"}',
    };
    expect(transactionalEmail.readiness(zepto)).toEqual({ provider: "zeptomail", delivered: true });
    const broken = transactionalEmail.readiness({ ...zepto, PX_EMAIL_CREDENTIALS: undefined });
    expect(broken).toEqual({ provider: "zeptomail", delivered: false, problem: "PX_EMAIL_CREDENTIALS_MISSING" });
    // An unknown provider: the typed text is not echoed, and the problem is its name only.
    expect(transactionalEmail.readiness({ DB: db, PX_EMAIL_PROVIDER: "ada@example.com" })).toEqual({
      provider: "unknown",
      delivered: false,
      problem: "UNKNOWN_PROVIDER",
    });
    for (const shown of [transactionalEmail.readiness(zepto), broken]) {
      expect(JSON.stringify(shown)).not.toMatch(/noreply@example\.com|zoho-secret-key-123/);
    }
  });

  it("never throws", () => {
    const mailer = createTransactionalEmail();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("boom");
        },
      },
    );
    expect(mailer.readiness(hostile)).toEqual({ provider: "unknown", delivered: false, problem: "EMAIL_STATUS_ERROR" });
  });
});
