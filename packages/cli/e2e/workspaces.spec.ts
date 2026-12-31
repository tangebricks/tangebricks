// Story 15.12: workspaces and invites, API keys and plans.
import type { BrowserContext, Page } from "@playwright/test";
import { PASSWORD, expect, heading, looksRight, newEmail, person, signIn, test } from "./support.ts";
import type { App } from "./support.ts";

const NAME = `<img src=x onerror="document.title='run'">Bakery`;

/** Makes a workspace by the API for whoever is signed in, and answers its id. */
async function workspace(app: App, page: Page, name: string): Promise<string> {
  const made = await page.request.post(`${app.url}/api/workspaces`, { data: { name }, headers: { origin: app.url } });
  expect(made.ok(), await made.text()).toBe(true);
  return ((await made.json()) as { workspace: { id: string } }).workspace.id;
}

/** Makes an invite by the API and answers its link. */
async function inviteLink(app: App, page: Page, id: string, body: object): Promise<string> {
  const made = await page.request.post(`${app.url}/api/workspaces/${id}/invites`, { data: body, headers: { origin: app.url } });
  expect(made.ok(), await made.text()).toBe(true);
  return `${app.url}/account/#invite=${((await made.json()) as { token: string }).token}`;
}

const count = async (app: App, sql: string, ...values: string[]): Promise<number> =>
  (await app.db
    .prepare(`SELECT count(*) AS n FROM ${sql}`)
    .bind(...values)
    .first<{ n: number }>())!.n;

/** The app does what is asked, and the answer does not arrive. */
const lose = (page: Page, path: string, method: string) =>
  page.route(path, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    await route.fetch();
    await route.abort();
    await page.unroute(path);
  });

const open = async (context: BrowserContext, address: string): Promise<Page> => {
  const page = await context.newPage();
  await page.goto(address);
  return page;
};

test("one person makes a workspace and invites another, who makes an account and comes in", async ({ app, page, browser }) => {
  test.setTimeout(180_000);
  const owner = await person(app, page);
  await page.goto(`${app.url}/account/`);
  await looksRight(page, "40-account-with-all-groups");
  await page.getByRole("link", { name: "People in a workspace" }).click();
  await expect(page.getByText("You are in none yet.")).toBeVisible();
  await page.getByRole("link", { name: "Make a workspace" }).click();
  await heading(page, "Workspaces");
  await looksRight(page, "41-no-workspace");
  await page.getByLabel("Name of the workspace").fill(NAME);
  await page.getByRole("button", { name: "Make the workspace" }).click();
  await heading(page, "Your workspace");
  await expect(page.locator(".workspace")).toContainText(`Workspace: ${NAME}. You are an owner.`);
  await looksRight(page, "42-workspace-as-owner");
  expect(await page.title()).toContain("Your workspace");

  // An owner is invited only by an address; anybody else also by a link alone.
  await page.getByRole("link", { name: "Invites" }).click();
  await expect(page.getByText("There are none.")).toBeVisible();
  await looksRight(page, "43-invites-none");
  await page.getByLabel("Owner").check();
  await page.getByRole("button", { name: "Make the link" }).click();
  await expect(page.getByText("Type the email address of the new owner")).toBeVisible();
  await page.getByLabel("Admin").check();
  await page.getByRole("button", { name: "Make the link" }).click();
  await expect(page.locator("main p").filter({ hasText: "It is not sent for you" })).toBeFocused();
  const link = (await page.locator("code.key").textContent())!;
  const token = link.split("#invite=")[1]!;
  expect(link).toBe(`${app.url}/account/#invite=${token}`);
  await looksRight(page, "44-invite-link", [token]);
  await page.getByRole("button", { name: "I have it, go on" }).click();
  await expect(page.getByText("Anybody with the link")).toBeVisible();
  expect(await page.content()).not.toContain(token);
  await looksRight(page, "45-invites", [token]);

  // The other person has no account.
  const other = await browser.newContext(test.info().project.use);
  const guest = await open(other, link);
  await heading(guest, "You are invited");
  await looksRight(guest, "46-invited-signed-out", [token]);
  await guest.getByRole("button", { name: "Make an account" }).click();
  await heading(guest, "Make an account");
  const email = newEmail();
  await guest.getByLabel("Your name").fill("Sam");
  await guest.getByLabel("Email").fill(email);
  await guest.getByLabel("Password").fill(PASSWORD);
  await guest.getByRole("button", { name: "Make the account" }).click();
  await heading(guest, "You are invited");
  await looksRight(guest, "47-invited-signed-in", [token]);
  await guest.getByRole("button", { name: `Go in as ${email}` }).click();
  await expect(guest.getByText("You are in. You are an admin of this workspace.")).toBeVisible();
  await expect(guest.getByText("Only an owner can delete the workspace.")).toBeVisible();
  await looksRight(guest, "48-workspace-as-admin", [token]);

  // Somebody else opens the same link.
  const third = await browser.newContext();
  const late = await third.newPage();
  await person(app, late);
  await late.goto(link);
  await late.getByRole("button", { name: /^Go in as/ }).click();
  await expect(late.getByText("This invite was used already")).toBeVisible();
  await late.reload();
  await expect(late.getByText("Open the link of the invite again.")).toBeVisible();
  await looksRight(late, "49-invite-forgotten", [token]);
  await third.close();

  // The owner sees them, makes them a member, and removes them. The session ends in between.
  await page.getByRole("link", { name: /^Your account/ }).click();
  await page.getByRole("link", { name: "People in a workspace" }).click();
  await expect(page.getByText(`You (${owner})`)).toBeVisible();
  await looksRight(page, "50-people");
  await page.getByRole("link", { name: /^Change or remove/ }).click();
  await heading(page, "Change or remove a person");
  await expect(page.getByLabel("Admin")).toBeChecked();
  await looksRight(page, "51-person");
  await page.getByLabel("Member").check();
  await page.context().clearCookies();
  await page.getByRole("button", { name: "Save the role" }).click();
  await page.getByRole("button", { name: "Make this person a member" }).click();
  await expect(page.getByText("You were signed out. Sign in to go on.")).toBeVisible();
  await signIn(page, owner, PASSWORD);
  await heading(page, "Change or remove a person");
  await page.getByLabel("Member").check();
  await page.getByRole("button", { name: "Save the role" }).click();
  await expect(page.getByText("API keys with what an admin may do, and invites for admins, stop working")).toBeVisible();
  await looksRight(page, "51b-admin-to-member");
  await page.getByRole("button", { name: "Make this person a member" }).click();
  await expect(page.getByText("Saved. This person is a member now.")).toBeVisible();

  // A member sees why there is nothing to press.
  await guest.getByRole("link", { name: "Invites" }).click();
  await expect(guest.getByText("Only an owner or an admin of this workspace can invite people")).toBeVisible();
  await looksRight(guest, "52-invites-as-member");
  await guest.goto(`${app.url}/account/#/api-keys`);
  await expect(guest.getByText("Only an owner or an admin of this workspace can see, make and end its API keys.")).toBeVisible();
  await looksRight(guest, "53-keys-as-member");

  await page.getByRole("link", { name: /^Change or remove/ }).click();
  await page.getByRole("button", { name: "Remove from the workspace" }).click();
  await expect(page.locator("main p").filter({ hasText: "This removes the person" })).toBeFocused();
  await looksRight(page, "54-remove-person");
  await page.getByRole("button", { name: "Remove this person" }).click();
  await expect(page.getByText("This person is not in the workspace any more.")).toBeVisible();
  await guest.reload();
  await expect(guest.getByText("or you are not in it")).toBeVisible();
  await looksRight(guest, "55-not-in-it");
  await other.close();
});

test("an invite for an address is only for its owner, and is taken back", async ({ app, page, browser }) => {
  await person(app, page);
  const id = await workspace(app, page, "Bakery");
  const context = await browser.newContext();
  const guest = await context.newPage();
  const email = await person(app, guest, { proven: true });
  const wrong = await person(app, guest, { proven: true });
  const link = await inviteLink(app, page, id, { role: "admin", email });
  await guest.goto(link);
  await guest.getByRole("button", { name: `Go in as ${wrong}` }).click();
  await expect(guest.getByText("This invite is for another email address")).toBeVisible();
  await looksRight(guest, "56-invite-for-another-address", [link.split("=")[1]!]);
  expect(await count(app, "mw_members WHERE workspace_id = ?", id)).toBe(1);
  // The invite waits while the right person signs in.
  await guest.getByRole("button", { name: "Use another account" }).click();
  await signIn(guest, email, PASSWORD);
  await expect(guest.getByText("This invite makes you an admin of Bakery.")).toBeVisible();
  await guest.goto(`${app.url}/account/#/workspaces`);
  await expect(guest.getByRole("button", { name: "Go in: workspace Bakery" })).toBeVisible();
  await looksRight(guest, "57-invites-for-you");

  await page.goto(`${app.url}/account/#/invites`);
  await page.getByRole("button", { name: `Take back the invite for ${email}` }).click();
  await looksRight(page, "58-take-back");
  await lose(page, "**/api/workspaces/*/invites/*", "DELETE");
  await page.getByRole("button", { name: "Take the invite back" }).click();
  await expect(page.getByText("No clear answer came, so the link may still work.")).toBeVisible();
  await page.getByRole("button", { name: "Take the invite back" }).click();
  await expect(page.getByText("The invite is not there any more.")).toBeVisible();
  await guest.getByRole("button", { name: "Go in: workspace Bakery" }).click();
  await expect(guest.getByText("This invite does not exist any more.")).toBeVisible();
  expect(await count(app, "mw_members WHERE workspace_id = ?", id)).toBe(1);
  await context.close();
});

test("two tabs work in two workspaces, and a lost answer makes nothing twice", async ({ app, page, context }) => {
  await person(app, page);
  const [bakery, garage] = [await workspace(app, page, "Bakery"), await workspace(app, page, "Garage")];
  await page.goto(`${app.url}/account/#/api-keys`);
  await expect(page.getByText("Choose the workspace:")).toBeVisible();
  await looksRight(page, "60-choose-workspace");
  await page.getByRole("link", { name: "Bakery" }).click();
  await expect(page.locator(".workspace")).toContainText("Workspace: Bakery.");
  await looksRight(page, "61-keys-none");
  const second = await open(context, `${app.url}/account/#/api-keys/${garage}`);
  await expect(second.locator(".workspace")).toContainText("Workspace: Garage.");
  const make = async (tab: Page, name: string) => {
    await tab.getByLabel("Name of the key").fill(name);
    await tab.getByRole("button", { name: "Make the key" }).click();
  };
  await make(second, "Garage door");
  await expect(second.getByText("You cannot see it again.")).toBeVisible();
  const key = (await second.locator("code.key").textContent())!;
  expect(key).toMatch(/^sk_live_/);
  await looksRight(second, "62-key-once", [key]);
  await second.getByRole("button", { name: "I have it, go on" }).click();
  await expect(second.getByText("Only reads: what a member may do, without changes")).toBeVisible();
  expect(await second.content()).not.toContain(key);

  // The first tab is still in the other workspace.
  await lose(page, "**/api/api-keys", "POST");
  await make(page, NAME);
  await expect(page.getByText("No clear answer came, so the key may be made or not.")).toBeVisible();
  await page.getByRole("button", { name: "Make the key" }).click();
  await expect(page.getByText("was made by the try before, but its text got lost")).toBeVisible();
  expect(await count(app, "key_api_keys WHERE workspace_id = ?", bakery)).toBe(1);
  expect(await count(app, "key_api_keys WHERE workspace_id = ?", garage)).toBe(1);
  await looksRight(page, "63-keys");
  await page.getByRole("button", { name: /^End the key/ }).click();
  await looksRight(page, "64-end-key");
  await page.getByRole("button", { name: "End this key" }).click();
  await expect(page.getByText("The key is ended.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Keys that are over" })).toBeVisible();
  expect(await count(app, "key_api_keys WHERE revoked = 0 AND workspace_id = ?", garage)).toBe(1);

  // Loading the page again stays in the workspace.
  await page.reload();
  await expect(page.locator(".workspace")).toContainText("Workspace: Bakery.");
  await page.getByRole("button", { name: "Choose another workspace" }).click();
  await expect(page.getByText("Choose the workspace:")).toBeFocused();
  await page.getByRole("link", { name: "Garage" }).click();
  await expect(page.locator(".workspace")).toContainText("Workspace: Garage.");

  // A workspace whose answer got lost: the list comes first.
  await page.goto(`${app.url}/account/#/workspaces`);
  await lose(page, "**/api/workspaces", "POST");
  await page.getByLabel("Name of the workspace").fill("Garden");
  await page.getByRole("button", { name: "Make the workspace" }).click();
  await expect(page.getByText("Look at the list before you try again.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Garden" })).toHaveCount(1);
});

test("the workspace's own rules: two-factor sign-in, the only owner, and deleting", async ({ app, page, browser }) => {
  await person(app, page);
  const id = await workspace(app, page, "Bakery");
  await page.goto(`${app.url}/account/#/workspace/${id}`);
  await page.getByLabel("Everybody").check();
  await page.getByRole("button", { name: "Save the rule" }).click();
  await expect(page.getByText("Turn on two-factor sign-in for your own account first")).toBeVisible();
  await looksRight(page, "65-rule-needs-two-factor");

  // With the rule on, a member without it is told what to do.
  const context = await browser.newContext();
  const guest = await context.newPage();
  await person(app, guest);
  await guest.goto(await inviteLink(app, page, id, { role: "member" }));
  await lose(guest, "**/api/workspaces/invites/*/accept", "POST");
  await guest.getByRole("button", { name: /^Go in as/ }).click();
  await expect(guest.getByText("No clear answer came, so you may be in the workspace or not.")).toBeVisible();
  await guest.getByRole("button", { name: /^Go in as/ }).click();
  await expect(guest.getByText("The invite was used, most likely by you just now.")).toBeVisible();
  await guest.getByRole("link", { name: "Bakery" }).click();
  await app.db.prepare("UPDATE mw_workspaces SET two_factor_rule = 'everyone' WHERE id = ?").bind(id).run();
  await guest.getByRole("link", { name: "The people in it" }).click();
  await expect(guest.getByText("This workspace wants two-factor sign-in from you.")).toBeVisible();
  await looksRight(guest, "66-two-factor-wanted");
  // Leaving is always possible.
  await guest.goto(`${app.url}/account/#/workspace/${id}`);
  await guest.getByRole("button", { name: "Leave this workspace" }).click();
  await guest.getByRole("button", { name: "Leave the workspace" }).click();
  await expect(guest.getByText("You are not in that workspace any more.")).toBeVisible();
  await context.close();
  await app.db.prepare("UPDATE mw_workspaces SET two_factor_rule = 'off' WHERE id = ?").bind(id).run();

  await page.getByRole("button", { name: "Leave this workspace" }).click();
  await looksRight(page, "67-leave");
  await page.getByRole("button", { name: "Leave the workspace" }).click();
  await expect(page.getByText("You are its only owner, so you cannot leave.")).toBeVisible();
  await page.getByRole("button", { name: "Go back, change nothing" }).click();
  await page.getByLabel("Type the name of the workspace to go on").fill("bakery");
  await page.getByRole("button", { name: "Delete the workspace" }).click();
  await expect(page.getByText("Type the name as it is written above")).toBeVisible();
  await lose(page, `**/api/workspaces/${id}`, "DELETE");
  await page.getByLabel("Type the name of the workspace to go on").fill("Bakery");
  await page.getByRole("button", { name: "Delete the workspace" }).click();
  await expect(page.getByText("The workspace is not there any more.")).toBeVisible();
  expect(await count(app, "mw_workspaces WHERE id = ?", id)).toBe(0);
});

test("an invite that somebody opened is not there for the next person on the same browser", async ({ app, page, browser }) => {
  await person(app, page);
  const link = await inviteLink(app, page, await workspace(app, page, "Bakery"), { role: "member" });
  const context = await browser.newContext();
  const guest = await context.newPage();
  await person(app, guest);
  await guest.goto(link);
  await expect(guest.getByRole("button", { name: /^Go in as/ })).toBeVisible();
  await guest.getByRole("link", { name: /^Your account/ }).click();
  await guest.getByRole("button", { name: "Sign out" }).click();
  await heading(guest, "Sign in");
  await guest.evaluate(() => (window.location.hash = "#/invite"));
  await expect(guest.getByText("Open the link of the invite again.")).toBeVisible();
  await context.close();
});

test("an invite can be made with the keyboard alone", async ({ app, page }) => {
  await person(app, page);
  await workspace(app, page, "Bakery");
  await page.goto(`${app.url}/account/#/invites`);
  await page.getByLabel("Their email address").focus();
  await page.keyboard.type("sam@example.test");
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Member")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByLabel("Admin")).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("7 days")).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.locator("main p").filter({ hasText: "Send this link to sam@example.test." })).toBeFocused();
  await expect(page.getByText("It makes them an admin of Bakery. It works once, until")).toBeVisible();
});

test("a plan that was paid once is changed to a cheaper and to the free one, and only as the page showed it", async ({ app, page, browser }) => {
  await person(app, page);
  const id = await workspace(app, page, "Bakery");
  await page.goto(`${app.url}/account/#/plan`);
  await expect(page.getByText("This is the plan now.")).toBeVisible();
  await looksRight(page, "70-plan-free");
  // This app has no key of a payment company.
  await page.getByRole("button", { name: "Choose PRO" }).click();
  await expect(page.getByText("€19.00 for a month, again and again until you cancel it.")).toBeVisible();
  await looksRight(page, "71-start-plan");
  await page.getByRole("button", { name: "Go to the payment page" }).click();
  await expect(page.getByText("This app cannot take payments yet.")).toBeVisible();

  const end = new Date(Date.now() + 20 * 86_400_000).toISOString();
  const pay = () => app.db.prepare("UPDATE sub_subscriptions SET plan_id = 'pro', current_period_end = ? WHERE workspace_id = ?").bind(end, id).run();
  await pay();
  await page.goto(`${app.url}/account/#/workspaces`);
  await page.goto(`${app.url}/account/#/plan/${id}`);
  await expect(page.getByText("It ends then by itself and is not charged again.")).toBeVisible();
  await looksRight(page, "72-plan-paid-once");
  await page.getByRole("button", { name: "Choose BASIC" }).click();
  await expect(page.getByText("You pay nothing for this.")).toBeVisible();
  await page.getByRole("button", { name: "Change to BASIC" }).click();
  await expect(page.getByText("The plan is BASIC now.")).toBeVisible();

  // Somebody pays for a dearer plan while this page asks whether to give up the cheap one.
  await page.getByRole("button", { name: "Choose FREE" }).click();
  await expect(page.getByText("What is left of BASIC")).toBeVisible();
  await looksRight(page, "73-give-up-plan");
  await pay();
  await page.getByRole("button", { name: "Change to FREE" }).click();
  await expect(page.getByText("The plan was changed meanwhile, so nothing was done.")).toBeVisible();
  expect(await count(app, "sub_subscriptions WHERE plan_id = 'pro' AND workspace_id = ?", id)).toBe(1);
  await page.getByRole("button", { name: "Choose FREE" }).click();
  await lose(page, "**/api/subscriptions/change", "POST");
  await page.getByRole("button", { name: "Change to FREE" }).click();
  await expect(page.getByText("No clear answer came, so the plan may be changed or not. This is how it is now")).toBeVisible();
  await expect(page.getByText("It costs nothing.")).toBeVisible();

  const context = await browser.newContext();
  const guest = await context.newPage();
  await person(app, guest);
  await guest.goto(await inviteLink(app, page, id, { role: "member" }));
  await guest.getByRole("button", { name: /^Go in as/ }).click();
  await heading(guest, "Your workspace");
  await guest.goto(`${app.url}/account/#/plan`);
  await expect(guest.getByText("Only an owner or an admin of this workspace can change or cancel the plan.")).toBeVisible();
  await expect(guest.getByRole("button", { name: /^Choose/ })).toHaveCount(0);
  await looksRight(guest, "74-plan-as-member");
  await context.close();
});

test("a plan that is charged again and again: paying elsewhere, canceling, and taking that back", async ({ app, page }) => {
  await person(app, page);
  const id = await workspace(app, page, "Bakery");
  // What the payment company would make of it, answered in the app's place.
  const asked: Array<[string, unknown]> = [];
  const now = { status: "active", cancel_at_period_end: false, current_period_end: new Date(Date.now() + 9 * 86_400_000).toISOString() };
  let linked = false;
  const pro = { id: "pro", name: "Pro", price_cents: 1900, billing_interval: "month", features: { max_projects: 10, priority_support: true }, created_at: "" };
  const current = () => ({
    workspace_id: id,
    plan_id: "pro",
    created_at: "",
    updated_at: "",
    ...now,
    plan: pro,
    provider_subscription_id: "sub_1",
    grace_ends_at: null,
    past_due_since: null,
  });
  let start: { status: number; json: object } = { status: 201, json: {} };
  await page.route("**/api/subscriptions/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/subscriptions/", "");
    if (path === "current") return linked ? route.fulfill({ json: { subscription: current() } }) : route.fallback();
    asked.push([path, route.request().postDataJSON()]);
    if (path === "start") return route.fulfill(start);
    if (path === "start/close") return route.fulfill({ json: { closed: true } });
    if (path === "cancel" && asked.filter(([one]) => one === "cancel").length === 1) return route.abort();
    if (path === "cancel" && (route.request().postDataJSON() as { immediately: boolean }).immediately) now.status = "canceled";
    else if (path === "cancel" || path === "resume") now.cancel_at_period_end = path === "cancel";
    return route.fulfill({ json: { success: true, subscription: current() } });
  });
  await page.route("https://pay.example.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>Pay</title>" }));

  await page.goto(`${app.url}/account/#/plan/${id}`);
  const go = async () => {
    await page.getByRole("button", { name: "Go to the payment page" }).click();
  };
  await page.getByRole("button", { name: "Choose PRO" }).click();
  for (const url of ["http://pay.example.test/1", "javascript:document.title='run'", "/pay", ""]) {
    start = { status: 201, json: { url, plan_id: "pro", expires_at: "" } };
    await go();
    await expect(page.getByText("The app answered no safe address for the payment")).toBeVisible();
  }
  start = { status: 409, json: { error: { code: "START_PENDING", message: "" } } };
  await go();
  await expect(page.getByText("Somebody in this workspace opened a payment page")).toBeFocused();
  await looksRight(page, "75-payment-page-open");
  await page.getByRole("button", { name: "Close that payment page" }).click();
  await expect(page.getByText("No payment page is open any more.")).toBeVisible();
  start = { status: 201, json: { url: "https://pay.example.test/1", plan_id: "pro", expires_at: "" } };
  await page.getByRole("button", { name: "Choose PRO" }).click();
  await go();
  await expect(page).toHaveURL("https://pay.example.test/1");
  expect(asked.at(-1)).toEqual(["start", { planId: "pro", returnPath: `/account/?from=payment#/plan/${id}` }]);
  await page.goto(`${app.url}/account/?from=payment#/plan/${id}`);
  await expect(page.getByText("Do not pay a second time.")).toBeVisible();
  await looksRight(page, "76-back-from-payment");

  linked = true;
  await page.reload();
  await expect(page.getByText("until you cancel it.")).toBeVisible();
  await expect(page.getByText("max projects: 10").or(page.getByText("This is the plan now."))).toBeVisible();
  await looksRight(page, "77-plan-charged-again");
  await page.getByRole("button", { name: "Cancel the plan" }).click();
  await looksRight(page, "78-cancel-plan");
  await page.getByRole("button", { name: "Cancel the plan" }).click();
  await expect(page.getByText("No clear answer came, so the plan may be canceled or go on.")).toBeVisible();
  await page.getByRole("button", { name: "Cancel the plan" }).click();
  await expect(page.getByText(/^The plan is canceled\. It works until .* and is not charged again\.$/)).toBeVisible();
  expect(asked.at(-1)).toEqual(["cancel", { immediately: false, subscriptionId: "sub_1" }]);
  await looksRight(page, "79-plan-canceled");
  await page.getByRole("button", { name: "Keep the plan" }).click();
  await expect(page.getByText("Nothing is charged now. It is charged again on")).toBeVisible();
  await page.getByRole("button", { name: "Keep the plan" }).click();
  await expect(page.getByText("The plan goes on.")).toBeVisible();
  expect(asked.at(-1)).toEqual(["resume", { subscriptionId: "sub_1" }]);

  // A cancel that worked, and only its answer got lost.
  await page.route("**/api/subscriptions/cancel", (route) => ((now.cancel_at_period_end = true), route.abort()));
  await page.getByRole("button", { name: "Cancel the plan" }).click();
  await page.getByRole("button", { name: "Cancel the plan" }).click();
  await expect(page.getByText("No clear answer came, so the plan may be canceled or go on.")).toBeVisible();
  await page.getByRole("button", { name: "Cancel the plan" }).click();
  await expect(page.getByText("your first try most likely worked")).toBeVisible();
  await page.unroute("**/api/subscriptions/cancel");
  now.cancel_at_period_end = false;

  // A payment that failed: nothing is paid for, so the only end is now.
  now.status = "past_due";
  await page.reload();
  await expect(page.getByText("The last payment did not work.")).toBeVisible();
  await looksRight(page, "80-payment-failed");
  await page.getByRole("button", { name: "Cancel the plan" }).click();
  await expect(page.getByRole("radio")).toHaveCount(1);
  await page.getByRole("button", { name: "Cancel the plan" }).click();
  await expect(page.getByText("The plan is canceled and has ended.")).toBeVisible();
  expect(asked.at(-1)).toEqual(["cancel", { immediately: true, subscriptionId: "sub_1" }]);
  // The app still names the plan. It is over all the same, and another one can be started.
  await expect(page.getByText("It was canceled and has ended. It is not charged again.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel the plan" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Choose PRO" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose BASIC" })).toBeVisible();
  await looksRight(page, "81-plan-ended");
});
