// Story 16.8: a person downloads their data and deletes their account, and an owner downloads and deletes an organization, in the
// pages for it. Each test has people of its own. The server runs in this process, so `later` moves its clock.
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { githubPageAnswers } from "./github-stand-in.ts";
import { DESKTOP_VIEWPORT, PHONE_VIEWPORT, expectAxeClean, expectNoHorizontalOverflow } from "./phone-guard.ts";
import { expect, studioTest } from "./studio-test.ts";

const test = studioTest();
const PASSWORD = "Password12345!";
const realNow = Date.now;
test.afterEach(() => {
  Date.now = realNow;
});
const later = (minutes: number) => {
  Date.now = () => realNow() + minutes * 60_000;
};

async function signUp(page: Page, label: string) {
  const id = crypto.randomUUID().slice(0, 8);
  const person = { email: `${label}-${id}@example.test`, name: `${label} ${id}` };
  const made = await page.request.post("/api/auth/sign-up/email", { data: { ...person, password: PASSWORD } });
  expect(made.ok(), await made.text()).toBe(true);
  return person;
}
async function organization(page: Page, name: string, withProject = true) {
  const made = (await (await page.request.post("/api/orgs", { data: { name } })).json()) as { org: { id: string } };
  const project = `own-${crypto.randomUUID().slice(0, 8)}`;
  if (withProject) expect((await page.request.post(`/api/orgs/${made.org.id}/projects`, { data: { project } })).status()).toBe(201);
  return { id: made.org.id, project };
}
async function join(owner: Page, member: Page, email: string, orgId: string, role: string) {
  const { invite } = (await (await owner.request.post(`/api/orgs/${orgId}/members`, { data: { email, role } })).json()) as { invite: { id: string } };
  expect((await member.request.post(`/api/me/invites/${invite.id}/accept`, { data: { expectedRole: role } })).status()).toBe(200);
}
const signIn = async (page: Page, email: string) => {
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(PASSWORD);
  await page.getByTestId("auth-submit-button").click();
};
const fillDelete = async (page: Page, typed: string, password?: string) => {
  await page.getByTestId("delete-confirm").fill(typed);
  if (password !== undefined) await page.getByTestId("delete-password").fill(password);
};
const shot = (page: Page, name: string) => (process.env.OWN_DATA_SHOTS ? page.screenshot({ path: `${process.env.OWN_DATA_SHOTS}/${name}.png` }) : null);

test("the download is refused in words, and works after signing in again", async ({ page }) => {
  const person = await signUp(page, "reader");
  await page.goto("/");
  await page.getByTestId(/^(phone-)?account(-menu)?-trigger$/).click();
  await page.getByTestId("account-own").click();
  await expect(page.getByTestId("account-page")).toContainText(person.email);
  await expectAxeClean(page, "account");

  later(11);
  await page.getByTestId("download-start").click();
  const refused = page.getByTestId("download-refused");
  await expect(refused).toContainText("within ten minutes after you sign in");
  await expect(refused).toBeFocused();
  await expect(page.getByTestId("download-status")).toBeEmpty();
  await shot(page, "download-refused");
  Date.now = realNow;

  await refused.getByRole("button").click();
  await expect(page.getByTestId("session-ended")).toContainText("Sign in to download your data.");
  await signIn(page, person.email);
  await expect(page).toHaveURL(/\/account\?go=download$/);
  await expect(page.locator("#download-heading")).toBeFocused();
  const file = page.waitForEvent("download");
  await page.getByTestId("download-start").dblclick();
  const saved = await file;
  expect(saved.suggestedFilename()).toMatch(/^tangebricks-account-.*\.json$/);
  const text = await readFile((await saved.path())!, "utf8");
  expect((JSON.parse(text) as { end: { complete: boolean } }).end.complete).toBe(true);
  await expect(page.getByTestId("download-status")).toContainText("Studio is making the file");
  await expect(refused).toHaveCount(0);
});

for (const [size, viewport] of [
  ["desktop", DESKTOP_VIEWPORT],
  ["phone", PHONE_VIEWPORT],
] as const)
  test(`an owner deletes an organization, and another tab forgets it (${size})`, async ({ page, context }) => {
    await page.setViewportSize(viewport);
    await signUp(page, "owner");
    const name = `Doomed ${size}`;
    const org = await organization(page, name);
    const kept = await organization(page, "Kept team");
    const other = await context.newPage();
    await other.setViewportSize(DESKTOP_VIEWPORT);
    await other.goto(`/p/${org.project}/settings?section=organization`);
    await expect(other.getByTestId("settings-organization")).toContainText(name);
    await other.evaluate(
      ([gone, stays]) => {
        sessionStorage.setItem(`studio:proposalOps:${gone}:p1`, "[]");
        sessionStorage.setItem(`studio:proposalOps:${stays}:p1`, "[]");
      },
      [org.project, kept.project] as const,
    );

    await page.goto(`/o/${org.id}/settings`);
    const remove = page.getByTestId("delete-submit");
    await expect(page.getByTestId("organization-page")).toBeVisible();
    await expectAxeClean(page, `organization ${size}`);
    await expectNoHorizontalOverflow(page, `organization ${size}`);
    await fillDelete(page, "Doomed");
    await expect(remove).toHaveAttribute("aria-disabled", "true");
    await fillDelete(page, name);
    await remove.scrollIntoViewIfNeeded();
    await shot(page, `organization-${size}`);
    let sent = 0;
    page.on("request", (request) => (sent += request.method() === "DELETE" ? 1 : 0));
    await remove.dblclick();
    const done = page.getByTestId("organization-deleted");
    await expect(done.getByRole("heading", { level: 1 })).toHaveText(`${name} is deleted.`);
    await expect(done.getByRole("heading", { level: 1 })).toBeFocused();
    await expect(done).toContainText("Apps in your own Cloudflare account keep running");
    expect(sent).toBe(1);
    await shot(page, `organization-deleted-${size}`);
    await expectAxeClean(page, `organization deleted ${size}`);
    await expectNoHorizontalOverflow(page, `organization deleted ${size}`);

    await expect(other).not.toHaveURL(new RegExp(org.project));
    await expect(other.locator("body")).not.toContainText(name);
    await expect
      .poll(() => other.evaluate(() => Object.keys(sessionStorage).filter((key) => key.includes("proposalOps"))))
      .toEqual([`studio:proposalOps:${kept.project}:p1`]);
  });

test("a member who is no owner reads whom to ask, and gets no button", async ({ page, browser }) => {
  const owner = await signUp(page, "boss");
  const org = await organization(page, "Team of the boss", false);
  const second = await (await browser.newContext({ viewport: PHONE_VIEWPORT })).newPage();
  const member = await signUp(second, "member");
  await join(page, second, member.email, org.id, "admin");
  await second.goto(`/o/${org.id}/settings`);
  await expect(second.getByTestId("owners-only")).toContainText(`Ask ${owner.name}.`);
  await expect(second.getByTestId("delete-submit")).toHaveCount(0);
  await expect(second.getByTestId("download-start")).toHaveCount(0);
  await second.context().close();
});

test("an only owner is sent to the organization first; then the account goes, in every tab", async ({ page, context, browser }) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const leaver = await signUp(page, "leaver");
  const org = await organization(page, "Shared team", false);
  const second = await (await browser.newContext()).newPage();
  const colleague = await signUp(second, "colleague");
  await join(page, second, colleague.email, org.id, "admin");

  await page.goto("/account");
  await expectAxeClean(page, "account on a phone");
  await expectNoHorizontalOverflow(page, "account on a phone");
  await shot(page, "account-phone");
  await fillDelete(page, leaver.email, "not the password");
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("delete-refused")).toContainText("That password is wrong.");
  await fillDelete(page, leaver.email, PASSWORD);
  await page.getByTestId("delete-submit").click();
  const refused = page.getByTestId("delete-refused");
  await expect(refused).toContainText("only owner");
  await expect(refused).toBeFocused();
  await shot(page, "only-owner-phone");
  await refused.getByRole("link", { name: "Shared team" }).click();
  await expect(page.getByTestId("settings-members")).toHaveAttribute("data-state", "ready");
  const members = (await (await page.request.get(`/api/orgs/${org.id}/members`)).json()) as { members: { userId: string; email: string }[] };
  const them = members.members.find((m) => m.email === colleague.email)!;
  expect((await page.request.patch(`/api/orgs/${org.id}/members/${them.userId}`, { data: { role: "owner" } })).status()).toBe(200);

  const other = await context.newPage();
  await other.goto("/account");
  await expect(other.getByTestId("account-page")).toContainText(leaver.email);
  await page.goto("/account");
  await page.evaluate(() => localStorage.setItem("studio.push.offer-declined", "1"));
  await fillDelete(page, leaver.email.toUpperCase(), PASSWORD);
  await page.getByTestId("delete-submit").dblclick();
  const done = page.getByTestId("account-deleted");
  await expect(done.getByRole("heading", { level: 1 })).toHaveText("Your account is deleted.");
  await expect(done.getByRole("heading", { level: 1 })).toBeFocused();
  await expect(done).toContainText("Shared team");
  await shot(page, "account-deleted-phone");
  await expectAxeClean(page, "account deleted");
  await expectNoHorizontalOverflow(page, "account deleted");
  expect(
    await page.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter((key) => /^(studio|tangebricks|px_)/.test(key))),
  ).toEqual([]);
  await expect(other.getByTestId("auth-screen")).toBeVisible();
  await expect(other.locator("body")).not.toContainText(leaver.email);
  await done.getByRole("link", { name: "Go to the sign-in page" }).click();
  await expect(page.getByTestId("auth-screen")).toBeVisible();
  await expect(page.getByTestId("session-ended")).toHaveCount(0);
  await second.context().close();
});

test("without a password a new sign-in is the proof", async ({ page }) => {
  await githubPageAnswers(page, { code: "person-168" });
  await page.goto("/sign-in?redirect=%2Faccount");
  await page.getByTestId("auth-github-button").click();
  await expect(page.getByTestId("delete-form")).toBeVisible();
  await expect(page.getByTestId("delete-password")).toHaveCount(0);
  later(11);
  await page.reload();
  await page.getByTestId("delete-sign-in").getByRole("button").click();
  await expect(page.getByTestId("session-ended")).toContainText("This page deleted nothing.");
  Date.now = realNow;
  await page.getByTestId("auth-github-button").click();
  await expect(page).toHaveURL(/\/account\?go=delete$/);
  await fillDelete(page, "github-168@example.com");
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("account-deleted")).toBeVisible();
});

test("a lost answer: the page looks before it says anything", async ({ page }) => {
  test.setTimeout(90_000);
  const person = await signUp(page, "unlucky");
  const org = await organization(page, "Lost and found");
  await page.goto(`/o/${org.id}/settings`);
  // It never arrived: the organization is still there.
  await page.route(`**/api/orgs/${org.id}`, (route) => route.abort(), { times: 1 });
  await fillDelete(page, "Lost and found");
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("delete-status")).toContainText("Checking what happened");
  await expect(page.getByTestId("delete-not-done")).toContainText("Nothing was deleted.", { timeout: 20_000 });
  // It arrived, and only the answer got lost: the page finds out and asks for the rest.
  const lose = async (route: import("@playwright/test").Route) => {
    await route.fetch();
    await route.abort();
  };
  await page.route(`**/api/orgs/${org.id}`, lose, { times: 1 });
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("organization-deleted")).toContainText("Lost and found is deleted.", { timeout: 20_000 });
  await expect(page.getByTestId("organization-deleted")).toContainText("was lost with the answer");

  await page.goto("/account");
  await page.route("**/api/me/delete", lose, { times: 1 });
  await fillDelete(page, person.email, PASSWORD);
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("account-deleted")).toContainText("Your account is most likely deleted.", { timeout: 20_000 });
});

test("a session that had ended, or belongs to somebody else now, deletes nothing and says so", async ({ page }) => {
  const shown = await signUp(page, "shown");
  await page.goto("/account");
  await expect(page.getByTestId("delete-alone")).toBeVisible();
  // In another tab they signed out and in as somebody else.
  await page.request.post("/api/auth/sign-out", { data: {} });
  const now = await signUp(page, "now");
  await fillDelete(page, shown.email, PASSWORD);
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("delete-refused")).toContainText("signed in to another account now");
  expect((await page.request.get("/api/auth/me")).status()).toBe(200);

  await page.reload();
  await expect(page.getByTestId("account-page")).toContainText(now.email);
  await page.request.post("/api/auth/sign-out", { data: {} });
  await fillDelete(page, now.email, PASSWORD);
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("session-ended")).toContainText("This page deleted nothing.");
  await expect(page.getByTestId("account-deleted")).toHaveCount(0);
  await signIn(page, now.email);
  await expect(page.getByTestId("account-page")).toContainText(now.email);
});

test("a tab with a refused try shows what another tab did since", async ({ page, context }) => {
  const person = await signUp(page, "twice");
  const org = await organization(page, "Twice");
  const other = await context.newPage();
  await other.route(`**/api/orgs/${org.id}`, (route) => route.fulfill({ status: 409, json: { error: { code: "ORG_DEPLOY_RUNNING", message: "running" } } }));
  await other.goto(`/o/${org.id}/settings`);
  await fillDelete(other, "Twice");
  await other.getByTestId("delete-submit").click();
  await expect(other.getByTestId("delete-refused")).toContainText("deploy or rollback");
  await page.goto(`/o/${org.id}/settings`);
  await fillDelete(page, "Twice");
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("organization-deleted")).toBeVisible();
  await expect(other.getByTestId("organization-gone")).toBeVisible();
  await expect(other.getByTestId("settings-members")).toHaveCount(0);

  await other.goto("/account");
  await fillDelete(other, person.email, "not the password");
  await other.getByTestId("delete-submit").click();
  await expect(other.getByTestId("delete-refused")).toBeVisible();
  await page.goto("/account");
  await fillDelete(page, person.email, PASSWORD);
  await page.getByTestId("delete-submit").click();
  await expect(page.getByTestId("account-deleted")).toBeVisible();
  await expect(other.getByTestId("account-deleted")).toContainText("It was deleted from another tab.");
  await expect(other.locator("body")).not.toContainText(person.email);
});

test("what is not finished can be finished, and a failure on the way is said", async ({ page }) => {
  await signUp(page, "slow");
  const org = await organization(page, "Slow team");
  const kept = [{ project: org.project, envName: "production", accountName: "My account" }];
  const answers = [
    { status: 202, json: { ok: true, finished: false, pendingPurges: ["a", "b"], environmentsKept: kept, cloudflareNotConfirmed: 1 } },
    { status: 202, json: { ok: true, finished: false, pendingPurges: ["a", "b"] } },
    { status: 500, json: { error: { code: "INTERNAL" } } },
    { status: 200, json: { ok: true, finished: true, pendingPurges: [] } },
  ];
  await page.route(`**/api/orgs/${org.id}`, (route) => route.fulfill(answers.shift()!));
  await page.goto(`/o/${org.id}/settings`);
  await fillDelete(page, "Slow team");
  await page.getByTestId("delete-submit").click();
  const page202 = page.getByTestId("organization-deleted");
  await expect(page202).toContainText("the contents of 2 projects must still be removed");
  await expect(page.getByTestId("kept-environments")).toContainText(`${org.project}, production, on My account`);
  await expect(page.getByTestId("not-confirmed")).toBeVisible();
  await page.getByTestId("delete-finish").click();
  await expect(page.getByTestId("finish-failed")).toBeFocused();
  await page.getByTestId("delete-finish").click();
  await expect(page202).toContainText("Slow team is deleted.");
  await expect(page.getByTestId("kept-environments")).toBeVisible();
});

test("somebody who must confirm their address first can still delete the account", async ({ page }) => {
  await signUp(page, "unconfirmed");
  await page.route("**/api/auth/me", async (route) => {
    const answer = await route.fetch();
    const body = (await answer.json()) as { user: object };
    await route.fulfill({ response: answer, json: { ...body, user: { ...body.user, confirmEmail: true } } });
  });
  await page.goto("/");
  await expect(page.getByTestId("confirm-email")).toBeVisible();
  await page.getByTestId("open-account").click();
  await expect(page.getByTestId("delete-form")).toBeVisible();
  await expect(page.getByTestId("download-start")).toHaveCount(0);
  await expect(page.locator("#download")).toContainText("Confirm your email address first.");
});
