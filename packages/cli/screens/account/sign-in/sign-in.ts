import type { ApiAnswer, ApiData } from "../../client/api.ts";
import { api, ask, words } from "../frame/api.ts";
import { go, load, signOut, signedIn } from "../frame/app.ts";
import type { Page, Screen } from "../frame/app.ts";
import { button, form, h, linkTo, say, text } from "../frame/ui.ts";
import { captchaToken } from "./captcha.ts";
import { needsSecondStep, pending, sayRefusal } from "./pending.ts";

type Methods = ApiData<"get", "/api/auth/methods">;

/** What this app offers (core-auth's `authProfile` and its settings decide), or undefined when it could not be loaded. */
export const methodsOf = (page: Page): Promise<Methods | undefined> => load(page, () => api.get("/api/auth/methods"));

const PROVIDERS: Record<string, string> = { github: "GitHub", google: "Google", microsoft: "Microsoft", apple: "Apple" };
const NO_CAPTCHA = "This app checks that you are a person before it sends an email, and that check is missing on this page. Tell the people who run the app.";
const EMAIL = { name: "email", label: "Email", type: "email", autocomplete: "username" } as const;

/** One of the routes that send an email. They say what they take in core-auth's guide, not in openapi.json. */
export async function askForEmail(path: string, body: object, methods: Methods): Promise<string | undefined> {
  const token = await captchaToken(methods.turnstileSiteKey);
  const answer = await ask(api.request("POST", path, { body, ...(token ? { headers: { "x-captcha-response": token } } : {}) }));
  if (answer.ok) return undefined;
  return words(
    answer,
    methods.turnstileSiteKey && !token && (answer.status === 400 || answer.status === 403)
      ? { [answer.error.code]: NO_CAPTCHA }
      : { MISSING_RESPONSE: NO_CAPTCHA },
  );
}

/** What to do with the answer of a sign-in: on to where the person was going, to the second step, or what went wrong. */
function finish(answer: ApiAnswer<unknown>, own: Record<string, string>): string | undefined {
  if (answer.ok) signedIn();
  else if (!needsSecondStep(answer.error)) return words(answer, own);
  return undefined;
}

/** Sign-in with a code by email. It also makes the account of somebody who is new. */
function codeForm(page: Page, methods: Methods, withName: boolean, first = ""): HTMLElement {
  const box = h("div", {});
  const askEmail = (typed = "") => {
    const name = { name: "name", label: "Your name", autocomplete: "name", maxLength: 120 };
    const fields = [...(withName ? [name] : []), { ...EMAIL, value: typed }];
    return form(fields, "Email me a code", async (values) => {
      const send = () => askForEmail("/api/auth/email-otp/send-verification-otp", { email: values.email, type: "sign-in" }, methods);
      const wrong = await send();
      if (wrong || !page.shown()) return wrong;
      box.replaceChildren(
        form([{ name: "otp", label: "Code from the email", autocomplete: "one-time-code", digits: true, maxLength: 10 }], "Sign in", async ({ otp }) =>
          finish(
            await ask(
              api.request("POST", "/api/auth/sign-in/email-otp", {
                body: { email: values.email, otp: otp?.replace(/\s/g, ""), ...(values.name ? { name: values.name } : {}) },
              }),
            ),
            {
              INVALID_OTP: "That code is not right. Look at the newest email.",
              OTP_EXPIRED: "That code is too old. Ask for a new one.",
              TOO_MANY_ATTEMPTS: "That code was tried too often. Ask for a new one.",
            },
          ),
        ),
        h(
          "div",
          { class: "row" },
          button("Send a new code", async () => say((await send()) ?? `We sent a new code to ${values.email}. The old one no longer works.`)),
          button("Use another email", () => {
            say("");
            box.replaceChildren(askEmail(values.email));
            box.querySelector<HTMLInputElement>("input")?.focus();
          }),
        ),
      );
      // The same words for a new address and a known one.
      say(`We sent a code to ${values.email}. It works for 5 minutes.`);
      box.querySelector<HTMLInputElement>("input")?.focus();
      return undefined;
    });
  };
  box.append(askEmail(first));
  return box;
}

function otherServices(page: Page, methods: Methods): void {
  if (methods.social.length === 0) return;
  const next = new URLSearchParams(window.location.search).get("next");
  const back = next ? `&next=${encodeURIComponent(next)}` : "";
  const buttons = methods.social.map((provider) =>
    button(`Go on with ${PROVIDERS[provider] ?? provider}`, async () => {
      const answer = await ask(
        api.request<{ url?: string }>("POST", "/api/auth/sign-in/social", {
          body: { provider, callbackURL: `/account/?signed-in=1${back}`, errorCallbackURL: `/account/?sign-in=1${back}` },
        }),
      );
      if (answer.ok && answer.data.url?.startsWith("https://")) window.location.assign(answer.data.url);
      else say(answer.ok ? "That did not work. Try again." : words(answer));
    }),
  );
  page.add(h("h2", {}, "Or use another account"), h("div", { class: "row" }, ...buttons));
}

/** Somebody who is signed in already chooses: going on by itself could send them round in circles. */
function already(page: Page): boolean {
  if (!page.person) return false;
  page.add(text(`You are signed in as ${page.person.email ?? page.person.displayName ?? "a user"}.`));
  page.add(h("div", { class: "row" }, button("Go on", signedIn, "main"), button("Sign out", signOut)));
  return true;
}

export const signIn: Screen = {
  name: "sign-in",
  title: "Sign in",
  for: "everyone",
  async show(page) {
    if (already(page)) return;
    const methods = await methodsOf(page);
    if (!methods) return;
    sayRefusal();
    if (methods.passwords) {
      const typed = () => way.querySelector<HTMLInputElement>("input[type=email]")?.value ?? "";
      const way = h(
        "div",
        {},
        form([EMAIL, { name: "password", label: "Password", type: "password", autocomplete: "current-password", maxLength: 256 }], "Sign in", async (typed) =>
          finish(await ask(api.post("/api/auth/login", { body: { email: typed.email!, password: typed.password! } })), {
            INVALID_CREDENTIALS: "The email or the password is not right.",
            VALIDATION_ERROR: "The email or the password is not right.",
          }),
        ),
        h("p", {}, linkTo("forgot-password", "Forgotten your password?")),
        methods.emailOtp &&
          h(
            "div",
            { class: "row" },
            button("Use a code by email instead", () => {
              way.replaceChildren(codeForm(page, methods, false, typed()));
              way.querySelector("input")?.focus();
            }),
          ),
      );
      page.add(way);
    } else if (methods.emailOtp) page.add(codeForm(page, methods, false));
    if (methods.magicLink && !methods.emailOtp)
      page.add(
        form([EMAIL], "Email me a link", async ({ email }) => {
          const wrong = await askForEmail("/api/auth/sign-in/magic-link", { email, callbackURL: "/" }, methods);
          if (!wrong) say("If this address has an account, a link is on its way. It works for 5 minutes.");
          return wrong;
        }),
      );
    otherServices(page, methods);
    if (methods.passwords || methods.emailOtp) page.add(h("p", {}, "New here? ", linkTo("sign-up", "Make an account")));
    if (!methods.passwords && !methods.emailOtp && !methods.magicLink && methods.social.length === 0) page.add(text("This app offers no way to sign in yet."));
  },
};

export const signUp: Screen = {
  name: "sign-up",
  title: "Make an account",
  for: "everyone",
  async show(page) {
    if (already(page)) return;
    const methods = await methodsOf(page);
    if (!methods) return;
    if (methods.passwords)
      page.add(
        form(
          [
            { name: "displayName", label: "Your name", autocomplete: "name", maxLength: 120 },
            EMAIL,
            {
              name: "password",
              label: "Password",
              type: "password",
              autocomplete: "new-password",
              minLength: 8,
              maxLength: 256,
              hint: "At least 8 characters.",
            },
          ],
          "Make the account",
          async (typed) =>
            finish(await ask(api.post("/api/auth/signup", { body: { email: typed.email!, password: typed.password!, displayName: typed.displayName! } })), {
              VALIDATION_ERROR: "Check the email address, and use at least 8 characters for the password.",
              NO_ANSWER: "No answer came, so the account may be made or not. Check your connection, then try again.",
              USER_ALREADY_EXISTS: "That did not work with this address. If you have an account, sign in, or ask for a new password.",
            }),
        ),
      );
    else if (methods.emailOtp) page.add(codeForm(page, methods, true));
    else page.add(text("You need no account of its own here: sign in, and it is made for you."));
    page.add(h("p", {}, "You have an account? ", linkTo("sign-in", "Sign in")));
  },
};

/** Where a sign-in with another service comes back to: on to where the person was going. */
export const backFromService: Screen = { name: "signed-in", title: "Signed in", for: "signed-in", show: signedIn };

export const secondStep: Screen = {
  name: "second-step",
  title: "Enter your code",
  for: "everyone",
  show(page) {
    const { challenge } = pending;
    if (!challenge) {
      page.add(text("This sign-in is over, or the page was loaded again."), h("p", {}, linkTo("sign-in", "Sign in")));
      return;
    }
    const over = () => {
      delete pending.challenge;
      go("sign-in", "That took too long. Sign in again.");
    };
    page.add(
      text("Your account has two-factor sign-in. Open your authenticator app and type the code it shows."),
      form(
        [{ name: "code", label: "Code", autocomplete: "one-time-code", maxLength: 40, minLength: 6, hint: "No phone? Use one of your recovery codes." }],
        "Sign in",
        async ({ code }) => {
          const answer = await ask(api.post("/api/auth/two-factor/verify", { body: { code: code!, challenge } }));
          if (answer.ok) {
            delete pending.challenge;
            signedIn();
          } else if (answer.error.code === "CHALLENGE_EXPIRED") over();
          else return words(answer, { INVALID_CODE: "That code is not right, or it was used already. Wait for the next one." });
          return undefined;
        },
      ),
      button("Stop signing in", () => {
        delete pending.challenge;
        go("sign-in");
      }),
    );
  },
};
