// The screens for links in emails: a forgotten password, and a sign-in link.
import { api, ask, words } from "../frame/api.ts";
import { go, signedIn } from "../frame/app.ts";
import type { Screen } from "../frame/app.ts";
import { button, form, h, linkTo, text } from "../frame/ui.ts";
import { needsSecondStep, pending } from "./pending.ts";
import { askForEmail, methodsOf } from "./sign-in.ts";

export const forgotPassword: Screen = {
  name: "forgot-password",
  title: "Forgotten your password?",
  for: "everyone",
  async show(page) {
    const methods = await methodsOf(page);
    if (!methods) return;
    const back = h("p", {}, linkTo("sign-in", "Back to signing in"));
    if (!methods.passwords) {
      page.add(text("This app has no passwords. Sign in with a code by email."), back);
      return;
    }
    page.add(
      text("Type your email address. We send you a link to choose a new password."),
      form(
        [{ name: "email", label: "Email", type: "email", autocomplete: "username", value: page.person?.email ?? "" }],
        "Send the link",
        async ({ email }) => {
          const wrong = await askForEmail("/api/auth/request-password-reset", { email, redirectTo: "/" }, methods);
          if (wrong || !page.shown()) return wrong;
          page.clear();
          // The same words whether or not the address has an account.
          const done = h(
            "p",
            { tabindex: "-1" },
            "If this address has an account, an email with a link is on its way. The link works for 30 minutes. Look in your spam folder too.",
          );
          page.add(done, back);
          done.focus();
          return undefined;
        },
      ),
      back,
    );
  },
};

export const newPassword: Screen = {
  name: "new-password",
  title: "Choose a new password",
  for: "everyone",
  show(page) {
    const token = pending.resetToken;
    let unsure = false;
    if (!token) {
      page.add(text("Open the link in the email again, or ask for a new one."), h("p", {}, linkTo("forgot-password", "Ask for a new link")));
      return;
    }
    page.add(
      text("You will be signed out everywhere, and sign in with the new password."),
      form(
        [
          {
            name: "newPassword",
            label: "New password",
            type: "password",
            autocomplete: "new-password",
            minLength: 8,
            maxLength: 256,
            hint: "At least 8 characters.",
          },
        ],
        "Save the password",
        async ({ newPassword: password }) => {
          const answer = await ask(api.request("POST", "/api/auth/reset-password", { body: { newPassword: password, token } }));
          if (answer.ok) {
            delete pending.resetToken;
            go("sign-in", "Your password is changed. Sign in with the new one.");
          } else if (answer.error.code === "INVALID_TOKEN") {
            delete pending.resetToken;
            if (unsure) go("sign-in", "That link was used already, so your new password is most likely saved. Sign in with it.");
            else go("forgot-password", "That link is too old or was used already. Ask for a new one.");
          } else {
            unsure ||= answer.error.code === "NO_ANSWER";
            return words(answer, {
              NO_ANSWER: "No answer came, so the new password may be saved or not. Check your connection, then try again.",
              PASSWORD_TOO_SHORT: "Use at least 8 characters.",
              PASSWORD_TOO_LONG: "That password is too long.",
            });
          }
          return undefined;
        },
      ),
    );
  },
};

/** A link alone signs nobody in: somebody could send you a link to their own account. */
export const confirmSignIn: Screen = {
  name: "confirm-sign-in",
  title: "Sign in with the link",
  for: "everyone",
  show(page) {
    const token = pending.magicToken;
    if (!token) {
      page.add(text("Open the link in the email again, or ask for a new one."), h("p", {}, linkTo("sign-in", "Sign in")));
      return;
    }
    page.add(
      text("Did you ask for a sign-in link just now? If not, do not go on."),
      h(
        "div",
        { class: "row" },
        button(
          "Sign in",
          async () => {
            const answer = await ask(api.post("/api/auth/magic-link/confirm", { body: { token } }));
            if (!answer.ok && answer.error.code === "NO_ANSWER") return go("confirm-sign-in", words(answer));
            delete pending.magicToken;
            if (answer.ok) signedIn();
            else if (!needsSecondStep(answer.error))
              go("sign-in", words(answer, { INVALID_TOKEN: "That link is too old or was used already. Ask for a new one." }));
          },
          "main",
        ),
        button("Do not sign in", () => {
          delete pending.magicToken;
          go("sign-in");
        }),
      ),
    );
  },
};
