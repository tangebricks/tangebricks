// The made app in workerd, a person with a mailbox and an authenticator app, and what every screen has to keep to.
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test as base, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { ASSETS_CONFIG } from "@tangebricks/assembler/assets";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { LOCAL_RATE_LIMIT_BUCKETS } from "../../create/src/index.ts";
import { makeApp } from "./made-app.ts";

export { expect };
export const PASSWORD = "correct-horse-battery-staple-9";
const OUTBOX_KEY = "e2e-only-access-key-0123456789";

export interface App {
  url: string;
  db: D1Like;
  /** The newest email to this address, of this kind. */
  mail(to: string, kind: string): Promise<string>;
}

export const test = base.extend<object, { app: App }>({
  app: [
    async ({ browserName: _ }, use, worker) => {
      const folder = makeApp(`account-e2e-${worker.project.name}`, "paid");
      const bundle = await build({
        entryPoints: [join(folder, "src", "index.ts")],
        bundle: true,
        write: false,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        conditions: ["workerd", "worker", "browser"],
        external: ["node:*", "cloudflare:*"],
        logLevel: "error",
      });
      const wrangler = JSON.parse(readFileSync(join(folder, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
        compatibility_date: string;
        compatibility_flags?: string[];
      };
      const { run_worker_first, ...assetConfig } = ASSETS_CONFIG;
      const mf = new Miniflare(
        convertV4MiniflareOptions({
          modules: [{ type: "ESModule", path: "index.js", contents: bundle.outputFiles[0]!.text }],
          compatibilityDate: wrangler.compatibility_date,
          compatibilityFlags: wrangler.compatibility_flags ?? [],
          d1Databases: ["DB"],
          assets: { directory: join(folder, "public"), binding: "ASSETS", run_worker_first, routerConfig: { has_user_worker: true }, assetConfig },
          host: "127.0.0.1",
          port: 0,
          bindings: {
            POC_ACCESS_KEY: OUTBOX_KEY,
            BETTER_AUTH_SECRET: "e2e-only-better-auth-secret-0123456789abcdef",
            // Everybody here comes from one address.
            PX_RATE_LIMITS: JSON.stringify(Object.fromEntries(LOCAL_RATE_LIMIT_BUCKETS.map((bucket) => [bucket, { limit: 1000, windowSeconds: 60 }]))),
          },
        } as never),
      );
      const url = new URL((await mf.ready).href).origin;
      const db = (await mf.getD1Database("DB")) as unknown as D1Like;
      for (const file of readdirSync(join(folder, "migrations")).sort()) await applyMigration(db, readFileSync(join(folder, "migrations", file), "utf8"));
      const mail = async (to: string, kind: string) => {
        const answer = await fetch(`${url}/api/message-outbox?recipient=${encodeURIComponent(to)}`, { headers: { "x-poc-key": OUTBOX_KEY } });
        const { messages } = (await answer.json()) as { messages: Array<{ kind?: string; body?: string }> };
        const found = messages.find((message) => message.kind === kind)?.body;
        if (!found) throw new Error(`no ${kind} mail; there is ${messages.map((message) => message.kind).join(", ") || "none"}`);
        return found;
      };
      await use({ url, db, mail });
      await mf.dispose();
    },
    { scope: "worker", timeout: 180_000 },
  ],
});

export const newEmail = (): string => `p${randomBytes(6).toString("hex")}@example.test`;

/**
 * The code an authenticator app shows for this key (RFC 6238: SHA-1, 30 seconds, 6 digits). The app takes each step once,
 * so each use needs a later one: -1, 0, 1.
 */
export function codeOf(key: string, later: -1 | 0 | 1): string {
  const bits = [...key.replace(/\s/g, "")].map((letter) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter).toString(2).padStart(5, "0")).join("");
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + later));
  const mac = createHmac("sha1", Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2))))
    .update(step)
    .digest();
  const code = mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff;
  return (code % 1_000_000).toString().padStart(6, "0");
}

export const heading = (page: Page, name: string) => expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();

/** Makes an account by the API and signs this browser in. */
export async function person(app: App, page: Page, options: { proven?: boolean } = {}): Promise<string> {
  const email = newEmail();
  const made = await page.request.post(`${app.url}/api/auth/signup`, { data: { email, password: PASSWORD, displayName: "Pat" }, headers: { origin: app.url } });
  expect(made.ok(), await made.text()).toBe(true);
  if (options.proven) await app.db.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?').bind(email).run();
  return email;
}

/** Types the email and the password, and sends them. */
export async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** On this screen nothing sticks out sideways (at 320 px too), axe finds nothing, and no secret is in the address or stored. */
export async function looksRight(page: Page, name: string, secrets: readonly string[] = []): Promise<void> {
  await expect(page.getByText("Loading…")).toHaveCount(0);
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map((violation) => `${violation.id}: ${violation.nodes[0]?.html}`),
    name,
  ).toEqual([]);
  await page.screenshot({ path: `${test.info().project.outputDir}-shots/${test.info().project.name}/${name}.png`, fullPage: true });
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${name} at 320 px`).toBeLessThanOrEqual(0);
  await page.setViewportSize(size);
  const kept = await page.evaluate(() => JSON.stringify([location.href, { ...localStorage }, { ...sessionStorage }, document.cookie, history.state]));
  for (const secret of secrets) expect(kept, name).not.toContain(secret);
}
