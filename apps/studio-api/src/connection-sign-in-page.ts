// Story 14.40: the page a browser sees when the provider sends it back to Studio. It says how the sign-in ended and what to
// do next; it holds no link, no script and nothing from the address, which carries a code.
import { catalog as shippedCatalog } from "@tangebricks/assembler/catalog";

const START_AGAIN = "Go back to Connections in Studio and start the sign-in again.";

/** What each refusal means to the person at the browser; any other one gets FAILED. */
const REFUSALS: Readonly<Record<string, readonly [title: string, text: string]>> = {
  OAUTH_OTHER_PERSON: [
    "This sign-in was started by someone else",
    "Only the person who started it in Studio can finish it. If someone sent you this link, close this tab: your account was not connected. If you started it yourself, sign in to Studio in this browser with the same account and start again.",
  ],
  UNAUTHORIZED: [
    "Sign in to Studio first",
    "You are not signed in to Studio in this browser, so nothing was connected. If someone sent you this link, close this tab. If you started the sign-in, sign in to Studio in this browser and start it again from Connections.",
  ],
  FORBIDDEN_ROLE: ["You can't connect apps to this project", "Your role in the project doesn't allow it any more. Ask an owner or admin."],
  FORBIDDEN_ORG: ["You can't connect apps to this project", "You are no longer a member of its organization. Ask an owner or admin."],
  PROJECT_NOT_FOUND: ["This project is gone", "The project was removed or moved while you were signing in."],
  OAUTH_STATE_MISMATCH: ["This sign-in can't be finished", `It was cancelled, was already used, or was not started here. ${START_AGAIN}`],
  OAUTH_STATE_EXPIRED: ["This sign-in took too long", START_AGAIN],
  OAUTH_CLIENT_REFUSED: [
    "The app refused Studio's client",
    "The client id or secret saved in Studio is not the one the app knows, so nothing was connected. An owner or admin can correct it in Connections, under Connect an app, Change client.",
  ],
  OAUTH_CLIENT_CHANGED: [
    "The app's client was changed meanwhile",
    `It was replaced or removed while you were signing in, so nothing was connected. ${START_AGAIN}`,
  ],
  OAUTH_CLIENT_UNREADABLE: [
    "Studio can't read the app's client",
    "Nothing was connected. An owner or admin has to save the client id and secret again in Connections, under Connect an app, Change client.",
  ],
  SECRET_CHANGED_MEANWHILE: ["The connection was changed meanwhile", `Someone changed it while you were signing in. ${START_AGAIN}`],
  SANDBOX_LIVE_PAYMENTS_BLOCKED: [
    "This account takes real payments",
    "A project with a sandbox can only use test keys. Connect a test account, or move the app to your Cloudflare account.",
  ],
};
const FAILED = ["The sign-in didn't finish", `Nothing was connected. ${START_AGAIN}`] as const;

const STYLE = `body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#0b0b0c;color:#e7e7ea}
main{max-width:30rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#b4b4bb}`;

const escaped = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The catalog's name of the app; an app the catalog does not have is never named after the address. */
function appName(app: string): string {
  const name = (shippedCatalog as { integrations?: Record<string, { manifest?: { ui?: { displayName?: unknown } } }> }).integrations?.[app]?.manifest?.ui
    ?.displayName;
  return typeof name === "string" && name ? name : "The app";
}

/** Whether a browser opened the callback, so a person reads the answer. */
export const opensAPage = (request: Request) => request.method === "GET" && (request.headers.get("accept") ?? "").includes("text/html");

/** The callback's JSON answer as that page, with the same status. */
export async function connectionSignInPage(app: string, answer: Response): Promise<Response> {
  const { error } = (await answer.json().catch(() => ({}))) as { error?: { code?: string; providerCode?: string } };
  const [title, text] = answer.ok
    ? [`${appName(app)} is connected`, "You can close this tab and go back to Studio."]
    : ((Object.hasOwn(REFUSALS, error?.code ?? "") ? REFUSALS[error!.code!] : undefined) ?? FAILED);
  // The standard error code only (letters and underscores), so a person can look it up or report it.
  const said = error?.providerCode ? ` ${appName(app)} answered: ${error.providerCode}.` : "";
  const nonce = crypto.randomUUID();
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escaped(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main><h1>${escaped(title)}</h1><p>${escaped(text + said)}</p></main></body></html>`,
    {
      status: answer.status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        "x-content-type-options": "nosniff",
      },
    },
  );
}
