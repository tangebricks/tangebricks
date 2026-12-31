// A sign-in that is not finished. The tokens here are as good as a password, so they are only in memory: never in the
// address, in the browser's storage or in a log. Loading the page again forgets them.
import type { ApiError } from "../../client/api.ts";
import { say } from "../frame/ui.ts";
import { go } from "../frame/app.ts";

export const pending: { resetToken?: string; magicToken?: string; challenge?: string } = {};

/** Emailed links and the sign-in with another service come back to the page with something after the #, or `?error=`. */
export function arrive(hash: URLSearchParams, search: URLSearchParams): string | undefined {
  const [reset, magic, challenge] = [hash.get("reset-token"), hash.get("magic-token"), hash.get("two-factor")];
  if (reset) {
    pending.resetToken = reset;
    return "new-password";
  }
  if (magic) {
    pending.magicToken = magic;
    return "confirm-sign-in";
  }
  if (challenge) {
    pending.challenge = challenge;
    return "second-step";
  }
  const error = search.get("error");
  if (error === null) return search.has("signed-in") ? "signed-in" : undefined;
  refusal = ["access_denied", "user_cancelled_authorize"].includes(error)
    ? "The sign-in was cancelled."
    : // One text for every other reason: the reason could tell whether an address has an account here.
      "That sign-in did not work here. Sign in another way, for example with a code by email.";
  return "sign-in";
}

let refusal = "";
/** Says why the sign-in with another service did not work, once. */
export function sayRefusal(): void {
  if (refusal) say(refusal);
  refusal = "";
}

/** When the answer asks for the second step: goes there, and answers true. */
export function needsSecondStep(error: ApiError): boolean {
  if (error.code !== "TWO_FACTOR_REQUIRED") return false;
  const challenge = (error.body as { twoFactor?: { challenge?: unknown } } | undefined)?.twoFactor?.challenge;
  if (typeof challenge !== "string") return false;
  pending.challenge = challenge;
  go("second-step");
  return true;
}
