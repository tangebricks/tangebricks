// Story 16.6: Cloudflare, as signing in there needs it, answered here. Nothing calls the real one, and a Studio has it only
// when its spec calls `offerCloudflareSignIn()` at the top (each spec file has a worker process of its own). The code Cloudflare's page sends the person back with
// says what this Cloudflare does with them: "one", "two" or "many" (200) accounts, "none", "less" (a right is missing),
// "refused" (no tokens), and with "-unconfirmed" behind it, it never confirms that an access ended.
import type { Page } from "@playwright/test";
import { WEB } from "./addresses.ts";

const SCOPES = ["account-settings.read", "workers-scripts.write", "d1.write", "queues.write"];
const CLOUDFLARE_ACCOUNT = "c1".repeat(16);

function accountsOf(code: string): Array<{ id: string; name: string }> {
  if (code.startsWith("none")) return [];
  if (code.startsWith("many"))
    return Array.from({ length: 200 }, (_, i) => ({ id: (i + 1).toString(16).padStart(32, "0"), name: `Customer account ${i + 1}` }));
  const own = { id: CLOUDFLARE_ACCOUNT, name: "Acme on Cloudflare" };
  return code.startsWith("two") ? [own, { id: "c2".repeat(16), name: "Another account with a long name that does not fit on one line of a phone" }] : [own];
}

/** Cloudflare's token and revoke endpoints. */
const answerForCloudflare = (async (input: string, init: RequestInit) => {
  const form = new URLSearchParams(String(init.body));
  if (String(input).endsWith("/revoke")) return new Response(null, { status: form.get("token")?.includes("unconfirmed") ? 503 : 200 });
  const code = form.get("code") ?? form.get("refresh_token")?.replace("e2e-refresh-", "") ?? "";
  if (code.startsWith("refused")) return Response.json({ error: "invalid_grant" }, { status: 400 });
  const scope = SCOPES.filter((s) => !code.startsWith("less") || s !== "workers-scripts.write").join(" ");
  return Response.json({ access_token: `e2e-access-${code}`, refresh_token: `e2e-refresh-${code}`, expires_in: 3600, token_type: "bearer", scope });
}) as unknown as typeof fetch;

const STAND_IN_ENV = {
  PX_CLOUDFLARE_OAUTH_CLIENT_ID: "e2e-cloudflare-client",
  PX_CLOUDFLARE_OAUTH_CLIENT_SECRET: "e2e-cloudflare-secret",
  __OAUTH_FETCHER: answerForCloudflare,
};

let offered = false;

/** The Studio of the spec that calls this offers to sign in at Cloudflare. */
export function offerCloudflareSignIn(): void {
  offered = true;
}

export const cloudflareStandInEnv = (): Partial<typeof STAND_IN_ENV> => (offered ? STAND_IN_ENV : {});

/** The accounts a signed-in person let Studio into; null for any other request. */
export function answerCloudflareAccounts(request: Request): Response | null {
  const url = new URL(request.url);
  const code = /^Bearer e2e-access-(.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!code || url.pathname !== "/client/v4/accounts") return null;
  const accounts = accountsOf(code);
  const page = Number(url.searchParams.get("page") ?? 1);
  const size = Number(url.searchParams.get("per_page") ?? 50);
  return Response.json({
    success: true,
    errors: [],
    result: accounts.slice((page - 1) * size, page * size),
    result_info: { page, total_pages: Math.max(1, Math.ceil(accounts.length / size)) },
  });
}

/** Cloudflare's own page: "Allow" goes back to Studio with `code()`, "Cancel" with a refusal. */
export async function standInCloudflarePage(page: Page, code: () => string): Promise<URL[]> {
  const asked: URL[] = [];
  await page.route("https://dash.cloudflare.com/oauth2/auth?**", async (route) => {
    const url = new URL(route.request().url());
    asked.push(url);
    const back = (answer: Record<string, string>) => {
      const to = new URL(url.searchParams.get("redirect_uri")!);
      if (to.origin !== WEB) throw new Error(`Studio asked Cloudflare to send the person to ${to.origin}`);
      to.search = new URLSearchParams({ ...answer, state: url.searchParams.get("state")! }).toString();
      return to.toString().replaceAll("&", "&amp;");
    };
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="en"><title>Stand-in for Cloudflare</title><h1>Allow Studio?</h1>
        <a id="allow" href="${back({ code: code() })}">Allow</a> <a id="cancel" href="${back({ error: "access_denied" })}">Cancel</a></html>`,
    });
  });
  return asked;
}
