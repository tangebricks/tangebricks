// Story 14.26: GitHub, as Studio's sign-in with it needs it, answered here. Nothing calls the real one.
import type { Page } from "@playwright/test";

export const GITHUB_STAND_IN_ENV = { GITHUB_CLIENT_ID: "e2e-github-app", GITHUB_CLIENT_SECRET: "e2e-github-secret" };

const GITHUB_HOSTS = new Set(["github.com", "api.github.com"]);

/** Answers what the Studio server asks GitHub: the code `person-<n>` signs in GitHub user `<n>`, any other is refused. */
export function answerForGitHub(): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!GITHUB_HOSTS.has(url.hostname)) return realFetch(input, init);
    if (url.pathname === "/login/oauth/access_token") {
      const code = new URLSearchParams(await request.text()).get("code") ?? "";
      return code.startsWith("person-")
        ? Response.json({ access_token: `gho_${code}`, token_type: "bearer", scope: "read:user,user:email" })
        : Response.json({ error: "bad_verification_code" });
    }
    const id = Number(/person-(\d+)/.exec(request.headers.get("authorization") ?? "")?.[1] ?? 0);
    const email = `github-${id}@example.com`;
    if (url.pathname === "/user") return Response.json({ id, login: `person-${id}`, name: `Person ${id}`, email });
    if (url.pathname === "/user/emails") return Response.json([{ email, primary: true, verified: true }]);
    return new Response("not found", { status: 404 });
  };
}

/** GitHub's own page: it sends the browser straight back to Studio with `answer`. Returns the requests it got. */
export async function githubPageAnswers(page: Page, answer: Record<string, string>): Promise<URL[]> {
  const asked: URL[] = [];
  await page.route("https://github.com/login/oauth/authorize**", async (route) => {
    const url = new URL(route.request().url());
    asked.push(url);
    const back = new URL(url.searchParams.get("redirect_uri")!);
    back.search = new URLSearchParams({ ...answer, state: url.searchParams.get("state")! }).toString();
    await route.fulfill({ status: 302, headers: { location: back.toString() } });
  });
  return asked;
}
