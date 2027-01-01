import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { assemble } from "@tangebricks/assembler";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { catalog } from "../../assembler/catalog.generated.ts";
import { TWO_BRICK_BLUEPRINT } from "../../../test/support/blueprints.ts";
import { OUT_DIR, writeProject } from "../../../test/support/emitted.ts";
import { PublicModeRefusedError, bundleWorker, resolvePublicMode } from "../src/bundle.ts";
import type { WorkerBundle } from "../src/bundle.ts";
import { KEY_HEADER } from "../src/worker/gate.ts";
import { WORKFLOW_RUNS_PATH } from "../src/worker/proof-routes.ts";
import referenceBlueprint from "../../../presets/reference-ai-saas.blueprint.json" with { type: "json" };
import { SoftwareAuthenticator } from "../../../bricks/core-auth/test/support/software-authenticator.ts";
import type { CreationOptionsJSON, RequestOptionsJSON } from "../../../bricks/core-auth/test/support/software-authenticator.ts";

// Story 3.1: the bundled reference app (core-auth identity) is built in public mode with its public/ folder as assets, and
// the uploaded script itself, run in real workerd, serves sign-up without the key while the deploy's routes keep needing
// it. The stub identity is never bundled public.

const KEY = "public-bundle-key-0123456789abcdef";
const dir = (name: string) => join(OUT_DIR, "public-bundle", name);
let referenceFiles: Record<string, string>;
let bundle: WorkerBundle;
let mf: Miniflare;

beforeAll(async () => {
  const assembled = assemble(referenceBlueprint, catalog);
  if (!assembled.ok) throw new Error(assembled.errors.join("; "));
  referenceFiles = assembled.files;
  rmSync(dir("reference"), { recursive: true, force: true });
  await writeProject(dir("reference"), referenceFiles);
  bundle = await bundleWorker({ projectDir: dir("reference"), environment: "preview", resolveRepoBricks: true });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.code,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: bundle.compatibilityFlags,
      d1Databases: ["DB"],
      // Story 6.18: PX_APP_BASE_URL is what Studio binds on deploy; passkeys are bound to its host.
      bindings: { POC_ACCESS_KEY: KEY, BETTER_AUTH_SECRET: "public-bundle-better-auth-secret-0123456789", PX_APP_BASE_URL: "http://deployed.invalid" },
    }),
  );
  const db = (await mf.getD1Database("DB")) as unknown as D1Like;
  for (const [path, sql] of Object.entries(referenceFiles).sort(([a], [b]) => (a < b ? -1 : 1)))
    if (path.startsWith("migrations/")) await applyMigration(db, sql);
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("the reference app's bundle", () => {
  test("is built in public mode and carries the public/ folder as assets, with a hash", () => {
    expect(bundle.publicMode).toBe(true);
    expect(bundle.assets?.map((a) => a.path).sort()).toEqual(["/app.js", "/common.js", "/index.html", "/styles.css", "/workspace.js"]);
    expect(bundle.assetsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.compatibilityFlags).toEqual(["nodejs_compat", "global_fetch_strictly_public"]);
    expect(bundle.code).toContain("publicMode: true");
  });

  test("the uploaded script, in workerd: sign-up and the identity guard answer without the key; the deploy's routes do not", async () => {
    const origin = "http://deployed.invalid";
    const call = (path: string, init: RequestInit = {}) => mf.dispatchFetch(`${origin}${path}`, init as never) as unknown as Promise<Response>;
    expect((await call("/healthz")).status).toBe(200);
    expect((await call("/api/workspaces")).status).toBe(401);
    // Story 6.17: the reference app runs core-auth's "free" profile: a password sign-up is refused (403
    // PASSWORDS_DISABLED) and sign-up is by emailed code, whose send answers without the key.
    const passwordSignUp = await call("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email: "bundle@example.test", password: "bundle-pass-123456", name: "Bundle" }),
    });
    expect(passwordSignUp.status).toBe(403);
    const signUp = await call("/api/auth/email-otp/send-verification-otp", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email: "bundle@example.test", type: "sign-in" }),
    });
    expect(signUp.status).toBe(200);
    for (const path of [WORKFLOW_RUNS_PATH, "/__px/events", "/poc/wallet", "/readyz", "/demo"]) {
      expect((await call(path, { method: path === WORKFLOW_RUNS_PATH ? "POST" : "GET" })).status, path).toBe(401);
    }
    // with the key the probe reaches the project (503 here only because this test applied no _projectx_migrations record)
    expect((await call("/readyz", { headers: { [KEY_HEADER]: KEY } })).status).not.toBe(401);
  });
});

// Story 6.18: @better-auth/passkey (SimpleWebAuthn, its CBOR and ASN.1 stack) runs in workerd inside the bundled reference
// app: a software authenticator (ES256, WebCrypto) registers a passkey from a code-signed-in session, and the passkey
// alone then signs in. The server-side verification is the real one.
describe("passkeys in the bundled reference app (workerd)", () => {
  const origin = "http://deployed.invalid";
  const jar = new Map<string, string>();
  async function call(method: string, path: string, body?: unknown, key = false) {
    // Its own client address: Better Auth's per-address limiter (3 code sends a minute) does not count the other tests' sends.
    const headers: Record<string, string> = { origin, "cf-connecting-ip": "203.0.113.50" };
    if (jar.size > 0) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    if (body !== undefined) headers["content-type"] = "application/json";
    if (key) headers[KEY_HEADER] = KEY;
    const res = (await mf.dispatchFetch(`${origin}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    } as never)) as unknown as Response;
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const at = pair!.indexOf("=");
      const value = pair!.slice(at + 1).trim();
      if (!value || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) jar.delete(pair!.slice(0, at).trim());
      else jar.set(pair!.slice(0, at).trim(), value);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { status: res.status, json };
  }

  test("sign up by code, register a passkey, sign out, sign in with the passkey", async () => {
    const email = "bundle-passkey@example.test";
    expect((await call("GET", "/api/auth/methods")).json).toMatchObject({ profile: "free", passkeys: true });
    // The app mails after it answers; the outbox is read with the key (never by the browser). A new code each time.
    const seen = new Set<string>();
    async function emailedCode(): Promise<string> {
      const sent = await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
      expect(sent.status, JSON.stringify(sent.json)).toBe(200);
      for (let i = 0; i < 50; i++) {
        const outbox = await call("GET", `/api/message-outbox?recipient=${encodeURIComponent(email)}`, undefined, true);
        const mail = (outbox.json.messages as Array<{ kind: string; body: string }> | undefined)?.find((m) => m.kind === "email-otp");
        const code = /\b(\d{6})\b/.exec(mail?.body ?? "")?.[1] ?? "";
        if (code && !seen.has(mail!.body)) {
          seen.add(mail!.body);
          return code;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("no new code mail");
    }
    // Story 6.18: exactly the live drill's order: sign up by code, sign out, sign in by code (an existing, verified user).
    const signUp = await call("POST", "/api/auth/sign-in/email-otp", { email, otp: await emailedCode(), name: "Bundle Passkey" });
    expect(signUp.status).toBe(200);
    expect((await call("POST", "/api/auth/sign-out", {})).status).toBe(200);
    const codeSignIn = await call("POST", "/api/auth/sign-in/email-otp", { email, otp: await emailedCode() });
    expect(codeSignIn.status, JSON.stringify(codeSignIn.json)).toBe(200);
    expect((codeSignIn.json.user as { id: string }).id).toBe((signUp.json.user as { id: string }).id);
    const userId = (signUp.json.user as { id: string }).id;

    const authenticator = new SoftwareAuthenticator();
    const regOptions = await call("GET", "/api/auth/passkey/generate-register-options");
    expect(regOptions.status).toBe(200);
    expect((regOptions.json.rp as { id: string }).id).toBe("deployed.invalid");
    const registration = await authenticator.create(regOptions.json as unknown as CreationOptionsJSON, origin);
    const registered = await call("POST", "/api/auth/passkey/verify-registration", { response: registration });
    expect(registered.status).toBe(200);
    expect(registered.json.userId).toBe(userId);

    expect((await call("POST", "/api/auth/sign-out", {})).status).toBe(200);
    expect([...jar.keys()].some((k) => k.includes("session_token"))).toBe(false);

    const authOptions = await call("GET", "/api/auth/passkey/generate-authenticate-options");
    expect(authOptions.status).toBe(200);
    const assertion = await authenticator.get(authOptions.json as unknown as RequestOptionsJSON, origin);
    const signedIn = await call("POST", "/api/auth/passkey/verify-authentication", { response: assertion });
    expect(signedIn.status).toBe(200);
    expect((signedIn.json.user as { id: string }).id).toBe(userId);
    const me = await call("GET", "/api/auth/me");
    expect(me.status).toBe(200);
    expect((me.json.user as { id: string }).id).toBe(userId);
    // The same assertion again: its challenge was consumed.
    expect((await call("POST", "/api/auth/passkey/verify-authentication", { response: assertion })).status).toBe(400);
    // Story 6.18: after requests served with the passkey plugin mounted, the code path (served without it) still mails a
    // new code to this existing, verified user and signs them in: the two Better Auth configurations share the database.
    expect((await call("POST", "/api/auth/sign-out", {})).status).toBe(200);
    const again = await call("POST", "/api/auth/sign-in/email-otp", { email, otp: await emailedCode() });
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    expect((again.json.user as { id: string }).id).toBe(userId);
  });
});

// Story 6.18 (the live drill's GET /app.js 404): the bundled reference app with its real static assets, routed as the deploy
// uploads them (run_worker_first: the gate serves every asset through the ASSETS binding), in workerd. Every file of the
// template's public/ folder is served without the key, with its type and the security headers; a path that is not an
// asset still needs the key.
describe("the reference app's static assets, served by the bundled gate (workerd)", () => {
  test("GET /, /index.html, /app.js and /styles.css answer 200 with their types and the security headers, without the key", async () => {
    const assetsDir = join(dir("reference"), "served-assets");
    rmSync(assetsDir, { recursive: true, force: true });
    for (const file of bundle.assets ?? []) {
      const target = join(assetsDir, file.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    }
    const served = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: bundle.code,
        compatibilityDate: "2026-10-01",
        compatibilityFlags: bundle.compatibilityFlags,
        d1Databases: ["DB"],
        bindings: { POC_ACCESS_KEY: KEY, BETTER_AUTH_SECRET: "public-bundle-better-auth-secret-0123456789" },
        assets: { directory: assetsDir, binding: "ASSETS", routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true } },
      } as never),
    );
    try {
      const template = referenceBlueprint.assets as Record<string, string>;
      expect(Object.keys(template).sort()).toEqual(["app.js", "common.js", "index.html", "styles.css", "workspace.js"]);
      for (const [path, type, text] of [
        ["/", /^text\/html/, template["index.html"]],
        ["/index.html", /^text\/html/, template["index.html"]],
        ["/app.js", /javascript/, template["app.js"]],
        ["/common.js", /javascript/, template["common.js"]],
        ["/workspace.js", /javascript/, template["workspace.js"]],
        ["/styles.css", /^text\/css/, template["styles.css"]],
      ] as const) {
        const res = (await served.dispatchFetch(`http://deployed.invalid${path}`, {
          headers: { accept: "application/json, text/html;q=0.9" },
        })) as unknown as Response;
        expect(res.status, path).toBe(200);
        expect(res.headers.get("content-type"), path).toMatch(type);
        expect(res.headers.get("content-security-policy"), path).toMatch(/frame-ancestors 'none'/);
        expect(await res.text(), path).toBe(text);
      }
      expect(((await served.dispatchFetch("http://deployed.invalid/not-an-asset.js")) as unknown as Response).status).toBe(401);
    } finally {
      await served.dispose();
    }
  }, 120_000);
});

describe("the stub identity is never public", () => {
  test("resolvePublicMode: real identity defaults to public, stub to gated; stub with public or with assets is refused", () => {
    expect(resolvePublicMode("core-auth", undefined, false)).toBe(true);
    expect(resolvePublicMode("core-auth", false, false)).toBe(false);
    expect(resolvePublicMode("stub", undefined, false)).toBe(false);
    expect(() => resolvePublicMode("stub", true, false)).toThrow(PublicModeRefusedError);
    expect(() => resolvePublicMode("stub", undefined, true)).toThrow(PublicModeRefusedError);
  });

  test("bundling a stub project with publicMode, or with a public/ folder, is refused before esbuild runs", async () => {
    const assembled = assemble(TWO_BRICK_BLUEPRINT, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("; "));
    rmSync(dir("stub"), { recursive: true, force: true });
    await writeProject(dir("stub"), assembled.files);
    await expect(bundleWorker({ projectDir: dir("stub"), demoHtml: "<p>demo</p>", publicMode: true })).rejects.toThrow(PublicModeRefusedError);
    mkdirSync(join(dir("stub"), "public"), { recursive: true });
    writeFileSync(join(dir("stub"), "public", "index.html"), "<p>hi</p>");
    await expect(bundleWorker({ projectDir: dir("stub"), demoHtml: "<p>demo</p>" })).rejects.toThrow(/identity "stub"/);
  });

  test("a stub project without assets bundles exactly as before: gated, demo page served", async () => {
    rmSync(join(dir("stub"), "public"), { recursive: true, force: true });
    const stub = await bundleWorker({ projectDir: dir("stub"), demoHtml: "<p>demo</p>" });
    expect(stub.publicMode).toBe(false);
    expect(stub.assets).toBeUndefined();
    expect(stub.code).not.toContain("publicMode: true");
  }, 120_000);
});
