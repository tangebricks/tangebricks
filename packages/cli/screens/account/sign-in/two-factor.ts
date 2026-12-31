import type { ApiAnswer, ApiError } from "../../client/api.ts";
import { api, ask, isSignedOut, words } from "../frame/api.ts";
import { go, load, sessionEnded, signInAgain } from "../frame/app.ts";
import type { Page, Screen } from "../frame/app.ts";
import { button, form, h, linkTo, say, text } from "../frame/ui.ts";

const CODE = { name: "code", label: "Code from your authenticator app", autocomplete: "one-time-code", maxLength: 40, minLength: 6 } as const;
const OWN: Record<string, string> = {
  INVALID_CODE: "That code is not right, or it was used already. Wait for the next one.",
  INVALID_TWO_FACTOR_CODE: "That code is not right, or it was used already. Wait for the next one.",
  TWO_FACTOR_CODE_REQUIRED: "Type the code from your authenticator app.",
  VALIDATION_ERROR: "Type the code from your authenticator app.",
};

/**
 * The refusals every sensitive change has: the session is over, the sign-in is too long ago, the email is not proven.
 * Answers true when it dealt with it.
 */
export function refused(page: Page, status: number, error: ApiError): boolean {
  if (isSignedOut(status, error)) sessionEnded();
  else if (error.code === "SIGN_IN_AGAIN") {
    const [why, again] = signInAgain("To keep your account safe, this needs a sign-in from the last few minutes.");
    page.instead(why!, again!);
  } else if (error.code === "EMAIL_NOT_VERIFIED") {
    void proveEmail(page);
  } else return false;
  return true;
}

/** An emailed link or code proves the address; which of them there is depends on the app. */
async function proveEmail(page: Page): Promise<void> {
  const methods = await ask(api.get("/api/auth/methods"));
  if (!page.shown()) return;
  if (methods.ok && !methods.data.passwords) {
    const [why, again] = signInAgain("First show that your email address is yours: sign in again, with a code by email.");
    return page.instead(why!, again!);
  }
  page.instead(
    text("First show that your email address is yours: ask for a link, and choose a new password with it. Then come back here."),
    h("p", {}, linkTo("forgot-password", "Send me the link")),
  );
}

/** Shows new recovery codes, once: the app keeps only a trace of them. */
function showCodes(page: Page, codes: readonly string[]): void {
  page.clear();
  const list = h("ul", { class: "codes", tabindex: "-1", "aria-label": "Recovery codes" }, ...codes.map((code) => h("li", {}, code)));
  page.add(
    text("Two-factor sign-in is on. These are your recovery codes. Each one signs you in once when you do not have your phone."),
    h("p", {}, h("strong", {}, "Save them now, away from your phone. You cannot see them again.")),
    list,
    h(
      "div",
      { class: "row" },
      button("Copy the codes", async () => {
        const copied = await navigator.clipboard.writeText(codes.join("\n")).then(
          () => true,
          () => false,
        );
        say(copied ? "Copied." : "Your browser does not let this page copy. Select the codes and copy them.");
      }),
      button("I have saved them", () => go("two-factor"), "main"),
    ),
  );
  list.focus();
}

/** A form that needs a code. `done` gets the answer; `lost` is said when none came, because the app may have done it. */
function codeForm<T>(
  page: Page,
  label: string,
  call: (code: string) => Promise<ApiAnswer<T>>,
  done: (data: T) => void,
  kind: "main" | "danger" = "main",
  lost = "It may have worked: load this page again to see how it is now.",
) {
  let unsure = false;
  return form(
    [{ ...CODE, ...(kind === "danger" ? { hint: "Or one of your recovery codes." } : {}) }],
    label,
    async ({ code }) => {
      const answer = await ask(call(code!));
      if (!page.shown()) return undefined;
      if (answer.ok) done(answer.data);
      else if (refused(page, answer.status, answer.error)) return undefined;
      else if (["TWO_FACTOR_ON", "TWO_FACTOR_OFF", "TWO_FACTOR_NOT_SET_UP", "CONFLICT"].includes(answer.error.code))
        // Changed in another tab, or by a request whose answer got lost.
        go("two-factor", "This was changed meanwhile. Here is how it is now. If you have no recovery codes, make new ones.");
      else {
        unsure ||= answer.error.code === "NO_ANSWER";
        return `${words(answer, { ...OWN, NO_ANSWER: "No answer came." })}${unsure ? ` ${lost}` : ""}`;
      }
      return undefined;
    },
    kind,
  );
}

async function setUp(page: Page): Promise<void> {
  const answer = await ask(api.post("/api/auth/two-factor/setup"));
  if (!page.shown()) return;
  if (!answer.ok) {
    if (refused(page, answer.status, answer.error)) return;
    if (answer.error.code === "TWO_FACTOR_ON") return go("two-factor");
    return say(words(answer));
  }
  const { secret, otpauthUrl } = answer.data;
  page.clear();
  const open = h("a", {}, "Open my authenticator app on this device");
  if (otpauthUrl.startsWith("otpauth://")) open.href = otpauthUrl;
  const first = h("li", { tabindex: "-1" }, "Get an authenticator app on your phone, if you have none.");
  page.add(
    h(
      "ol",
      {},
      first,
      h(
        "li",
        {},
        "In that app, add an account and choose to type a key. This is the key: ",
        h("code", { class: "key" }, secret.replace(/(.{4})(?=.)/g, "$1 ")),
      ),
      h("li", {}, "Type the code the app shows now."),
    ),
    h("p", {}, open),
    codeForm(
      page,
      "Turn it on",
      (code) => api.post("/api/auth/two-factor/enable", { body: { code } }),
      (data) => showCodes(page, data.recoveryCodes),
    ),
    button("Stop", () => go("two-factor", "Nothing was changed.")),
  );
  first.focus();
}

export const twoFactor: Screen = {
  name: "two-factor",
  title: "Two-factor sign-in",
  for: "signed-in",
  async show(page) {
    const state = await load(page, () => api.get("/api/auth/two-factor"));
    if (!state) return;
    if (!state.enabled) {
      page.add(
        text("It is off. When it is on, signing in also needs a code from an app on your phone, so a stolen password or mailbox is not enough."),
        text("Turning it on signs you out on your other devices."),
        button("Set it up", () => setUp(page), "main"),
      );
      return;
    }
    const left = state.recoveryCodesLeft;
    page.add(
      text(`It is on. You have ${left} recovery ${left === 1 ? "code" : "codes"} left.`),
      h("h2", {}, "New recovery codes"),
      text("The old ones stop working."),
      codeForm(
        page,
        "Make new codes",
        (code) => api.post("/api/auth/two-factor/recovery-codes", { body: { code } }),
        (data) => showCodes(page, data.recoveryCodes),
        "main",
        "Your old recovery codes may no longer work: make new ones with the next code from your app.",
      ),
      h("h2", {}, "Turn it off"),
      text("Then your account is only as safe as your password or your mailbox."),
      codeForm(
        page,
        "Turn it off",
        (code) => api.post("/api/auth/two-factor/disable", { body: { code } }),
        () => go("two-factor", "Two-factor sign-in is off."),
        "danger",
      ),
    );
  },
};
