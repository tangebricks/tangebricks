// Issue #218: a new Studio API route needs an access check, or a place on the list below with the reason. Read from the route
// inventory of today's code, so it holds what scripts/lib/studio-route-inventory.ts can see: that a check is there, that nothing
// makes it conditional, and that the route (or the function that checks for it) can leave on its result. It does not see a route
// that calls such a function and ignores its answer, or whether the role asked for is the right one; the inventory's diff and
// control-plane-attack.test.ts are for that.
import { beforeAll, describe, expect, test } from "vitest";
import { readStudioSources, studioRouteInventory } from "../../../scripts/lib/studio-route-inventory.ts";
import { createStudioApiApp } from "../src/index.ts";

/** Routes that anybody may call without signing in, and why. */
const PUBLIC: Record<string, string> = {
  "GET /healthz": "says only that Studio runs",
  "POST /api/sign-up/start": "comes before there is an account; rate limited",
  "POST /api/password/forgot": "for somebody who cannot sign in; rate limited, and answers the same for every address",
  "POST /api/password/reset": "the one-time code from the email is the proof; rate limited",
  "POST /api/auth/signup": "makes the account; rate limited",
  "POST /api/auth/login": "signs in; rate limited",
  "POST /api/auth/sign-in/email": "signs in; rate limited",
  "POST /api/auth/sign-up/email": "makes the account; rate limited",
  "GET /api/auth/methods": "the sign-in page asks which ways to sign in there are",
  "ALL /api/auth/*": "better-auth's own routes, which check the session themselves",
  "GET /api/catalog": "the bricks of this Studio, the same for everybody",
  "GET /api/templates": "the templates of this Studio, the same for everybody",
  "POST /api/projects/:project/telemetry/webhook": "called by the deployed app: the signature over the body is the check",
};
/** Routes of one organization or project with a session check only, and why. */
const SIGNED_IN_ONLY: Record<string, string> = {
  ...Object.fromEntries(
    ["POST", "PATCH", "PUT", "DELETE"].flatMap((method) =>
      ["ledger", "data/ledger"].map((path) => [
        `${method} /api/projects/:project/environments/:envName/${path}`,
        "refuses everybody: nobody writes the ledger",
      ]),
    ),
  ),
  "PUT /api/orgs/:orgId/oauth-clients/:app": "asks for owner or admin, in a form the inventory cannot follow (`changer` in routes/oauth-clients.ts)",
  "DELETE /api/orgs/:orgId/oauth-clients/:app": "the same as the PUT",
};

const SESSION = /^guard (?:resolveStudioCaller|resolveStudioAuthSession)\(/;
/** A role or a membership in the organization, or the list of platform operators. */
const PLACE =
  /^(?:guard (?:authorize[A-Z]\w*|canManageOrg|refuseNonPlatformOperator)\(|sql "SELECT role FROM studio_org_members WHERE org_id = \? AND user_id = \? LIMIT 1")/;

type Blocks = Map<string, string[]>;
function blocksOf(inventory: string, from: string, to?: string): Blocks {
  const start = inventory.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const blocks: Blocks = new Map();
  let lines: string[] = [];
  for (const line of inventory
    .slice(start, to ? inventory.indexOf(to) : undefined)
    .split("\n")
    .slice(1)) {
    if (line.startsWith("    ")) lines.push(line.slice(4));
    else if (line) blocks.set(line, (lines = []));
  }
  return blocks;
}

/** Whether a check of this kind stands in these lines, or in a function they always reach, and ends the request when it fails. */
function holds(kind: RegExp, lines: readonly string[], functions: Blocks, seen = new Set<string>()): boolean {
  return lines.some((line) => {
    if (line.includes(" [when ")) return false;
    if (kind.test(line) && / -> (?:exits|returned)/.test(line)) return true;
    const reached = /^(?:guard|calls) (\w+)/.exec(line)?.[1];
    if (!reached || seen.has(reached)) return false;
    seen.add(reached);
    return holds(kind, functions.get(reached) ?? [], functions, seen);
  });
}

/** The routes without a session check, and those of an organization, a project or the platform with nothing more than one. */
function unguarded(inventory: string) {
  const functions = blocksOf(inventory, "## Functions");
  const routes = [...blocksOf(inventory, "## Routes", "## Functions")];
  const open = routes.filter(([, lines]) => !holds(SESSION, lines, functions)).map(([route]) => route);
  const signedInOnly = routes
    .filter(([route, lines]) => !open.includes(route) && /\/:orgId|\/:project|\/admin\//.test(route) && !holds(PLACE, lines, functions))
    .map(([route]) => route);
  return { open, signedInOnly };
}

const sources = readStudioSources();
const app = createStudioApiApp();
let current = "";
beforeAll(async () => {
  current = await studioRouteInventory(app, sources);
});

describe("every Studio API route checks who calls", () => {
  test("a route without a session check is on the list of public routes, with its reason, and the list holds no other", () => {
    expect(unguarded(current).open.sort()).toEqual(Object.keys(PUBLIC).sort());
  });

  test("a route of an organization, a project or the platform also asks for a role there", () => {
    expect(unguarded(current).signedInOnly.sort()).toEqual(Object.keys(SIGNED_IN_ONLY).sort());
  });

  // The code broken on purpose: the test above would refuse it.
  const ROUTE = "GET /api/orgs/:orgId/connected-projects";
  const without = async (from: string | RegExp, to: string) => {
    const marker = '.get("/api/orgs/:orgId/connected-projects"';
    const [file, text] = [...sources].find(([, t]) => t.includes(marker))!;
    const at = text.indexOf(marker);
    const rest = text.slice(at).replace(from, to);
    expect(rest).not.toBe(text.slice(at));
    return unguarded(await studioRouteInventory(app, new Map([...sources, [file, text.slice(0, at) + rest]])));
  };
  const EXIT = /if \(!authz\.ok\) return c\.json\(\{ error: authz\.error \}, authz\.status\);/;

  test.each([
    ["no session check", "await resolveStudioCaller(c.env, c.req.raw)", "{ ok: true, caller: anyone }", "open"],
    ["a role check whose refusal is not returned", EXIT, "", "signedInOnly"],
    ["a role check under a condition", EXIT, "if (c.env.STRICT) { if (!authz.ok) return c.json({ error: authz.error }, authz.status); }", "signedInOnly"],
  ] as const)("a route with %s is refused", async (_what, from, to, where) => {
    expect((await without(from, to))[where]).toContain(ROUTE);
  });
});
