// The reference app's own page (presets/reference-ai-saas/public), served here with its real security headers and made-up
// answers from its API. The API itself is tested with the bricks; this file is about what a person sees.
import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { ASSET_SECURITY_HEADERS } from "../../../packages/deploy/src/worker/gate.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";

const test = studioTest();

test.use({ extraHTTPHeaders: {} });

// https, because browsers offer passkeys and the clipboard only to a secure page. Nothing is sent: page.route answers.
const APP = "https://reference-app.test";
const LOCAL = "http://localhost";
const TYPES: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css" };
const KEY = "sk_live_made_up_for_this_test";

interface Call {
  method: string;
  path: string;
  workspace: string | undefined;
  body: Record<string, unknown>;
}
interface Answer {
  status?: number;
  json: unknown;
}

const unauthenticated = { status: 401, json: { error: { code: "UNAUTHENTICATED", message: "unauthenticated" } } };
const answered = (text = "Three names.", costCredits = 1) => ({ json: { result: { text, model: "a-model", costCredits, billed: true } } });
const refused = (status: number, code: string, error = "refused", more = {}) => ({ status, json: { error, code, ...more } });

/** An app with made-up data. A test changes the fields, or answers one call itself with `on["POST /api/..."]`. */
class MadeUpApp {
  methods = { passwords: false, emailOtp: true, magicLink: true, passkeys: false, social: [] as string[] };
  signedIn = false;
  workspaces: Array<{ id: string; name: string; role: string }> = [];
  balances: Record<string, number> = {};
  calls: Call[] = [];
  on: Record<string, (call: Call) => Answer | "offline" | Promise<Answer | "offline">> = {};

  answer(call: Call): Answer | "offline" | Promise<Answer | "offline"> {
    const own = this.on[`${call.method} ${call.path}`];
    if (own) return own(call);
    const id = call.workspace ?? "";
    switch (`${call.method} ${call.path}`) {
      case "GET /api/auth/methods":
        return { json: this.methods };
      case "GET /api/auth/me":
        return this.signedIn ? { json: { user: { id: "u1", email: "ada@example.com" } } } : unauthenticated;
      case "POST /api/auth/email-otp/send-verification-otp":
      case "POST /api/auth/sign-in/magic-link":
      case "POST /api/auth/request-password-reset":
      case "POST /api/auth/reset-password":
        return { json: { success: true } };
      case "POST /api/auth/sign-in/email-otp":
      case "POST /api/auth/sign-in/email":
      case "POST /api/auth/sign-up/email":
      case "POST /api/auth/magic-link/confirm":
      case "POST /api/auth/two-factor/verify":
      case "POST /api/auth/passkey/verify-authentication":
        this.signedIn = true;
        return { json: { token: "a-session-token", user: { id: "u1" } } };
      case "POST /api/auth/sign-out":
        this.signedIn = false;
        return { json: { success: true } };
      case "GET /api/workspaces":
        return { json: { workspaces: this.workspaces } };
      case "POST /api/workspaces": {
        const workspace = { id: `ws${this.workspaces.length + 1}`, name: String(call.body.name), role: "owner" };
        this.workspaces.push(workspace);
        return { status: 201, json: { workspace } };
      }
      case "GET /api/subscriptions/current":
        // A new workspace has its free credits once its plan has been read.
        this.balances[id] ??= 100;
        return { json: { subscription: { plan: { name: "Free" } } } };
      case "GET /api/wallet":
        return { json: { currentBalance: this.balances[id] ?? 0 } };
      case "POST /api/ai/generate":
        this.balances[id]!--;
        return answered();
      case "POST /api/api-keys":
        return { status: 201, json: { rawKey: KEY, key: { id: "key/1" } } };
      case "DELETE /api/api-keys/key%2F1":
        return { json: { success: true } };
      case "GET /api/auth/passkey/list-user-passkeys":
        return { json: [] };
      case "GET /api/auth/two-factor":
        return { json: { enabled: false } };
    }
    return { status: 404, json: { error: { code: "NOT_FOUND", message: "not found" } } };
  }

  sent(method: string, path: string) {
    return this.calls.filter((call) => call.method === method && call.path === path);
  }
}

/** Opens the page on `app`, and fails the test when the page breaks or its security policy stops something. */
async function open(page: Page, app = new MadeUpApp(), path = "/", origin = APP) {
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/")) {
      const call = {
        method: request.method(),
        path: pathname,
        workspace: request.headers()["x-workspace-id"],
        body: (request.postDataJSON() ?? {}) as Record<string, unknown>,
      };
      app.calls.push(call);
      const answer = await app.answer(call);
      return answer === "offline" ? route.abort("internetdisconnected") : route.fulfill(answer);
    }
    const file = pathname === "/" ? "index.html" : pathname.slice(1);
    const body = await readFile(new URL(`../../../presets/reference-ai-saas/public/${file}`, import.meta.url)).catch(() => null);
    if (!body) return route.fulfill({ status: 404 });
    return route.fulfill({ body, headers: { ...ASSET_SECURITY_HEADERS, "content-type": TYPES[file.split(".").at(-1)!] ?? "text/plain" } });
  });
  page.on("pageerror", (error) => expect(error, "an error in the page").toBeUndefined());
  page.on("console", (message) => expect(message.text()).not.toContain("Content Security Policy"));
  await page.goto(origin + path);
  await expect(page.locator("#loading")).toBeHidden();
  return app;
}

/** The page of somebody signed in, with these workspaces. */
function signedIn(...workspaces: MadeUpApp["workspaces"]) {
  const app = new MadeUpApp();
  app.signedIn = true;
  app.workspaces = workspaces.length > 0 ? workspaces : [{ id: "ws1", name: "Acme", role: "owner" }];
  return app;
}

const ask = (page: Page) => page.getByRole("button", { name: "Ask", exact: true }).click();
const message = (page: Page) => page.locator("#ask-message");
/** Everything in the document, hidden parts and the values of fields included. */
const everything = (page: Page) =>
  page.evaluate(
    () => document.documentElement.outerHTML + [...document.querySelectorAll("input, textarea")].map((field) => (field as HTMLInputElement).value).join("\n"),
  );

test.describe("signing in", () => {
  test("a form the page has hidden is not shown, and shows when it is its turn", async ({ page }) => {
    const app = await open(page);
    await expect(page.locator("#email-code")).toBeVisible();
    await expect(page.locator("#email-code-verify")).toBeHidden();
    await expect(page.locator("#password-forms")).toBeHidden();
    await expect(page.locator("#social")).toBeHidden();
    expect(await page.locator("[hidden]:visible").count()).toBe(0);
    await page.locator("#email").fill("ada@example.com");
    await page.getByRole("button", { name: "Email me a code" }).click();
    await expect(page.locator("#email-code")).toBeHidden();
    await expect(page.getByLabel("6-digit code")).toBeFocused();
    await expect(page.locator("#code-help-deployed")).toBeVisible();
    await expect(page.locator("#code-help-local")).toBeHidden();

    await page.getByLabel("6-digit code").fill("123456");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: "First, create a workspace" })).toBeVisible();
    expect(app.sent("POST", "/api/auth/sign-in/email-otp")[0]!.body).toEqual({ email: "ada@example.com", otp: "123456" });
    expect(await everything(page)).not.toContain("a-session-token");
  });

  test("on a developer's computer the page says the code is in the terminal", async ({ page }) => {
    await open(page, new MadeUpApp(), "/", LOCAL);
    await page.locator("#email").fill("ada@example.com");
    await page.keyboard.press("Enter");
    await expect(page.locator("#code-help-local")).toBeVisible();
    await expect(page.locator("#code-help-deployed")).toBeHidden();
    await page.getByRole("button", { name: "Use another email" }).click();
    await page.getByRole("button", { name: "Email me a link instead" }).click();
    await expect(page.locator("#status")).toContainText("no link is emailed, and the terminal shows only codes");
  });

  test("a provider sign-in refused for a user with two-factor on says to link it while signed in", async ({ page }) => {
    await open(page, new MadeUpApp(), "/?error=link_while_signed_in");
    await expect(page.locator("#status")).toHaveText(/Sign in another way first, then link it from your account\./);
    await expect(page).toHaveURL(`${APP}/`);
    await page.goto(`${APP}/?error=email_not_verified`);
    await expect(page.locator("#status")).toHaveText(/That sign-in did not work here/);
    await expect(page.locator("#status")).not.toHaveText(/link it/);
  });

  test("each provider that is set up has a button that goes to it", async ({ page }) => {
    const app = new MadeUpApp();
    app.methods.social = ["github", "google"];
    app.on["POST /api/auth/sign-in/social"] = () => ({ json: { url: `${APP}/styles.css?the-provider` } });
    await open(page, app);
    await expect(page.locator("#social-buttons button")).toHaveText(["GitHub", "Google"]);
    await page.getByRole("button", { name: "Google" }).click();
    await page.waitForURL(/the-provider/);
    expect(app.sent("POST", "/api/auth/sign-in/social")[0]!.body).toMatchObject({ provider: "google", callbackURL: "/" });
  });

  test("with passwords on: sign in, make an account, ask for a reset link; no password stays in the page", async ({ page }) => {
    const app = new MadeUpApp();
    app.methods.passwords = true;
    app.on["POST /api/auth/sign-in/email"] = () => ({ status: 401, json: { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" } });
    await open(page, app);
    const signIn = page.locator("#sign-in");
    await signIn.getByLabel("Email").fill("ada@example.com");
    await signIn.getByLabel("Password").fill("a wrong password");
    await page.getByRole("button", { name: "Sign in with password" }).click();
    await expect(page.locator("#status")).toHaveText("Sign-in failed: Invalid email or password");

    await page.getByText("Forgot your password?").click();
    await page.locator("#forgot-email").fill("ada@example.com");
    await page.getByRole("button", { name: "Email me a reset link" }).click();
    await expect(page.locator("#status")).toHaveText("If that email has an account, a reset link is on its way.");

    await page.getByText("Create an account with a password").click();
    const signUp = page.locator("#sign-up");
    await signUp.getByLabel("Name").fill("Ada");
    await signUp.getByLabel("Email").fill("ada@example.com");
    await signUp.getByLabel("Password").fill("correct horse");
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.locator("#who")).toHaveText("ada@example.com");
    const content = await everything(page);
    expect(content).not.toContain("correct horse");
    expect(content).not.toContain("a wrong password");
  });

  test("two-factor: a wrong code can be tried again, and cancel goes back", async ({ page }) => {
    const app = new MadeUpApp();
    app.methods.passwords = true;
    app.on["POST /api/auth/sign-in/email"] = () => ({ status: 403, json: { code: "TWO_FACTOR_REQUIRED", twoFactor: { challenge: "the-challenge" } } });
    await open(page, app);
    const begin = async () => {
      await page.locator("#sign-in-email").fill("ada@example.com");
      await page.locator("#sign-in-password").fill("correct horse");
      await page.getByRole("button", { name: "Sign in with password" }).click();
      await expect(page.getByRole("heading", { name: "One more step" })).toBeFocused();
    };
    await begin();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/A starter for an AI product/);

    await begin();
    app.on["POST /api/auth/two-factor/verify"] = () => ({ status: 400, json: { error: { code: "INVALID_CODE", message: "wrong code" } } });
    await page.getByLabel("Code", { exact: true }).fill("000000");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator("#status")).toHaveText("That code did not work: wrong code");
    delete app.on["POST /api/auth/two-factor/verify"];
    await page.getByLabel("Code", { exact: true }).fill("123456");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator("#who")).toHaveText("ada@example.com");
    expect(app.sent("POST", "/api/auth/two-factor/verify").at(-1)!.body).toEqual({ code: "123456", challenge: "the-challenge" });
  });

  test("an emailed sign-in link asks first, and its token leaves the address bar", async ({ page }) => {
    const app = await open(page, new MadeUpApp(), "/#magic-token=the-token");
    await expect(page).toHaveURL(`${APP}/`);
    await expect(page.getByRole("heading", { name: "Finish signing in" })).toBeVisible();
    expect(app.sent("POST", "/api/auth/magic-link/confirm")).toHaveLength(0);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator("#who")).toHaveText("ada@example.com");
    expect(app.sent("POST", "/api/auth/magic-link/confirm")[0]!.body).toEqual({ token: "the-token" });
  });

  test("the link button asks for a link, and says the same for every address", async ({ page }) => {
    const app = await open(page);
    await page.locator("#email").fill("ada@example.com");
    await page.getByRole("button", { name: "Email me a link instead" }).click();
    await expect(page.locator("#status")).toHaveText("If that email has an account, a sign-in link is on its way. New here? Ask for a code instead.");
    expect(app.sent("POST", "/api/auth/sign-in/magic-link")[0]!.body).toMatchObject({ email: "ada@example.com" });
  });

  test("a reset link sets a new password once", async ({ page }) => {
    const app = new MadeUpApp();
    app.methods.passwords = true;
    await open(page, app, "/#reset-token=the-token");
    await expect(page).toHaveURL(`${APP}/`);
    await page.getByLabel("New password").fill("battery staple");
    await page.getByRole("button", { name: "Set password" }).click();
    await expect(page.locator("#status")).toHaveText("Password changed. Sign in with the new one.");
    await expect(page.locator("#sign-in")).toBeVisible();
    expect(app.sent("POST", "/api/auth/reset-password")[0]!.body).toEqual({ newPassword: "battery staple", token: "the-token" });
    expect(await everything(page)).not.toContain("battery staple");
  });

  test("a passkey is added while signed in, and signs in later", async ({ page, context }) => {
    const devtools = await context.newCDPSession(page);
    await devtools.send("WebAuthn.enable");
    await devtools.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const app = signedIn();
    app.methods.passkeys = true;
    const passkeys: unknown[] = [];
    app.on["GET /api/auth/passkey/list-user-passkeys"] = () => ({ json: passkeys });
    app.on["GET /api/auth/passkey/generate-register-options"] = () => ({
      json: {
        challenge: "AAECAwQFBgcICQoLDA0ODw",
        rp: { id: "reference-app.test", name: "App" },
        user: { id: "dTE", name: "ada@example.com", displayName: "Ada" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "required" },
      },
    });
    app.on["POST /api/auth/passkey/verify-registration"] = () => {
      passkeys.push({ id: "p1", name: "<b>Laptop</b>", createdAt: "2027-01-02T00:00:00.000Z" });
      return { json: { id: "p1" } };
    };
    app.on["GET /api/auth/passkey/generate-authenticate-options"] = () => ({ json: { challenge: "AAECAwQFBgcICQoLDA0ODw", rpId: "reference-app.test" } });
    await open(page, app);
    await page.getByRole("button", { name: "Add a passkey" }).click();
    await expect(page.locator("#status")).toHaveText("Passkey added. Next time, sign in with it.");
    await expect(page.locator("#passkey-list li")).toContainText("<b>Laptop</b> (added 2027-01-02)");
    const made = app.sent("POST", "/api/auth/passkey/verify-registration")[0]!.body.response as { id: string };

    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(page.locator("#status")).toHaveText("Signed in with your passkey.");
    await expect(page.locator("#signed-in")).toBeVisible();
    expect(app.sent("POST", "/api/auth/passkey/verify-authentication")[0]!.body).toMatchObject({ response: { id: made.id, response: { userHandle: "dTE" } } });
  });

  test("when the app cannot be reached the page says so, and tries again", async ({ page }) => {
    const app = new MadeUpApp();
    app.on["GET /api/auth/me"] = () => "offline";
    await open(page, app);
    await expect(page.getByRole("heading", { name: "The app did not answer" })).toBeVisible();
    await expect(page.locator("#unreachable-reason")).toContainText("could not be reached");
    delete app.on["GET /api/auth/me"];
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator("#email-code")).toBeVisible();
    await expect(page.locator("#signed-out h1")).toBeFocused();
  });

  test("Enter pressed twice sends a code once", async ({ page }) => {
    const app = await open(page);
    await page.locator("#email").fill("ada@example.com");
    await page.getByRole("button", { name: "Email me a code" }).click();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    app.on["POST /api/auth/sign-in/email-otp"] = async () => {
      await held;
      app.signedIn = true;
      return { json: {} };
    };
    await page.getByLabel("6-digit code").fill("123456");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    release();
    await expect(page.locator("#who")).toHaveText("ada@example.com");
    await expect(page.locator("#status")).toHaveText("Signed in.");
    expect(app.sent("POST", "/api/auth/sign-in/email-otp")).toHaveLength(1);
  });

  test("the address of somebody who signed in and out is not there for the next person", async ({ page }) => {
    const app = new MadeUpApp();
    app.methods.passwords = true;
    await open(page, app);
    await page.locator("#email").fill("ada@example.com");
    await page.getByRole("button", { name: "Email me a code" }).click();
    await expect(page.locator("#code-email")).toHaveText("ada@example.com");
    // A code was asked for, and then the password was used.
    await page.locator("#sign-in-email").fill("ada@example.com");
    await page.locator("#sign-in-password").fill("correct horse");
    await page.getByRole("button", { name: "Sign in with password" }).click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.locator("#email-code")).toBeVisible();
    expect(await everything(page)).not.toContain("ada@example.com");
  });
});

test.describe("signed in", () => {
  test("the first workspace, and an answer with the credits before and after", async ({ page }) => {
    const app = new MadeUpApp();
    app.signedIn = true;
    await open(page, app);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.locator("#status")).toHaveText('Workspace "My workspace" created.');
    await expect(page.locator("#credits")).toHaveText("100 credits");
    await expect(page.locator("#plan")).toHaveText("Free");
    await expect(page.getByLabel("Your question")).toBeFocused();

    app.on["POST /api/ai/generate"] = () => {
      app.balances.ws1 = 98;
      return answered("<img src=x onerror=alert(1)>\n<b>1. Leaf</b>", 2);
    };
    await ask(page);
    await expect(page.locator("#answer-text")).toHaveText("<img src=x onerror=alert(1)> <b>1. Leaf</b>");
    expect(await page.locator("#answer-text *").count()).toBe(0);
    await expect(page.locator("#credits-before")).toHaveText("100 credits");
    await expect(page.locator("#answer-cost")).toHaveText("2 credits");
    await expect(page.locator("#credits-after")).toHaveText("98 credits");
    await expect(page.locator("#credits")).toHaveText("98 credits");
  });

  test("a question that gets no answer says why, what it cost and what to do", async ({ page }) => {
    const app = await open(page, signedIn());
    const generate = "POST /api/ai/generate";
    const resetAt = "2031-05-06T00:00:00.000Z";
    const clock = await page.evaluate((at) => new Date(at).toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" }), resetAt);
    const again = `You can ask again from ${clock}\\.$`;
    const cases: Array<[Answer | "offline", RegExp, string?]> = [
      [refused(503, "NOT_CONFIGURED"), /^No AI is connected to this app yet, so nothing was asked or charged/, "How the AI is set up"],
      [refused(502, "PROVIDER_ERROR"), /^The AI did not answer\. You were not charged\. Try again in a minute\.$/],
      [refused(504, "PROVIDER_TIMEOUT", "timeout", { chargedCredits: 1 }), /This call cost 1 credit\./],
      [refused(402, "INSUFFICIENT_CREDITS"), /does not have enough credits/, "How plans and payments work"],
      [
        refused(429, "DAILY_CAP_REACHED", "limit", { scope: "unpaid", resetAt }),
        new RegExp(`workspaces that have not paid are used up\\. They share one limit, so others may have used it\\. .*nothing was charged\\. ${again}`),
        "How the daily limits work",
      ],
      [
        refused(429, "DAILY_CAP_REACHED", "limit", { scope: "workspace", resetAt }),
        new RegExp(`^This workspace has used its AI answers for today\\. .*${again}`),
        "How the daily limits work",
      ],
      [
        refused(429, "DAILY_CAP_REACHED", "limit", { scope: "app", resetAt }),
        new RegExp(`for everybody who uses it\\. .*${again}`),
        "How the daily limits work",
      ],
      // An app with an older llm-gateway, or a limit this page does not know.
      [
        refused(429, "DAILY_CAP_REACHED"),
        /^Today's AI answers are used up\. This question was not asked and nothing was charged\. You can ask again from \d+:\d\d [AP]M\.$/,
        "How the daily limits work",
      ],
      [
        refused(429, "SPEND_CAP_REACHED", "This workspace's daily spending limit is reached"),
        /^This workspace's daily spending limit is reached\. Nothing was charged\.$/,
      ],
      [{ status: 429, json: { error: { code: "RATE_LIMITED", message: "slow down" } } }, /^That was a lot of requests in a short time\. Wait a minute/],
      [refused(403, "FORBIDDEN"), /^You do not have permission to ask the AI in this workspace/],
      [refused(403, "WORKSPACE_SUSPENDED"), /^This workspace is suspended/],
      [{ status: 403, json: { error: { code: "TWO_FACTOR_SETUP_REQUIRED" } } }, /two-factor sign-in/],
      [unauthenticated, /^Your session has ended\. Reload the page and sign in again\.$/],
      [{ status: 500, json: { error: "Internal error", code: "INTERNAL_ERROR" } }, /^That did not work: Internal error$/],
      ["offline", /^That did not work: the app could not be reached\. Check your connection/],
    ];
    for (const [answer, words, link] of cases) {
      app.on[generate] = () => answer;
      await ask(page);
      await expect(message(page)).toHaveText(link ? new RegExp(words.source.replace(/\$$/, "")) : words);
      await expect(message(page).getByRole("link")).toHaveText(link ? [link] : []);
      await expect(page.locator("#answer")).toBeHidden();
    }
  });

  test("an API key is shown once: deleting it, or signing out, takes it out of the page", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: APP });
    const app = await open(page, signedIn());
    const logged: string[] = [];
    page.on("console", (line) => logged.push(line.text()));
    const create = page.getByRole("button", { name: "Create an API key" });
    await create.click();
    const command = `curl -H "Authorization: Bearer ${KEY}" ${APP}/api/wallet`;
    await expect(page.locator("#key-command")).toHaveText(command);
    expect(app.sent("POST", "/api/api-keys")[0]!).toMatchObject({ workspace: "ws1", body: { scopes: ["read"], expiresDays: 1 } });
    await expect(page.getByRole("button", { name: "Copy command" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#key-message")).toHaveText("Copied. Paste it into a terminal.");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);

    await page.getByRole("button", { name: "Delete this key" }).click();
    await expect(page.locator("#key-message")).toHaveText("Key deleted. It no longer works.");
    expect(await everything(page)).not.toContain(KEY);

    await create.click();
    await expect(page.locator("#key-command")).toContainText(KEY);
    // Signing out worked, and then the app could not be reached: the key is gone all the same.
    app.on["GET /api/auth/me"] = () => "offline";
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.locator("#unreachable")).toBeVisible();
    const content = await everything(page);
    for (const left of [KEY, "ada@example.com", "Acme"]) expect(content).not.toContain(left);
    expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, location.href]))).not.toContain(KEY);
    expect(logged.join("\n")).not.toContain(KEY);
  });

  test("a member is told who can create a key", async ({ page }) => {
    const app = signedIn({ id: "ws1", name: "Acme", role: "member" });
    app.on["POST /api/api-keys"] = () => ({ status: 403, json: { error: { code: "FORBIDDEN", message: "forbidden" } } });
    await open(page, app);
    await page.getByRole("button", { name: "Create an API key" }).click();
    await expect(page.locator("#key-message")).toHaveText("Only an owner or admin of this workspace can create API keys.");
    await expect(page.locator("#role")).toHaveText("member");
  });

  test("nothing of one workspace stays on the screen of another, late answers included", async ({ page }) => {
    const app = signedIn({ id: "ws1", name: "Acme", role: "owner" }, { id: "ws2", name: "<i>Globex</i>", role: "member" });
    app.balances = { ws1: 50, ws2: 7 };
    await open(page, app);
    const workspace = page.getByLabel("Workspace", { exact: true });
    await expect(page.locator("#credits")).toHaveText("50 credits");
    await ask(page);
    await expect(page.locator("#answer-text")).toHaveText("Three names.");
    await page.getByRole("button", { name: "Create an API key" }).click();
    await expect(page.locator("#key-command")).toContainText(KEY);

    await workspace.selectOption("ws2");
    await expect(page.locator("#credits")).toHaveText("7 credits");
    await expect(page.locator("#role")).toHaveText("member");
    await expect(page.locator("#answer")).toBeHidden();
    const content = await everything(page);
    for (const left of [KEY, "Three names.", "49 credits"]) expect(content).not.toContain(left);

    // Ask and create a key in the second workspace, and go back to the first before either has answered.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    app.on["POST /api/ai/generate"] = async () => (await held, answered("The answer for Globex."));
    app.on["POST /api/api-keys"] = async () => (await held, { status: 201, json: { rawKey: KEY, key: { id: "key2" } } });
    await ask(page);
    await expect.poll(() => app.sent("POST", "/api/ai/generate").length).toBe(2);
    await page.getByRole("button", { name: "Create an API key" }).click();
    await workspace.selectOption("ws1");
    await expect(page.locator("#credits")).toHaveText("49 credits");
    // The button stays in reach while it waits (aria-disabled), so a person can press it.
    await page.locator("#ask-button").click({ force: true });
    await expect(message(page)).toHaveText("Still waiting for the answer to your last question…");
    release();
    await expect(page.locator("#ask-button")).not.toHaveAttribute("aria-disabled");
    const after = await everything(page);
    for (const late of [KEY, "The answer for Globex.", "7 credits"]) expect(after).not.toContain(late);
    // The key nobody saw does not stay valid.
    await expect.poll(() => app.sent("DELETE", "/api/api-keys/key2").map((call) => call.workspace)).toEqual(["ws2"]);
    expect(app.sent("POST", "/api/ai/generate").map((call) => call.workspace)).toEqual(["ws1", "ws2"]);
  });

  test("an answer that comes after signing out is not shown to the next person in the same workspace", async ({ page }) => {
    const app = await open(page, signedIn());
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    app.on["POST /api/ai/generate"] = async () => (await held, answered("The answer for Ada."));
    await ask(page);
    await expect.poll(() => app.sent("POST", "/api/ai/generate").length).toBe(1);
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.locator("#email").fill("bo@example.com");
    await page.getByRole("button", { name: "Email me a code" }).click();
    await page.getByLabel("6-digit code").fill("123456");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator("#credits")).toHaveText("100 credits");
    release();
    await expect(page.locator("#ask-button")).not.toHaveAttribute("aria-disabled");
    expect(await everything(page)).not.toContain("The answer for Ada.");
  });

  test("when the workspaces cannot be loaded, none is shown", async ({ page }) => {
    const app = signedIn();
    app.on["GET /api/workspaces"] = () => ({ status: 500, json: { error: "Internal error" } });
    await open(page, app);
    await expect(page.locator("#status")).toHaveText("Your workspaces could not be loaded. Reload the page to try again. What happened: Internal error");
    await expect(page.locator("#workspace")).toBeHidden();
    await expect(page.locator("#create-workspace")).toBeHidden();
  });

  test("works with the keyboard alone, and the focus is always on something", async ({ page }) => {
    await open(page, new MadeUpApp());
    const tabTo = async (name: string) => {
      for (let presses = 0; presses < 30; presses++) {
        await page.keyboard.press("Tab");
        const at = page.locator(":focus");
        if ((await at.count()) === 0) continue;
        const [outline, text] = await at.evaluate((element) => [
          getComputedStyle(element).outlineStyle,
          (element as HTMLInputElement).labels?.[0]?.textContent ?? element.textContent,
        ]);
        expect(outline, `the focus can be seen on ${text}`).toBe("solid");
        if (text?.trim() === name) return;
      }
      throw new Error(`the keyboard does not reach ${name}`);
    };
    await tabTo("Email");
    await page.keyboard.type("ada@example.com");
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("6-digit code")).toBeFocused();
    await page.keyboard.type("123456");
    await page.keyboard.press("Enter");
    await expect(page.locator("#signed-in h1")).toBeFocused();
    await tabTo("Create workspace");
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Your question")).toBeFocused();
    await tabTo("Ask");
    await page.keyboard.press("Enter");
    await expect(page.locator("#answer-text")).toBeVisible();
    await expect(page.locator("#ask-button")).toBeFocused();
    await tabTo("Create an API key");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Copy command" })).toBeFocused();
    await tabTo("Delete this key");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Create an API key" })).toBeFocused();
  });
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`has no accessibility problem axe can find, contrast included (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    const app = signedIn();
    app.signedIn = false;
    app.methods = { passwords: true, emailOtp: true, magicLink: true, passkeys: true, social: ["github"] };
    await open(page, app);
    const check = async (view: string) => {
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
      expect(violations.map((v) => `${view}: ${v.id} at ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    };
    for (const closed of await page.locator("summary").all()) await closed.click();
    await check("signed out");
    await page.locator("#email").fill("ada@example.com");
    await page.getByRole("button", { name: "Email me a code" }).click();
    await check("the code");
    await page.getByLabel("6-digit code").fill("123456");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator("#credits")).toHaveText("100 credits");
    await ask(page);
    await expect(page.locator("#answer")).toBeVisible();
    await page.getByRole("button", { name: "Create an API key" }).click();
    await expect(page.locator("#key-result")).toBeVisible();
    await check("signed in");
    // The one colour a developer is asked to change, here a blue.
    await page.evaluate((dark) => {
      document.documentElement.style.setProperty("--accent", dark ? "#8ab4f8" : "#1d4ed8");
      document.documentElement.style.setProperty("--on-accent", dark ? "#171717" : "#ffffff");
    }, colorScheme === "dark");
    await expect(page.locator("#ask-button")).toHaveCSS("background-color", colorScheme === "dark" ? "rgb(138, 180, 248)" : "rgb(29, 78, 216)");
    await check("signed in, with a brand colour");
    app.on["POST /api/ai/generate"] = () => refused(429, "DAILY_CAP_REACHED");
    await ask(page);
    await expect(message(page)).toContainText("used up");
    await page.getByRole("button", { name: "New workspace" }).click();
    await check("another workspace");
  });
}
