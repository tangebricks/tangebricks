import { nameOf } from "../../trial-api/test/support/harness.ts";
import { SECRET } from "../../trial-api/test/support/fake-cloudflare.ts";
import { STEP_IDS, WORKER } from "../src/copy.ts";
import { LOCAL_OPERATOR } from "../site-config.ts";
import { TERMS_VERSION } from "../src/legal.ts";
import { API, PAGE } from "./addresses.ts";
import { expect, heading, inspect, keyOf, start, test } from "./support.ts";

const APP_URL = `https://${WORKER}.${SECRET.subdomain}.workers.dev`;

test("start: both Cloudflare documents, an empty box, the bot check only after it, and the privacy notice", async ({ page, trial }) => {
  await page.goto("/");
  await expect(heading(page, "Try a real app, no account needed")).toBeVisible();
  const box = page.getByRole("checkbox");
  await expect(box).not.toBeChecked();
  await expect(page.getByRole("link", { name: /terms of service/ })).toHaveAttribute("href", "https://www.cloudflare.com/terms/");
  await expect(page.getByRole("link", { name: /privacy policy/ })).toHaveAttribute("href", "https://www.cloudflare.com/privacypolicy/");
  await expect(page.getByRole("heading", { name: "What we keep, and for how long" })).toBeVisible();
  await expect(page.locator(".steps li")).toHaveCount(8);
  await inspect(page, "start");

  // Without the box: refused in words, on the box, and nothing is sent anywhere.
  await page.getByRole("button", { name: "Start my app" }).click();
  await expect(page.getByRole("alert")).toHaveText("Tick the box to accept our terms and Cloudflare's documents first.");
  await expect(box).toBeFocused();
  expect(trial.requests.filter((r) => ![PAGE, API].includes(new URL(r.url()).origin))).toEqual([]);

  // With the box but no pass yet: refused too.
  await page.evaluate(() => Object.assign(window, { holdBotCheck: true }));
  await box.check();
  await page.locator(".stand-in").waitFor();
  await page.getByRole("button", { name: "Start my app" }).click();
  await expect(page.getByRole("alert")).toHaveText("Wait for the bot check to finish, then press this again.");
  expect(trial.requests.filter((r) => r.method() === "POST")).toEqual([]);
  expect(trial.cloudflare.seen.creates).toBe(0);
});

test("who is responsible, our terms and the privacy notice: on the page's own address, without a script, out of search engines", async ({ page, trial }) => {
  await page.goto("/");
  await expect(page.getByRole("link", { name: /^trial terms/ })).toHaveAttribute("href", "/terms");
  await expect(page.getByRole("contentinfo")).toContainText(LOCAL_OPERATOR.name);
  await expect(page.getByRole("contentinfo").getByRole("link", { name: LOCAL_OPERATOR.contact })).toHaveAttribute("href", `mailto:${LOCAL_OPERATOR.contact}`);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
  for (const [path, title] of [
    ["/terms", "Terms for the Try page"],
    ["/privacy", "Privacy notice for the Try page"],
  ] as const) {
    const response = await page.goto(path);
    expect(response!.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    expect(response!.headers()["content-security-policy"]).toContain("default-src 'none'");
    await expect(heading(page, title)).toBeVisible();
    await expect(page.locator("main")).toContainText(LOCAL_OPERATOR.name);
    await expect(page.locator("script")).toHaveCount(0);
    await inspect(page, path.slice(1));
  }
  await page.goto("/terms");
  await expect(page.locator("main")).toContainText(`Version ${TERMS_VERSION}.`);
  await page.getByRole("link", { name: "Open the Try page", exact: true }).click();
  await expect(heading(page, "Try a real app, no account needed")).toBeVisible();
  expect(new Set(trial.requests.map((r) => new URL(r.url()).origin))).toEqual(new Set([PAGE, API]));
});

test("working, a reload, ready, claimed: the whole trial", async ({ page, trial }) => {
  let release = () => {};
  trial.cloudflare.options.holdDatabase = new Promise<void>((resolve) => (release = resolve));
  await start(page);
  await expect(heading(page, "Setting up your app")).toBeFocused();
  const step = (n: number) => page.locator(".steps li").nth(n);
  await expect(step(2)).toHaveAttribute("data-status", "running");
  // What the page shows is what the backend says, step by step.
  const { json } = await trial.call("GET", "/v1/trial", { key: await keyOf(page) });
  expect(json.steps.map((s: { id: string }) => s.id)).toEqual(STEP_IDS);
  for (const [n, s] of json.steps.entries()) await expect(step(n)).toHaveAttribute("data-status", s.status);
  await expect(page.getByRole("status")).toContainText("Step 3 of 8: Create the app's database");
  await inspect(page, "working");

  // A reload in the middle finds the same trial: no second account, no second acceptance.
  await page.reload();
  await expect(step(2)).toHaveAttribute("data-status", "running");
  expect(trial.requests.filter((r) => r.method() === "POST")).toHaveLength(1);
  release();

  await expect(heading(page, "Your app is ready")).toBeFocused({ timeout: 20_000 });
  expect(trial.cloudflare.seen.creates).toBe(1);
  await expect(page).toHaveTitle(/Your app is ready/);
  await expect(page.locator(".codes code")).toHaveText(SECRET.code);
  await expect(page.getByRole("status")).toContainText(`Sign-in code for visitor@example.test: ${[...SECRET.code].join(" ")}`);
  await expect(page.locator(".clock")).toHaveText(/^(60:00|59:\d\d)$/);
  for (const [name, href] of [
    [/^Open your app/, APP_URL],
    [/^Keep this app/, SECRET.claimUrl],
  ] as const) {
    const link = page.getByRole("link", { name });
    await expect(link).toHaveAttribute("href", href);
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(link).toHaveAttribute("target", "_blank");
  }
  await inspect(page, "ready");

  // "Not yet" changes nothing. Only the second yes deletes.
  await page.getByRole("button", { name: "I have claimed it" }).click();
  await expect(page.getByRole("heading", { name: "Is the app in your Cloudflare account now?" })).toBeFocused();
  await inspect(page, "ready-confirm");
  await page.getByRole("button", { name: "Not yet" }).click();
  // Nor does an impatient double click.
  await page.getByRole("button", { name: "I have claimed it" }).dblclick();
  await page
    .getByRole("button", { name: "Yes, delete your copies" })
    .or(page.getByRole("button", { name: "I have claimed it" }))
    .waitFor();
  await page.waitForTimeout(200);
  if (await page.getByRole("button", { name: "Not yet" }).isVisible()) await page.getByRole("button", { name: "Not yet" }).click();
  expect(trial.requests.filter((r) => r.url().endsWith("/forget"))).toEqual([]);

  // A delete that gets no answer loses nothing.
  const key = await keyOf(page);
  trial.drop = (_method, path) => path.endsWith("/forget");
  await page.getByRole("button", { name: "I have claimed it" }).click();
  await page.getByRole("button", { name: "Yes, delete your copies" }).click();
  await expect(page.getByRole("heading", { name: "We got no answer" })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Open your app/ })).toBeVisible();
  trial.drop = null;
  await page.getByRole("button", { name: "Yes, delete your copies" }).click();

  await expect(heading(page, "Your app is yours. Now change its two secrets")).toBeFocused();
  expect((await trial.call("GET", "/v1/trial", { key })).json).toMatchObject({ state: "claimed" });
  expect(await page.evaluate(() => sessionStorage.getItem("tangebricks-trial"))).not.toContain(key);
  // The address survives the delete and a reload, and the commands name the Worker the backend really makes.
  await page.reload();
  await expect(page.locator(".line code").filter({ hasText: /^https/ })).toHaveText(APP_URL);
  const commands = await page.locator(".guide .line code").allTextContents();
  expect(commands).toEqual([
    "npx wrangler login",
    'node -p "crypto.randomUUID()+crypto.randomUUID()"',
    "npx wrangler secret put POC_ACCESS_KEY --name tangebricks-trial",
    "npx wrangler secret put BETTER_AUTH_SECRET --name tangebricks-trial",
    `curl "${APP_URL}/api/message-outbox?limit=5" -H "x-poc-key: YOUR-FIRST-VALUE"`,
  ]);
  await expect(page.getByRole("link", { name: /^this guide/ })).toHaveAttribute("href", /\/docs\/after-you-claim\.md$/);
  await expect(page.getByText("Click the pencil beside POC_ACCESS_KEY, not the red bin")).toBeVisible();
  const secrets = trial.cloudflare.seen.uploads
    .at(-1)!
    .bindings.filter((b) => b.type === "secret_text")
    .map((b) => b.name);
  expect(secrets.sort()).toEqual(["BETTER_AUTH_SECRET", "POC_ACCESS_KEY"]);
  await inspect(page, "claimed");
});

test("the key and the claim link are in no address, no request to anyone else, no log and no storage they should not be in", async ({ page, trial }) => {
  const said: string[] = [];
  page.on("console", (message) => said.push(message.text()));
  await start(page);
  const key = await keyOf(page);
  await expect(heading(page, "Your app is ready")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".codes code")).toHaveText(SECRET.code);
  const storage = () => page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }, document.cookie, history.state]));
  expect(await storage()).not.toContain("claim");

  // The visitor follows the claim link: its own page gets it, and learns nothing about ours.
  const [claimTab] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("link", { name: /^Keep this app/ }).click()]);
  await claimTab.waitForLoadState();
  expect(await claimTab.evaluate(() => [document.referrer, String(window.opener)])).toEqual(["", "null"]);
  await claimTab.close();
  await page.getByRole("button", { name: "I have claimed it" }).click();
  await page.getByRole("button", { name: "Yes, delete your copies" }).click();
  await expect(heading(page, /Your app is yours/)).toBeVisible();

  const claimToken = new URL(SECRET.claimUrl).searchParams.get("claimToken")!;
  const followed = trial.requests.filter((r) => r.isNavigationRequest() && r.url() === SECRET.claimUrl);
  expect(followed).toHaveLength(1);
  let toBackend = 0;
  for (const request of trial.requests) {
    if (followed.includes(request)) continue;
    const { authorization, ...headers } = await request.allHeaders();
    const sent = JSON.stringify([request.url(), headers, request.postData()]);
    expect(sent).not.toContain(claimToken);
    expect(sent).not.toContain(key);
    if (authorization === undefined) continue;
    expect(new URL(request.url()).origin).toBe(API);
    expect(authorization).toBe(`Bearer ${key}`);
    toBackend++;
  }
  expect(toBackend).toBeGreaterThan(2);
  // Nobody but the page, the backend and the bot check was asked for anything.
  const others = new Set(trial.requests.filter((r) => !followed.includes(r)).map((r) => new URL(r.url()).origin));
  expect([...others].sort()).toEqual([API, PAGE, "https://challenges.cloudflare.com"].sort());
  expect(page.url()).toBe(`${PAGE}/`);
  expect(await storage()).not.toContain(key);
  // The policy blocked nothing, and nothing was written to the console.
  expect(said).toEqual([]);
});

test("expired: while the page is open, after a reload, and 'I claimed it in time' still leads on", async ({ page, trial }) => {
  await start(page);
  await expect(heading(page, "Your app is ready")).toBeVisible({ timeout: 20_000 });
  await trial.inside("TRIALS", "expire", nameOf(await keyOf(page)), false);
  // The tab comes back to the front and looks again.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(heading(page, "This trial has ended")).toBeFocused();
  await page.reload();
  await expect(heading(page, "This trial has ended")).toBeVisible();
  await inspect(page, "expired");
  await page.getByRole("button", { name: "I claimed it in time" }).click();
  await expect(heading(page, /Your app is yours/)).toBeFocused();
  await expect(page.locator(".line code").filter({ hasText: /^https/ })).toHaveText(APP_URL);
  await page.getByRole("button", { name: "Start another trial" }).click();
  await page.getByRole("button", { name: "Yes, start another trial" }).click();
  await expect(heading(page, "Try a real app, no account needed")).toBeFocused();
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
});

test("the countdown ends the trial by itself, and warns before", async ({ page, trial }) => {
  await page.clock.install();
  await start(page);
  await page.clock.runFor(200);
  await expect(async () => {
    await page.clock.runFor(1_000);
    await expect(heading(page, "Your app is ready")).toBeVisible({ timeout: 100 });
  }).toPass({ timeout: 20_000 });
  trial.drop = () => true;
  await page.clock.fastForward("50:30");
  await page.clock.runFor(1_000);
  await expect(page.getByRole("status")).toContainText("10 minutes left to keep this app");
  await expect(page.locator(".time")).toHaveAttribute("data-low", "true");
  await page.clock.fastForward("09:40");
  await page.clock.runFor(1_000);
  await expect(heading(page, "This trial has ended")).toBeVisible();
});

test("failed: the reason in plain words, the step it stopped at, and a clean new start", async ({ page, trial }) => {
  trial.cloudflare.options.createStatus = 429;
  await start(page);
  await expect(heading(page, "Cloudflare is not giving out trial accounts right now")).toBeFocused({ timeout: 20_000 });
  await expect(page.locator('.steps li[data-status="failed"]')).toHaveText(/Create a temporary Cloudflare account/);
  await inspect(page, "failed");
  const old = await keyOf(page);
  await page.getByRole("button", { name: "Start again" }).click();
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  trial.cloudflare.options.createStatus = 0;
  await start(page);
  await expect(heading(page, "Your app is ready")).toBeVisible({ timeout: 20_000 });
  expect(await keyOf(page)).not.toBe(old);
});

test.describe("limits", () => {
  test.use({ vars: { TRIALS_PER_ADDRESS_PER_HOUR: "1" } });
  test("the address limit, then a pass that is asked for again", async ({ page, trial }) => {
    await trial.start("A".repeat(43));
    await start(page);
    await expect(page.getByRole("heading", { name: "You have used your trials for now" })).toBeVisible();
    await expect(page.locator(".notice")).toBeFocused();
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
    await inspect(page, "limit");
    await page.waitForTimeout(100);
    await page.getByRole("button", { name: "Start my app" }).click();
    await expect.poll(() => new Set(trial.cloudflare.seen.siteverify.map((v) => v.response)).size).toBe(3);
  });
});

test("the bot check: refused by the backend, and blocked in the browser", async ({ page, trial }) => {
  trial.cloudflare.options.turnstile = { success: false };
  await start(page);
  await expect(page.getByRole("heading", { name: "The bot check did not pass" })).toBeVisible();
  await page.evaluate(() => (window as unknown as { botCheck: { fail(): void } }).botCheck.fail());
  await expect(page.getByText("The bot check did not finish.")).toBeVisible();
  await page.getByRole("button", { name: "Try the bot check again" }).click();
  await expect(page.locator(".stand-in")).toBeVisible();
});

test.describe("switched off", () => {
  test.use({ vars: { TRIALS_ENABLED: "false" } });
  test("says so and shows the way that works", async ({ page, trial: _trial }) => {
    await page.goto("/");
    await expect(heading(page, "Trials are switched off right now")).toBeVisible();
    await expect(page.getByText("npm create @tangebricks@latest my-app")).toBeVisible();
    await inspect(page, "off");
  });
});

test("unreachable: before a start, during one, and with the answer to the start lost", async ({ page, trial }) => {
  trial.drop = () => true;
  await page.goto("/");
  await expect(heading(page, "We cannot reach the trial service")).toBeVisible();
  await inspect(page, "unreachable");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("status")).toContainText("Still no answer from the trial service");
  trial.drop = null;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("checkbox")).toBeVisible();
  // Said for the try that failed, not for the one that worked.
  await expect(page.getByRole("status").getByText("Still no answer")).toHaveCount(1);

  // The start gets no answer and never arrived: back to the form, with the reason.
  trial.drop = (method) => method === "POST";
  await start(page);
  await expect(heading(page, "Looking for your trial")).toBeFocused();
  // Offline altogether: the page does not promise a trial it has not seen.
  trial.drop = () => true;
  await expect(page.getByText("We do not know yet whether your trial started.")).toBeVisible();
  trial.drop = (method) => method === "POST";
  await page.evaluate(() => {
    const session = JSON.parse(sessionStorage.getItem("tangebricks-trial")!) as { sentAt: number };
    sessionStorage.setItem("tangebricks-trial", JSON.stringify({ ...session, sentAt: session.sentAt - 60_000 }));
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: "That trial did not start" })).toBeVisible();

  // The start arrived but its answer did not, and the page was reloaded: the trial is found, not started twice.
  let hold = () => {};
  trial.cloudflare.options.holdDatabase = new Promise<void>((resolve) => (hold = resolve));
  trial.drop = null;
  await page.route(`${API}/v1/trial`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await start(page);
  await expect(heading(page, "Setting up your app")).toBeVisible();
  trial.drop = () => true;
  await expect(page.getByRole("main").getByText("We lost contact with the trial service.")).toBeVisible();
  await expect(page.getByRole("status")).toContainText("We lost contact");
  await page.reload();
  await expect(page.getByText("Your trial is not lost.")).toBeVisible();
  trial.drop = null;
  hold();
  await expect(heading(page, "Your app is ready")).toBeVisible({ timeout: 20_000 });
  expect(trial.cloudflare.seen.creates).toBe(1);
});

test.describe("everyone's limit", () => {
  test.use({ vars: { TRIALS_PER_HOUR: "1" } });
  test("says it is not this visitor's doing", async ({ page, trial }) => {
    await trial.start("B".repeat(43), { ip: "198.51.100.9" });
    await start(page);
    await expect(page.getByRole("heading", { name: "Too many people are trying this right now" })).toBeVisible();
  });
});

test("a double click starts once, storage may be refused, and AI may be missing", async ({ page, trial }) => {
  trial.cloudflare.options.refuseAi = true;
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new Error("refused");
    };
  });
  await page.goto("/");
  await page.getByRole("checkbox").check();
  await page.locator(".stand-in").waitFor();
  await page.waitForTimeout(100);
  await page.getByRole("button", { name: "Start my app" }).dblclick();
  await expect(page.getByRole("main").getByText("Do not reload or close this tab")).toBeVisible();
  await expect(heading(page, "Your app is ready")).toBeVisible({ timeout: 20_000 });
  expect(trial.requests.filter((r) => r.method() === "POST")).toHaveLength(1);
  await expect(page.getByText("Give AI replies. Cloudflare did not allow them in this trial.")).toBeVisible();
  await page.getByRole("button", { name: "I have claimed it" }).click();
  await page.getByRole("button", { name: "Yes, delete your copies" }).click();
  await expect(page.getByText("AI replies. Cloudflare did not allow them")).toBeVisible();
});

test("terms that changed while the page was open: said in words, and nothing starts", async ({ page, trial }) => {
  await page.route(`${API}/v1/trial`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = { ...(route.request().postDataJSON() as Record<string, unknown>), acceptTrialTerms: "2020-01-01" };
    await route.continue({ postData: JSON.stringify(body) });
  });
  await start(page);
  await expect(page.getByRole("heading", { name: "Our terms have changed" })).toBeVisible();
  expect(trial.cloudflare.seen.creates).toBe(0);
});

test("a start answered 'unavailable' is looked up, not dropped", async ({ page, trial }) => {
  await page.route(`${API}/v1/trial`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, status: 503, json: { error: { code: "unavailable", message: "x" } } });
  });
  await start(page);
  await expect(heading(page, "Your app is ready")).toBeVisible({ timeout: 20_000 });
  expect(trial.cloudflare.seen.creates).toBe(1);
});

test("deleted from another tab: this one ends and still leads to the steps", async ({ page, trial }) => {
  await start(page);
  await expect(heading(page, "Your app is ready")).toBeVisible({ timeout: 20_000 });
  await trial.call("POST", "/v1/trial/forget", { key: await keyOf(page) });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(heading(page, "This trial has ended")).toBeVisible();
  await page.getByRole("button", { name: "I claimed it in time" }).click();
  await expect(page.locator(".line code").filter({ hasText: /^https/ })).toHaveText(APP_URL);
});

test("the keyboard alone does it all, with a visible focus at every stop", async ({ page, trial: _trial }) => {
  await page.goto("/");
  await page.getByRole("checkbox").waitFor();
  const seen: string[] = [];
  const to = async (name: RegExp) => {
    for (let n = 0; n < 40; n++) {
      await page.keyboard.press("Tab");
      const at = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement;
        const style = getComputedStyle(el);
        const name = el instanceof HTMLInputElement ? el.type : (el.textContent ?? "");
        return { name, ring: style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2 };
      });
      seen.push(at.name);
      expect(at.ring, `focus ring on ${at.name}`).toBe(true);
      if (name.test(at.name)) return;
    }
    throw new Error(`the keyboard never reached ${name}: ${seen.join(" | ")}`);
  };
  await to(/^checkbox$/);
  await page.keyboard.press("Space");
  await page.locator(".stand-in").waitFor();
  await page.waitForTimeout(100);
  await to(/^Start my app$/);
  await page.keyboard.press("Enter");
  await expect(heading(page, "Your app is ready")).toBeFocused({ timeout: 20_000 });
  await to(/^Open your app/);
  await to(/^Keep this app/);
  await to(/^I have claimed it$/);
  await page.keyboard.press("Enter");
  await to(/^Yes, delete your copies$/);
  await page.keyboard.press("Enter");
  await expect(heading(page, /Your app is yours/)).toBeFocused();
});
