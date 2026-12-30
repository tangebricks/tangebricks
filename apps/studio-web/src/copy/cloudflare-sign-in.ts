// Story 16.6: the words of connecting Cloudflare by signing in there.
import { errorCopy } from "./errors.ts";

/** What Cloudflare's return can say (cloudflare-sign-in.ts in studio-api). Any other code gets the general sentence. */
const RETURN_CODES: ReadonlySet<string> = new Set([
  "CLOUDFLARE_SIGN_IN_USED",
  "CLOUDFLARE_SIGN_IN_OTHER_SESSION",
  "CLOUDFLARE_SIGN_IN_NOT_SET_UP",
  "CLOUDFLARE_SIGN_IN_CANCELLED",
  "CLOUDFLARE_SIGN_IN_FAILED",
  "CLOUDFLARE_SIGN_IN_CLIENT_REFUSED",
  "CLOUDFLARE_SIGN_IN_NO_ACCOUNT",
  "HUMAN_CONSENT_REQUIRED",
  "UNAUTHORIZED",
  "ACCOUNT_SUSPENDED",
  "ORGANIZATION_SUSPENDED",
  "FORBIDDEN_ORG",
  "FORBIDDEN_ROLE",
  "FORBIDDEN_PROJECT",
  "PROJECT_NOT_FOUND",
  "ENVIRONMENT_ORG_CONFLICT",
]);

/** The words for a code that came in the address. The code itself is never shown: anyone can write an address. */
export function cloudflareReturnText(code: string | null): string {
  if (code === null || !RETURN_CODES.has(code)) return "The Cloudflare sign-in did not finish, so nothing was connected. Sign in at Cloudflare again.";
  const { sentence, fix } = errorCopy(code);
  return fix ? `${sentence} ${fix}` : sentence;
}

export const CLOUDFLARE_SIGN_IN_COPY = {
  // The connect sheet
  loading: "Looking up how you can connect",
  againTitle: (account: string | null) => (account ? `Connect ${account} again` : "Connect Cloudflare again"),
  heading: "Sign in at Cloudflare",
  body: "Cloudflare opens in this tab. Sign in there and choose the accounts Studio may use. Then you come back here and pick the one to deploy to.",
  rightsLead: "Studio asks for these rights and no others:",
  replaces: "The new connection takes the place of the old one in every project of this organization.",
  endedFirst: "To be sure that the old access has ended, remove Studio at Cloudflare first, then sign in here.",
  signIn: "Sign in with Cloudflare",
  useToken: "Use an API token instead",
  useSignIn: "Sign in at Cloudflare instead",
  startFailed: "The sign-in didn't start",
  returnFailed: "Cloudflare is not connected",

  // Choosing the account
  chooseTitle: "Choose a Cloudflare account",
  chooseDescription: "Your app is deployed to the account you choose. Studio does not use the others.",
  chooseLoading: "Loading your Cloudflare accounts",
  accountsLabel: "Account",
  search: "Search accounts",
  searchHelper: (shown: number, all: number) => `${shown} of ${all} accounts shown`,
  firstOnly: (max: number) => `Studio lists the first ${max} accounts. To use another one, stop, sign in again and let Studio into fewer accounts.`,
  noMatch: "No account has this name or id.",
  chooseFirst: "Choose an account first.",
  connect: "Connect this account",
  stop: "Stop",
  signInAgain: "Sign in again",
  checking: (account: string) => `Studio is checking ${account} at Cloudflare. This can take a minute.`,
  checkingReason: "Wait until the account is checked.",
  missingTitle: (account: string) => `Studio can't deploy to ${account}`,
  missingBody:
    "It did not get the rights marked as missing. You may not have them in this account yourself. Choose another account, or ask an administrator of this one for the rights and sign in again.",
  missingBodyOne:
    "It did not get the rights marked as missing. You may not have them in this account yourself. Ask an administrator of the account for them and sign in again, or stop here.",
  rights: "Rights",
  granted: "Granted",
  missing: "Missing",
  connectFailed: "The account wasn't connected",
  noAnswer: "Studio's answer didn't arrive, so the account may be connected already. Try again to find out.",
  loadFailed: "The accounts didn't load",
  ended: "This sign-in can't be used any more",
  connectedBody: "Preview and Production deploy to it now.",

  // How an account is connected
  method: "Connected by",
  signedIn: "Signing in at Cloudflare",
  signedInShort: "signed in",
  again: "Connect again",
  recheckFailed: "The access wasn't checked",
  lastCheckFailed: "The access didn't work",
  disconnectBody:
    "Preview and Production deploys stop for every project in this organization that uses this account, until someone connects Cloudflare again. Studio deletes its access and tells Cloudflare. What you deployed keeps running in your Cloudflare account.",

  // Access that may be left at Cloudflare
  leftTitle: "Studio may still have access at Cloudflare",
  leftAfterDisconnect: "The account is disconnected in Studio, but Cloudflare did not confirm that the access ended. Remove Studio there to end it.",
  leftAfterReplace: "The old connection is gone from Studio, but Cloudflare did not confirm that its access ended.",
  leftAfterReplaceNew: "If you remove Studio at Cloudflare, the new connection may end too. You then connect again here.",
  leftAfterReturn: "Studio could not make sure that the access from this sign-in ended. Remove Studio at Cloudflare to end it.",
  leftUnsure: "If you are not sure that it worked, remove Studio at Cloudflare too.",
  leftLink: "Open your authorizations at Cloudflare",
  leftLinkShort: "Open Cloudflare",
} as const;

/** Cloudflare's page where a person takes back what they gave to an app. */
export const CLOUDFLARE_AUTHORIZATIONS_URL = "https://dash.cloudflare.com/?to=/profile/access-management/authorization";

/** The codes after which only a new connection helps. */
const CONNECT_AGAIN_CODES: ReadonlySet<string> = new Set(["CLOUDFLARE_ACCESS_ENDED", "CLOUDFLARE_SIGN_IN_OFF", "CLOUDFLARE_OTHER_ACCOUNT", "TOKEN_REVOKED"]);

export function needsConnectAgain(code: string | null | undefined): boolean {
  return CONNECT_AGAIN_CODES.has(code ?? "");
}
