// Story 4.27: the generated /readyz shows how sign-in email goes out (omnichannel-outbound's worker.readyz hook). Run against the assembled max-compatible app
// (omnichannel-outbound provides transactional-email) in workerd: with no provider the email field says mail is only
// stored in the outbox, with a ready provider it says delivered, with a broken one it names only the problem; the
// status code, ok and checks are the same in all three, and no secret or address appears. The two-brick app, which has
// no email brick, gets no email field.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { SECRET_VALUE_PATTERNS } from "@tangebricks/telemetry";
import { resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/max-compatible/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/max-compatible/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const twoBrick = Object.values(import.meta.glob("../../../out/two-brick/src/index.ts", { eager: true }) as Record<string, { default: App }>)[0]?.default;
const db = env.DB as unknown as D1Like;

const SENDER = "noreply@mail.example.com";
const API_KEY = "zoho-enczapikey-secret-0123456789";

async function readyz(target: App, extra: Record<string, unknown>) {
  const res = await target.fetch(new Request("http://localhost/readyz"), { ...(env as unknown as Record<string, unknown>), ...extra });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as { ok: boolean; checks: unknown; email?: Record<string, unknown> } };
}

describe("/readyz email field (story 4.27)", () => {
  beforeAll(async () => {
    expect(app, "out/max-compatible/src/index.ts was not assembled").toBeDefined();
    await resetAndMigrate(db, sql);
  });

  test("outbox-only, ready and broken: the email field differs, the status code, ok and checks do not", async () => {
    const outbox = await readyz(app!, {});
    expect(outbox.body.email).toEqual({
      provider: "outbox",
      delivered: false,
      warning: "sign-in email is stored in the outbox, not delivered; set PX_EMAIL_PROVIDER",
    });

    const fakeBinding = { send: async () => ({ messageId: "never-called" }) };
    const ready = await readyz(app!, { PX_EMAIL_PROVIDER: "cloudflare", PX_EMAIL_FROM: SENDER, EMAIL: fakeBinding });
    expect(ready.body.email).toEqual({ provider: "cloudflare", delivered: true });

    const broken = await readyz(app!, { PX_EMAIL_PROVIDER: "cloudflare", PX_EMAIL_FROM: SENDER });
    expect(broken.body.email).toEqual({ provider: "cloudflare", delivered: false, problem: "EMAIL_BINDING_MISSING" });

    const zepto = await readyz(app!, {
      PX_EMAIL_PROVIDER: "zeptomail",
      PX_EMAIL_FROM: SENDER,
      PX_EMAIL_CONFIG: '{"region":"in"}',
      PX_EMAIL_CREDENTIALS: JSON.stringify({ apiKey: API_KEY }),
    });
    expect(zepto.body.email).toEqual({ provider: "zeptomail", delivered: true });

    for (const answer of [ready, broken, zepto]) {
      expect(answer.status).toBe(outbox.status);
      expect(answer.body.ok).toBe(outbox.body.ok);
      expect(answer.body.checks).toEqual(outbox.body.checks);
      expect(answer.text).not.toContain(SENDER);
      expect(answer.text).not.toContain(API_KEY);
      for (const pattern of SECRET_VALUE_PATTERNS) expect(answer.text).not.toMatch(pattern);
    }
  });

  test("an app with no transactional-email brick has no email field", async () => {
    expect(twoBrick, "out/two-brick/src/index.ts was not assembled").toBeDefined();
    const res = await twoBrick!.fetch(new Request("http://localhost/readyz"), { DB: db });
    expect(Object.keys((await res.json()) as object).sort()).toEqual(["checks", "ok"]);
  });
});
