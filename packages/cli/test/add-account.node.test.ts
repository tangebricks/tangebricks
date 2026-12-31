// Story 15.12: `tangebricks account` in a made app: what it writes, that the screens type check and build against the
// app's real API types, that a second run changes nothing, and that the app is whole again without the screens.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { addAccount, withEntry } from "../src/add-account.ts";
import { main as buildScreens } from "../src/account-screens.ts";
import { main as writeTypes } from "../src/api-client.ts";
import { pageOfThisApp } from "../screens/account/frame/address.ts";
import { PATCH, app, fakeRegistry, patch, run, snapshot } from "./upgrade-fixture.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");
const parse = (text: string) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Record<string, any>;

function add(dir: string): { status: number; output: string } {
  const lines: string[] = [];
  const status = addAccount([], dir, (line) => lines.push(line));
  return { status, output: lines.join("\n") };
}

/** The app with its API types, and this repository's TypeScript as its own. */
function made(): string {
  const dir = app();
  writeTypes([], dir, () => undefined);
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(join(root, "node_modules", "typescript"), join(dir, "node_modules", "typescript"), "junction");
  return dir;
}

test("the screens are added, type check and build; a second run changes nothing; without them the app is whole", { timeout: 120_000 }, () => {
  const dir = made();
  const first = add(dir);
  expect(first.output).toContain("wrote ");
  expect(first.status, first.output).toBe(0);
  expect(existsSync(join(dir, "public/account/js/account/main.js"))).toBe(true);
  expect(existsSync(join(dir, "public/account/js/client/api.js"))).toBe(true);
  expect(read(dir, "public/account/js/account/main.js")).toContain('from "./frame/app.js"');

  const wrangler = parse(read(dir, "wrangler.jsonc"));
  expect(wrangler.build).toEqual({ command: "node scripts/account-screens.mjs", watch_dir: ["src", "account", "client"] });
  for (const config of [wrangler, wrangler.env.staging, wrangler.env.production])
    expect(config.assets).toMatchObject({ directory: "public", binding: "ASSETS" });
  expect(read(dir, "src/index.ts")).toContain("serveAsset(c.req.raw");
  expect(parse(read(dir, "package.json")).scripts.typecheck).toMatch(/tsc --noEmit && node scripts\/account-screens\.mjs --check$/);
  expect(parse(read(dir, "tsconfig.json")).exclude).toContain("account");
  expect(read(dir, "account/settings.ts")).not.toContain("__APP_NAME__");

  writeFileSync(join(dir, "public/account/styles.css"), "/* mine */\n");
  const before = snapshot(dir);
  const second = add(dir);
  expect(second.output.match(/kept your .*/g)).toEqual(["kept your public/account/styles.css"]);
  expect(snapshot(dir)).toEqual(before);

  const log: string[] = [];
  writeFileSync(join(dir, "account/settings.ts"), `${read(dir, "account/settings.ts")}export const wrong: number = "text";\n`);
  expect(buildScreens(["--check"], dir, (line) => log.push(line))).not.toBe(0);
  expect(log.join("\n")).toContain("settings.ts");

  rmSync(join(dir, "account"), { recursive: true });
  rmSync(join(dir, "public/account"), { recursive: true });
  expect(buildScreens([], dir, () => undefined)).toBe(0);
  expect(buildScreens(["--check"], dir, () => undefined)).toBe(0);

  // The built files are not in git, so deleting the rest can leave them; the screens can be added again.
  mkdirSync(join(dir, "public/account/js"), { recursive: true });
  const again = add(dir);
  expect(again.status, again.output).toBe(0);
});

/** The blueprint's bricks with `change` applied to project.json, which is what the command reads. */
function withBricks(dir: string, change: (bricks: Array<{ id: string; settings?: object }>) => Array<{ id: string; settings?: object }>): void {
  const project = JSON.parse(read(dir, "project.json")) as { bricks: Array<{ id: string; settings?: object }> };
  project.bricks = change(project.bricks);
  writeFileSync(join(dir, "project.json"), JSON.stringify(project, null, 2));
}

test("an app gets the groups of the bricks it has, and later those of the bricks it got since", { timeout: 120_000 }, () => {
  const dir = made();
  const every = JSON.parse(read(dir, "project.json")) as { bricks: Array<{ id: string }> };
  const ids = every.bricks.map((brick) => brick.id);
  expect(ids).toEqual(expect.arrayContaining(["core-auth", "multi-workspace", "public-api-keys"]));
  withBricks(dir, (bricks) => bricks.filter((brick) => !["multi-workspace", "public-api-keys"].includes(brick.id)));
  expect(add(dir).status).toBe(0);
  expect(existsSync(join(dir, "account/sign-in"))).toBe(true);
  for (const folder of ["workspaces", "api-keys", "plans"]) expect(existsSync(join(dir, "account", folder)), folder).toBe(false);
  expect(read(dir, "account/groups.ts")).toContain("= [signIn];");

  // Keys without the workspaces they are in: said, and not added.
  withBricks(dir, (bricks) => [...bricks, { id: "public-api-keys" }]);
  const alone = add(dir);
  expect(alone.status, alone.output).toBe(0);
  expect(alone.output).toContain("no screens for public-api-keys: they need multi-workspace");
  expect(existsSync(join(dir, "account/api-keys"))).toBe(false);

  writeFileSync(join(dir, "account/settings.ts"), `${read(dir, "account/settings.ts")}// mine\n`);
  writeFileSync(join(dir, "public/account/styles.css"), "/* mine */\n");
  withBricks(dir, (bricks) => [...bricks, { id: "multi-workspace" }]);
  const later = add(dir);
  expect(later.status, later.output).toBe(0);
  expect(later.output).toContain("account/workspaces/group.ts");
  expect(read(dir, "account/groups.ts")).toContain("= [signIn, workspaces, apiKeys];");
  expect(read(dir, "account/settings.ts")).toContain("// mine");
  expect(read(dir, "public/account/styles.css")).toBe("/* mine */\n");
  expect(existsSync(join(dir, "public/account/js/account/workspaces/invites.js"))).toBe(true);
  expect(existsSync(join(dir, "account/plans"))).toBe(false);
  const before = snapshot(dir);
  add(dir);
  expect(snapshot(dir)).toEqual(before);
});

test("a changed list of groups is kept, and the line to add is said", () => {
  const dir = app();
  writeTypes([], dir, () => undefined);
  withBricks(dir, (bricks) => bricks.filter((brick) => !["multi-workspace", "public-api-keys"].includes(brick.id)));
  expect(add(dir).status).toBe(0);
  const mine = `${read(dir, "account/groups.ts")}// mine\n`;
  writeFileSync(join(dir, "account/groups.ts"), mine);
  withBricks(dir, (bricks) => [...bricks, { id: "multi-workspace" }]);
  const { status, output } = add(dir);
  expect(status, output).toBe(0);
  expect(read(dir, "account/groups.ts")).toBe(mine);
  expect(output).toContain("add the group of ./workspaces/group.ts");
});

test("the page about plans gets the currency and the kind of plans from the app's settings", () => {
  const dir = app();
  writeTypes([], dir, () => undefined);
  const api = JSON.parse(read(dir, "openapi.json")) as { paths: Record<string, object> };
  const answers = { responses: { 200: { description: "ok" } } };
  Object.assign(api.paths, {
    "/api/plans": { get: answers },
    "/api/subscriptions/current": { get: answers },
    "/api/subscriptions/cancel": { post: answers },
  });
  writeFileSync(join(dir, "openapi.json"), JSON.stringify(api));
  withBricks(dir, (bricks) => [...bricks, { id: "subscription-plans", settings: { paymentCurrency: "EUR", recurringSubscriptions: true } }]);
  const { status, output } = add(dir);
  expect(status, output).toBe(0);
  const settings = read(dir, "account/plans/settings.ts");
  expect(settings).toContain('currency: "EUR",');
  expect(settings).toContain("subscriptions: true,");
  expect(settings).not.toContain("__");
});

test("an app that cannot have the screens is told why, and nothing is written", () => {
  const dir = app();
  const refused = (change: () => void, why: string) => {
    change();
    const before = snapshot(dir);
    const { status, output } = add(dir);
    expect(status).toBe(1);
    expect(output).toContain(why);
    expect(snapshot(dir)).toEqual(before);
  };
  // The app's own folder of that name would be built and served with the screens.
  mkdirSync(join(dir, "account"));
  refused(() => writeFileSync(join(dir, "account/main.ts"), "export const cost = 1;\n"), "a folder account/ of its own");
  rmSync(join(dir, "account"), { recursive: true });
  refused(() => rmSync(join(dir, "client/api.types.ts"), { force: true }), "no typed client yet");
  writeTypes([], dir, () => undefined);
  const project = read(dir, "project.json");
  refused(() => writeFileSync(join(dir, "project.json"), project.replaceAll('"core-auth"', '"other-auth"')), "does not have that brick");
  writeFileSync(join(dir, "project.json"), project);
  const entry = read(dir, "src/index.ts");
  refused(
    () =>
      writeFileSync(join(dir, "src/index.ts"), entry.replace("const app = new Hono();\n", "const app = new Hono();\napp.notFound((c) => c.text('mine'));\n")),
    "not-found handler",
  );
  // What docs/account-screens.md says to do then.
  const docs = readFileSync(join(root, "docs/account-screens.md"), "utf8");
  const [line, use] = [...docs.matchAll(/```ts\n([\s\S]*?)```/g)].map((block) => block[1]!);
  const mine = entry.replace("const app = new Hono();\n", `const app = new Hono();\n${use}`).replace(/^/, line!);
  writeFileSync(join(dir, "src/index.ts"), mine);
  const { status, output } = add(dir);
  expect(status, output).toBe(0);
  expect(read(dir, "src/index.ts")).toBe(mine);
  expect(existsSync(join(dir, "src/ejected-assets.ts"))).toBe(true);
});

test("an app that answers its home page itself gets no page there, and the line for emailed links", () => {
  const dir = app();
  writeTypes([], dir, () => undefined);
  const entry = read(dir, "src/index.ts").replace("const app = new Hono();\n", 'const app = new Hono();\napp.get("/", (c) => c.html("mine"));\n');
  writeFileSync(join(dir, "src/index.ts"), entry);
  const { status, output } = add(dir);
  expect(status, output).toBe(0);
  expect(existsSync(join(dir, "public/index.html"))).toBe(false);
  expect(output).toContain('add <script src="/account/links.js"></script>');
});

test("assets and builds the app has already are kept, and what is missing in them is said", () => {
  const dir = app();
  writeTypes([], dir, () => undefined);
  const config = parse(read(dir, "wrangler.jsonc"));
  config.assets = { directory: "./public" };
  config.env.production.build = { command: "node mine.mjs" };
  writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(config, null, 2));
  writeFileSync(
    join(dir, "src/index.ts"),
    read(dir, "src/index.ts").replace("const app = new Hono();\n", 'const app = new Hono();\napp.route("/", new Hono());\n'),
  );
  const { status, output } = add(dir);
  expect(status, output).toBe(0);
  const now = parse(read(dir, "wrangler.jsonc"));
  expect(now.assets).toEqual({ binding: "ASSETS", directory: "./public" });
  expect(now.env.production).toEqual(config.env.production);
  expect(output).toContain("set assets.run_worker_first to true");
  expect(output).toContain("of its own at env.production.build");
  // A home page may be among the routes of the owner's own.
  expect(output).toContain('add <script src="/account/links.js"></script>');
});

test("an upgrade keeps the screens, what the user changed in them, and the line in src/index.ts", () => {
  const dir = made();
  expect(add(dir).status).toBe(0);
  writeFileSync(join(dir, "public/account/styles.css"), "/* mine */\n");
  writeFileSync(join(dir, "account/settings.ts"), `${read(dir, "account/settings.ts")}// mine\n`);
  const ours = (files: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(files).filter(([path]) => /^(?:account|public)\/|^scripts\/account-|^src\/ejected-assets|^wrangler|^tsconfig|^\.gitignore/.test(path)),
    );
  const before = snapshot(dir);
  const serving = read(dir, "src/index.ts")
    .split("\n")
    .filter((line) => /serveAsset|AssetFetcher/.test(line));
  expect(serving).toHaveLength(3);
  // audit-trail's new migration is a new line in src/index.ts, which the upgrade merges with what is there.
  const upgraded = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }));
  expect(upgraded.code, upgraded.out).toBe(0);
  expect(read(dir, "src/index.ts")).toContain("0099_fixture_notes");
  for (const line of serving) expect(read(dir, "src/index.ts")).toContain(line);
  expect(ours(snapshot(dir))).toEqual(ours(before));
  expect(Object.keys(ours(before)).length).toBeGreaterThan(20);
  expect(parse(read(dir, "package.json")).scripts).toMatchObject({ account: "node scripts/account-screens.mjs" });
});

test("an entry goes into wrangler.jsonc beside its comments", () => {
  const text = '// top\n{\n  // the name\n  "name": "a", /* { */\n  "env": { "x": {} },\n}\n';
  const out = withEntry("wrangler.jsonc", withEntry("wrangler.jsonc", text, ["env", "x"], "k", 1), [], "k", { a: 1 });
  expect(out).toContain('// the name\n  "name": "a", /* { */');
  expect(out).toContain('"x": {\n      "k": 1\n    }');
  expect(out.startsWith('// top\n{\n  "k": {\n    "a": 1\n  },')).toBe(true);
});

test("after a sign-in only a page of the app itself is opened", () => {
  const origin = "https://app.example.com";
  expect(pageOfThisApp("/notes?a=1#b", origin)).toBe(`${origin}/notes?a=1#b`);
  expect(pageOfThisApp("/account/?next=%2Fnotes#/sessions", origin)).toBe(`${origin}/account/?next=%2Fnotes#/sessions`);
  // The path alone would be another site here; the whole address is not.
  expect(pageOfThisApp("/.//evil.example", origin)).toBe(`${origin}//evil.example`);
  for (const bad of [
    null,
    "",
    "notes",
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "javascript:alert(1)",
    "/api/auth/magic-link/verify?token=x",
    "/API/x",
    "/%61pi/auth/x",
    "/%2561pi/auth/x",
    "/x/../api/auth/x",
    "//app.example.com:1/x",
    "/%",
  ])
    expect(pageOfThisApp(bad, origin), String(bad)).toBeUndefined();
});
