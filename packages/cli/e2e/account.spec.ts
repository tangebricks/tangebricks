import { PASSWORD, codeOf, expect, heading, looksRight, newEmail, person, signIn, test } from "./support.ts";

const NEW_PASSWORD = "another-horse-battery-staple-7";
const NAME = `<img src=x onerror="document.title='run'"><script>document.title='run'</script>`;

test("a person signs up, chooses a new password, turns on two-factor sign-in, ends a session and deletes the account", async ({ app, page, browser }) => {
  test.setTimeout(180_000);
  const said: string[] = [];
  page.on("console", (message) => said.push(message.text()));
  page.on("pageerror", (error) => said.push(String(error)));
  const email = newEmail();

  // Sign up.
  await page.goto(`${app.url}/`);
  await looksRight(page, "00-home-page");
  await page.getByRole("link", { name: "Your account" }).click();
  await heading(page, "Sign in");
  await looksRight(page, "01-sign-in");
  await page.getByRole("link", { name: "Make an account" }).click();
  await heading(page, "Make an account");
  await looksRight(page, "02-sign-up");
  await page.getByLabel("Your name").fill(NAME);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Make the account" }).click();
  await heading(page, "Your account");
  await expect(page.getByText(`You are signed in as ${email}.`)).toBeVisible();
  await looksRight(page, "03-account", [PASSWORD]);

  // Two-factor sign-in wants a proven address first; the emailed link proves it.
  await page.getByRole("link", { name: "Two-factor sign-in" }).click();
  await page.getByRole("button", { name: "Set it up" }).click();
  await looksRight(page, "04-prove-email");
  await page.getByRole("link", { name: "Send me the link" }).click();
  await heading(page, "Forgotten your password?");
  await looksRight(page, "05-forgot-password");
  await page.getByRole("button", { name: "Send the link" }).click();
  const sent = page.getByText("If this address has an account");
  const words = await sent.textContent();
  await looksRight(page, "06-link-sent");
  await page.goto(`${app.url}/account/#/forgot-password`);
  await page.reload();
  await page.getByLabel("Email").fill(newEmail());
  await page.getByRole("button", { name: "Send the link" }).click();
  await expect(sent).toHaveText(words!);

  const link = /https?:\/\/\S*#reset-token=[^\s"<]+/.exec(await app.mail(email, "password-reset"))![0];
  const token = link.split("reset-token=")[1]!;
  await page.goto(link);
  await heading(page, "Choose a new password");
  await looksRight(page, "07-new-password", [token]);
  await page.getByLabel("New password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Save the password" }).click();
  await heading(page, "Sign in");
  await looksRight(page, "08-password-changed", [token, NEW_PASSWORD]);

  await signIn(page, email, PASSWORD);
  await expect(page.getByRole("alert").filter({ hasText: "The email or the password is not right." })).toBeVisible();
  await looksRight(page, "09-wrong-password", [PASSWORD]);
  await signIn(page, email, NEW_PASSWORD);
  await heading(page, "Your account");

  // Turn on two-factor sign-in.
  await page.getByRole("link", { name: "Two-factor sign-in" }).click();
  await looksRight(page, "10-two-factor-off");
  await page.getByRole("button", { name: "Set it up" }).click();
  const key = (await page.locator("code.key").textContent())!;
  const bare = key.replace(/\s/g, "");
  await looksRight(page, "11-two-factor-key", [bare]);
  await page.getByLabel("Code from your authenticator app").fill(codeOf(key, -1));
  await page.getByRole("button", { name: "Turn it on" }).click();
  await expect(page.getByRole("list", { name: "Recovery codes" })).toBeVisible();
  const codes = await page.getByRole("list", { name: "Recovery codes" }).getByRole("listitem").allTextContents();
  expect(codes.length).toBeGreaterThan(5);
  await looksRight(page, "12-recovery-codes", [bare, codes[0]!]);
  await page.getByRole("button", { name: "I have saved them" }).click();
  await expect(page.getByText(`It is on. You have ${codes.length} recovery codes left.`)).toBeVisible();
  await looksRight(page, "13-two-factor-on", codes);

  // Sign out and in again, with the second step.
  await page.getByRole("link", { name: "Your account" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("You are signed out.")).toBeVisible();
  await signIn(page, email, NEW_PASSWORD);
  await heading(page, "Enter your code");
  await looksRight(page, "14-second-step", [NEW_PASSWORD]);
  await page.getByLabel("Code").fill("000000");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("That code is not right")).toBeVisible();
  await page.getByLabel("Code").fill(codeOf(key, 0));
  await page.getByRole("button", { name: "Sign in" }).click();
  await heading(page, "Your account");

  // Another device signs in with a recovery code; this one ends that session.
  const other = await browser.newContext();
  const phone = await other.newPage();
  await phone.goto(`${app.url}/account/#/sessions`);
  await heading(phone, "Sign in");
  await signIn(phone, email, NEW_PASSWORD);
  await phone.getByLabel("Code").fill(codes[0]!);
  await phone.getByRole("button", { name: "Sign in" }).click();
  await heading(phone, "Where you are signed in");
  await page.getByRole("link", { name: "Where you are signed in" }).click();
  await looksRight(page, "15-sessions");
  await page.getByRole("button", { name: /^Sign out .*, last used/ }).click();
  await expect(page.getByText("You are signed in nowhere else.")).toBeVisible();
  await looksRight(page, "16-session-ended");
  // The other device finds out at its next step, signs in, and is back where it was.
  await phone.getByRole("button", { name: "Sign out everywhere else" }).click();
  await expect(phone.getByText("You were signed out. Sign in to go on.")).toBeVisible();
  await looksRight(phone, "17-you-were-signed-out");
  await other.close();

  // Delete the account.
  await page.goto(`${app.url}/account/#/delete-account`);
  await heading(page, "Delete your account");
  await looksRight(page, "18-delete-account");
  await page.getByLabel("Type").fill("delete");
  await page.getByLabel("Code from your authenticator app").fill(codeOf(key, 1));
  await page.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.getByText("Your account is deleted.")).toBeVisible();
  expect(await app.db.prepare('SELECT count(*) AS n FROM "user" WHERE "email" = ?').bind(email).first()).toEqual({ n: 0 });

  // The refused password, the wrong code and "who is it" are answers the browser itself lists; nothing else was written.
  expect(said.filter((line) => !/Failed to load resource: the server responded with a status of 4\d\d/.test(line))).toEqual([]);
});

test("a code by email signs in and makes an account, with the keyboard alone", async ({ app, page }) => {
  await page.route("**/api/auth/methods", async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...((await answer.json()) as object), passwords: false } });
  });
  const email = newEmail();
  await page.goto(`${app.url}/account/#/sign-up`);
  await heading(page, "Make an account");
  await looksRight(page, "20-sign-up-with-code");
  // From the top of the page: the app's name, then the form.
  for (const text of [undefined, "Pat", email]) {
    await page.keyboard.press("Tab");
    if (text) await page.keyboard.type(text);
  }
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Code from the email")).toBeFocused();
  await looksRight(page, "21-code-sent");
  await page.keyboard.type("000000");
  await page.keyboard.press("Enter");
  await expect(page.getByText("That code is not right.")).toBeVisible();
  await expect(page.getByLabel("Code from the email")).toBeFocused();
  await page.keyboard.type(/\b\d{6}\b/.exec(await app.mail(email, "email-otp"))![0]);
  await page.keyboard.press("Enter");
  await heading(page, "Your account");
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  // Every control can be reached, shows where the focus is, and a new screen puts it on its heading.
  const reached: string[] = [];
  for (let i = 0; i < 9; i++) {
    await page.keyboard.press("Tab");
    reached.push(
      await page.evaluate(
        () => `${document.activeElement!.textContent}${getComputedStyle(document.activeElement!).outlineStyle === "none" ? " (no ring)" : ""}`,
      ),
    );
  }
  expect(reached).toEqual([
    "Where you are signed in",
    "Two-factor sign-in",
    "Delete your account",
    "Workspaces",
    "People in a workspace",
    "Invites",
    "API keys",
    "Plan",
    "Sign out",
  ]);
  for (let i = 0; i < 7; i++) await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Two-factor sign-in" })).toBeFocused();
});

test("somebody with a password can use a code by email instead", async ({ app, page }) => {
  const email = await person(app, page);
  await page.context().clearCookies();
  await page.goto(`${app.url}/account/#/sign-in`);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Use a code by email instead" }).click();
  await expect(page.getByLabel("Email")).toBeFocused();
  await expect(page.getByLabel("Email")).toHaveValue(email);
  await page.getByRole("button", { name: "Email me a code" }).click();
  await page.getByLabel("Code from the email").fill(/\b\d{6}\b/.exec(await app.mail(email, "email-otp"))![0]);
  await page.getByRole("button", { name: "Sign in" }).click();
  await heading(page, "Your account");
});

test("after a sign-in only a page of the app is opened", async ({ app, page }) => {
  const email = await person(app, page);
  const open = async (next: string) => {
    await page.context().clearCookies();
    await page.goto("about:blank");
    await page.goto(`${app.url}/account/?next=${encodeURIComponent(next)}#/sign-in`);
    await signIn(page, email, PASSWORD);
  };
  await open("/?from=sign-in");
  await expect(page).toHaveURL(`${app.url}/?from=sign-in`);
  for (const bad of ["https://evil.example/", "//evil.example/", "/\\evil.example/", "javascript:document.title='run'", "/api/auth/me"]) {
    await open(bad);
    await heading(page, "Your account");
    expect(new URL(page.url()).origin).toBe(app.url);
  }
});

test("a tab that shows somebody else changes nothing and shows who is signed in", async ({ app, page }) => {
  const there = async (email: string) => (await app.db.prepare('SELECT count(*) AS n FROM "user" WHERE "email" = ?').bind(email).first<{ n: number }>())!.n;
  const first = await person(app, page);
  await page.goto(`${app.url}/account/#/delete-account`);
  await page.getByLabel("Type").fill("delete");
  // Another tab signs in somebody else.
  const second = await person(app, page);
  await page.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.getByText(`This deletes the account of ${second}`)).toBeVisible();
  await expect(page.getByText("Somebody else signed in on this browser.")).toBeVisible();
  await expect(page.getByRole("link", { name: `Your account (${second})` })).toBeVisible();
  await expect(page.getByLabel("Type")).toHaveValue("");
  expect([await there(first), await there(second)]).toEqual([1, 1]);

  await page.goto(`${app.url}/account/`);
  await expect(page.getByText(`You are signed in as ${second}.`)).toBeVisible();
  const third = await person(app, page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText(`You are signed in as ${third}.`)).toBeVisible();
});

test("a change whose answer got lost is not called undone", async ({ app, page }) => {
  const email = await person(app, page);
  // The app does it, and the answer does not arrive.
  const lose = (path: string) =>
    page.route(
      `**${path}`,
      async (route) => {
        await route.fetch();
        await route.abort();
      },
      { times: 1 },
    );
  await lose("/api/auth/account/delete");
  await page.goto(`${app.url}/account/#/delete-account`);
  await page.getByLabel("Type").fill("delete");
  await page.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.getByText("your account is most likely deleted")).toBeVisible();

  await lose("/api/auth/signup");
  const make = async () => {
    await page.getByLabel("Your name").fill("Pat");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Make the account" }).click();
  };
  await make();
  await expect(page.getByText("the account may be made or not")).toBeVisible();
  await make();
  await expect(page.getByText("If you have an account, sign in")).toBeVisible();

  await page.goto(`${app.url}/account/#/forgot-password`);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send the link" }).click();
  await expect(page.getByText("If this address has an account")).toBeVisible();
  await page.goto(/https?:\/\/\S*#reset-token=[^\s"<]+/.exec(await app.mail(email, "password-reset"))![0]);
  await lose("/api/auth/reset-password");
  await page.getByLabel("New password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Save the password" }).click();
  await expect(page.getByText("the new password may be saved or not")).toBeVisible();
  await page.getByLabel("New password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Save the password" }).click();
  await expect(page.getByText("your new password is most likely saved")).toBeVisible();
  await signIn(page, email, NEW_PASSWORD);
  await heading(page, "Your account");
});

test("a change that wants a fresh sign-in says so, moves the focus there and comes back", async ({ app, page }) => {
  const email = await person(app, page);
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  await app.db.prepare('UPDATE "session" SET "createdAt" = ? WHERE "userId" = (SELECT "id" FROM "user" WHERE "email" = ?)').bind(hourAgo, email).run();
  await page.goto(`${app.url}/account/#/delete-account`);
  await page.getByLabel("Type").fill("delete");
  await page.keyboard.press("Enter");
  await expect(page.getByText("this needs a sign-in from the last few minutes")).toBeFocused();
  await looksRight(page, "31-sign-in-again");
  await page.getByRole("button", { name: "Sign in again" }).click();
  await signIn(page, email, PASSWORD);
  await heading(page, "Delete your account");
});

test("a session that ended comes back to the same screen, and the back button does not show the old one", async ({ app, page }) => {
  const email = await person(app, page);
  await page.goto(`${app.url}/account/#/two-factor`);
  await expect(page.getByRole("button", { name: "Set it up" })).toBeVisible();
  await page.context().clearCookies();
  await page.getByRole("button", { name: "Set it up" }).click();
  await expect(page.getByText("You were signed out. Sign in to go on.")).toBeVisible();
  await page.goBack().catch(() => null);
  await page.goto(`${app.url}/account/#/two-factor`);
  await heading(page, "Sign in");
  await signIn(page, email, PASSWORD);
  await heading(page, "Two-factor sign-in");
});

test("when no answer comes the screen says so, keeps what was typed and can try again", async ({ app, page }) => {
  const email = await person(app, page);
  let gone = true;
  await page.route("**/api/**", (route) => (gone ? route.abort() : route.continue()));
  await page.goto(`${app.url}/account/#/sessions`);
  await expect(page.getByRole("alert")).toContainText("No answer came.");
  await looksRight(page, "30-no-answer");
  gone = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("You are signed in nowhere else.")).toBeVisible();
  await page.context().clearCookies();
  await page.goto(`${app.url}/account/#/sign-in`);
  await expect(page.getByLabel("Password")).toBeVisible();
  gone = true;
  await signIn(page, email, PASSWORD);
  await expect(page.getByRole("alert").filter({ hasText: "No answer came." })).toBeVisible();
  await expect(page.getByLabel("Email")).toHaveValue(email);
  gone = false;
  await page.getByRole("link", { name: "Make an account" }).click();
  await heading(page, "Make an account");
});
