// Issue #218: a new Studio API route needs an access check, or a place on one of the two lists below with the reason. Read from the
// route inventory of today's code (scripts/lib/studio-route-inventory.ts). A check counts when it stands under no condition, in the
// route or in a function the route calls under none, and when its plain failure (`!resolved.ok`, not `!resolved.ok && ...`) ends
// the request with a refusal.
//
// It does not see: a route that calls such a function and ignores its answer; an answer sent before the check; a check skipped inside
// an expression (`open || (await resolve...)`); whether the role asked for is the right one; or that a route whose path names no
// organization or project (it comes in the body, the query or a row) needs a role at all. The inventory's diff and
// control-plane-attack.test.ts are for that.
import { beforeAll, describe, expect, test } from "vitest";
import { readStudioSources, studioRouteInventory } from "../../../scripts/lib/studio-route-inventory.ts";
import { createStudioApiApp } from "../src/index.ts";

/** Routes without a plain session check, and why. */
const NO_SESSION_CHECK: Record<string, string> = {
  "GET /healthz": "says only that Studio and its database answer",
  "POST /api/sign-up/start": "comes before there is an account; rate limited",
  "POST /api/password/forgot": "for somebody who cannot sign in; rate limited, and answers the same for every address",
  "POST /api/password/reset": "the one-time code from the email is the proof; rate limited",
  "POST /api/auth/signup": "makes the account; rate limited",
  "POST /api/auth/login": "signs in; rate limited",
  "POST /api/auth/sign-in/email": "signs in; rate limited",
  "POST /api/auth/sign-up/email": "makes the account; rate limited",
  "POST /api/auth/logout": "checks the session; somebody who is suspended may sign out, too",
  "GET /api/auth/me": "checks the session; somebody who is suspended is told so",
  "GET /api/auth/methods": "the sign-in page asks which ways to sign in there are",
  "ALL /api/auth/*": "better-auth's own routes, which check the session themselves",
  "GET /api/catalog": "the bricks of this Studio, the same for everybody",
  "GET /api/templates": "the templates of this Studio, the same for everybody",
  "POST /api/projects/:project/telemetry/webhook": "called by the deployed app: the signature over the body is the check",
};
/** Routes of an organization or project without a plain role check, and why. Each checks the session. */
const NO_ROLE_CHECK: Record<string, string> = {
  ...Object.fromEntries(
    ["POST", "PATCH", "PUT", "DELETE"].flatMap((method) =>
      ["ledger", "data/ledger"].map((path) => [
        `${method} /api/projects/:project/environments/:envName/${path}`,
        "refuses everybody: nobody writes the ledger",
      ]),
    ),
  ),
  "GET /api/orgs/:orgId/members": "asks for a membership, only when the organization's id is a possible one; without one it refuses",
  "DELETE /api/orgs/:orgId/members/:userId": "the same, for owner or admin",
  "DELETE /api/orgs/:orgId": "asks for the owner, inside deleteOrganization",
  "PUT /api/orgs/:orgId/oauth-clients/:app": "asks for owner or admin, in a form the inventory cannot follow (`changer` in routes/oauth-clients.ts)",
  "DELETE /api/orgs/:orgId/oauth-clients/:app": "the same as the PUT",
};

const SESSION = /^guard (?:resolveStudioCaller|resolveStudioAuthSession)\(/;
/** A role or a membership in the organization, or the list of platform operators. Not canManageOrg: routes also use it to hide fields. */
const PLACE =
  /^(?:guard (?:authorize[A-Z]\w*|refuseNonPlatformOperator)\(|sql "SELECT role FROM studio_org_members WHERE org_id = \? AND user_id = \? LIMIT 1")/;

/** The check's plain failure ends the request, and not with a success. */
const REFUSES = / -> exits if (?:(?!&&).)+ with (?!2\d\d)/;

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

/** Whether a check of this kind stands in these lines, or in a function they reach under no condition, and refuses. */
function holds(kind: RegExp, lines: readonly string[], functions: Blocks, seen = new Set<string>()): boolean {
  return lines.some((line) => {
    if (line.includes(" [when ")) return false;
    if (kind.test(line) && REFUSES.test(line)) return true;
    const reached = /^(?:guard|calls) (\w+)/.exec(line)?.[1];
    if (!reached || seen.has(reached)) return false;
    seen.add(reached);
    return holds(kind, functions.get(reached) ?? [], functions, seen);
  });
}

/** The routes without a session check, and those of an organization, a project or the platform with one but no role check. */
function unguarded(inventory: string) {
  const functions = blocksOf(inventory, "## Functions");
  const routes = [...blocksOf(inventory, "## Routes", "## Functions")];
  const open = routes.filter(([, lines]) => !holds(SESSION, lines, functions)).map(([route]) => route);
  const noRole = routes
    .filter(([route, lines]) => !open.includes(route) && /\/:orgId|\/:project|\/admin\//.test(route) && !holds(PLACE, lines, functions))
    .map(([route]) => route);
  return { open, noRole };
}

const sources = readStudioSources();
const app = createStudioApiApp();
let current = "";
beforeAll(async () => {
  current = await studioRouteInventory(app, sources);
});

describe("every Studio API route checks who calls", () => {
  test("a route without a session check is on the list with its reason, and the list holds no other", () => {
    expect(unguarded(current).open.sort()).toEqual(Object.keys(NO_SESSION_CHECK).sort());
  });

  test("a route of an organization, a project or the platform also asks for a role there", () => {
    expect(unguarded(current).noRole.sort()).toEqual(Object.keys(NO_ROLE_CHECK).sort());
  });

  // The code broken on purpose: the tests above would refuse it.
  const ROUTE = "GET /api/orgs/:orgId/connected-projects";
  const without = async (from: string | RegExp, to: string) => {
    const marker = '.get("/api/orgs/:orgId/connected-projects"';
    const [file, text] = [...sources].find(([, t]) => t.includes(marker))!;
    const at = text.indexOf(marker);
    const rest = text.slice(at).replace(from, to);
    expect(rest).not.toBe(text.slice(at));
    return unguarded(await studioRouteInventory(app, new Map([...sources, [file, text.slice(0, at) + rest + HELPER]])));
  };
  const HELPER = `
async function checked(c: any) {
  const resolved = await resolveStudioCaller(c.env, c.req.raw);
  if (!resolved.ok) throw new Error("401");
  return resolved;
}
`;
  const SESSION_LINE = "const resolved = await resolveStudioCaller(c.env, c.req.raw);";
  const EXIT = /if \(!authz\.ok\) return c\.json\(\{ error: authz\.error \}, authz\.status\);/;

  test.each([
    ["no session check", "await resolveStudioCaller(c.env, c.req.raw)", "{ ok: true, caller: anyone }", "open"],
    ["a role check whose refusal is not returned", EXIT, "", "noRole"],
    ["a role check under a condition", EXIT, "if (c.env.STRICT) { if (!authz.ok) return c.json({ error: authz.error }, authz.status); }", "noRole"],
    ["a role check that is only used to hide fields", EXIT, "const shown = canManageOrg(authz.role);", "noRole"],
    ["a role check that answers with a success", EXIT, "if (!authz.ok) return c.json({ projects: [] }, 200);", "noRole"],
    [
      "a session check that also depends on something else",
      "if (!resolved.ok) return c.json({ error: resolved.error }, 401);",
      "if (!resolved.ok && c.env.STRICT) return c.json({ error: resolved.error }, 401);",
      "open",
    ],
    [
      "a session check in a function that is called under a condition",
      SESSION_LINE,
      "if (c.env.STRICT) await checked(c); const resolved = { ok: true };",
      "open",
    ],
  ] as const)("a route with %s is refused", async (_what, from, to, where) => {
    expect((await without(from, to))[where]).toContain(ROUTE);
  });

  test("a check in a function that is always called counts", async () => {
    expect((await without(SESSION_LINE, "const resolved = await checked(c);")).open).not.toContain(ROUTE);
  });
});
