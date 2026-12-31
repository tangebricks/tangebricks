import { api, ask, words } from "../frame/api.ts";
import { go, load, stillYou } from "../frame/app.ts";
import type { Screen } from "../frame/app.ts";
import { form, h, linkTo, text } from "../frame/ui.ts";
import type { Field } from "../frame/ui.ts";
import { refused } from "./two-factor.ts";

const WORD = "delete";

export const deleteAccount: Screen = {
  name: "delete-account",
  title: "Delete your account",
  for: "signed-in",
  async show(page) {
    const state = await load(page, () => api.get("/api/auth/two-factor"));
    if (!state) return;
    const fields: Field[] = [{ name: "sure", label: `Type "${WORD}" to go on` }];
    if (state.enabled)
      fields.push({
        name: "code",
        label: "Code from your authenticator app",
        autocomplete: "one-time-code",
        minLength: 6,
        maxLength: 40,
        hint: "Or one of your recovery codes.",
      });
    page.add(
      text(`This deletes the account of ${page.person?.email ?? "this user"} and signs you out everywhere. It cannot be undone.`),
      form(
        fields,
        "Delete my account",
        async ({ sure, code }) => {
          if (sure?.toLowerCase() !== WORD) return `Type "${WORD}" in the first field.`;
          if (!(await stillYou())) return undefined;
          const answer = await ask(api.post("/api/auth/account/delete", { body: code ? { twoFactorCode: code } : {} }));
          if (answer.ok) {
            go("sign-up", "Your account is deleted.", null);
            return undefined;
          }
          if (refused(page, answer.status, answer.error)) return undefined;
          return words(answer, {
            LAST_OWNER: "You are the only owner of a workspace. Make somebody else an owner, or delete that workspace, then come back.",
            INVALID_CODE: "That code is not right, or it was used already. Wait for the next one.",
            INVALID_TWO_FACTOR_CODE: "That code is not right, or it was used already. Wait for the next one.",
            TWO_FACTOR_CODE_REQUIRED: "Two-factor sign-in was turned on meanwhile. Load this page again.",
          });
        },
        "danger",
      ),
      h("p", {}, linkTo("", "Keep my account")),
    );
  },
};
