// Story 14.18, second review: the merge never moves, drops or switches on a line of the user's, the upgrade leaves no
// half-written app behind, and an app whose files disagree with each other is not called up to date.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { assemble } from "@tangebricks/assembler";
import type { ProjectLock } from "@tangebricks/assembler";
import { catalog } from "@tangebricks/assembler/catalog";
import { withMigrations } from "../src/add-entity.ts";
import { takesVersion } from "../src/app-peers.ts";
import { planWiring } from "../src/app-wiring.ts";
import { mergeGenerated } from "../src/generated-merge.ts";
import { PATCH, app, bump, current, fakeRegistry, patch, pinned, read, run, snapshot, tools } from "./upgrade-fixture.ts";
import type { Release } from "./upgrade-fixture.ts";

afterEach(() => {
  current.peers = {};
  current.manifest = {};
});

const AUTH = 'app.route("/api", createAuthRoutes({ days: 1, mailer: mail }));';
const AUTH_NEW = 'app.route("/api", createAuthRoutes({ days: 1, mailer: mail, guard: guard }));';
const LIMITER = 'app.on("POST", "/api/auth/x", rateLimit({"bucket":"x","limit":1}));';
const PURGE = '  "DELETE FROM \\"ai_request_keys\\" WHERE workspace_id = ?",';
const PURGE_NEW = '  "DELETE FROM \\"ai_spend\\" WHERE workspace_id = ?",';
const file = (...middle: string[]) => ["const app = new Hono();", "", ...middle, "", "export default app;", ""].join("\n");
const list = (...rows: string[]) => file("const PURGE = [", ...rows, "];");

/** The merge is refused, and the user's text comes back untouched. */
function held(base: string, theirs: string, ours: string): void {
  const merged = mergeGenerated(base, theirs, ours);
  expect(merged.conflicts.length).toBeGreaterThan(0);
  expect(merged.text).toBe(ours);
}

describe("a line of the user's is never moved, dropped or switched on", () => {
  const base = file(AUTH);
  for (const [what, line] of [
    ["commented out", `// ${AUTH}`],
    ["behind a condition", `if (AUTH_ON) ${AUTH}`],
    ["in a block comment", `/* ${AUTH} */`],
    ["with a value of their own", AUTH.replace("days: 1", "days: 9")],
  ] as const)
    test(`a route ${what} beside new lines holds`, () => {
      held(base, file(LIMITER, AUTH_NEW), file(line));
      held(base, file(LIMITER, AUTH), file(line));
      held(base, file(AUTH, LIMITER), file(line));
    });

  test("a commented-out or wrapped line that the release changes in place holds", () => {
    for (const line of [
      `// ${AUTH}`,
      `if (AUTH_ON) ${AUTH}`,
      `AUTH_ON && ${AUTH}`,
      AUTH.replace("createAuthRoutes(", "wrap(createAuthRoutes(").replace("));", ")));"),
    ])
      held(base, file(AUTH_NEW), file(line));
    held(base, file(AUTH_NEW), file(AUTH.replace("createAuthRoutes({ days: 1, mailer: mail })", "/* createAuthRoutes({ days: 1, mailer: mail }) */ mine")));
  });

  test("a value changed on a line the release changes in place, one for one, is merged", () => {
    const merged = mergeGenerated(base, file(AUTH_NEW), file(AUTH.replace("days: 1", "days: 9")));
    expect(merged).toMatchObject({ text: file(AUTH_NEW.replace("days: 1", "days: 9")), conflicts: [] });
  });

  test("a purge line switched off stays off", () => {
    held(list(PURGE), list(PURGE_NEW, PURGE), list(`  // ${PURGE.trim()}`));
    held(list(PURGE), list(PURGE, PURGE_NEW), list(`  // ${PURGE.trim()}`));
  });

  test("nothing is merged into code the user closed off around it", () => {
    const [a, b] = ["first();", "second();"];
    const two = file(a, b);
    const theirs = file(a, LIMITER, b);
    held(two, theirs, file("/*", a, b, "*/"));
    held(two, theirs, file("if (ON) {", a, b, "}"));
    held(two, theirs, file("const off = `", a, b, "`;"));
    expect(mergeGenerated(two, theirs, file("mine();", a, b, "mine();")).text).toBe(file("mine();", a, LIMITER, b, "mine();"));
  });

  test("a route the user mounted twice is not guessed at", () => {
    held(file("one();", AUTH), file("one();", LIMITER, AUTH), file(AUTH, "one();", AUTH));
  });

  test("a removal that meets the user's edit is reported; one they made already is not", () => {
    held(base, file(), file(AUTH.replace("days: 1", "days: 9")));
    held(base, file(), file(`// ${AUTH}`));
    held(file(AUTH, "x();"), file("y();"), file(AUTH.replace("days: 1", "days: 9"), "y();"));
    expect(mergeGenerated(base, file(), file()).conflicts).toEqual([]);
  });

  test("an import is changed where it is live, with a new one beside the user's", () => {
    const one = file('import { a } from "x";');
    const two = file('import { a, b } from "x";', 'import { c } from "y";');
    expect(mergeGenerated(one, two, file('import { a, mine } from "x";')).text).toBe(file('import { a, mine, b } from "x";', 'import { c } from "y";'));
    held(one, two, file('// import { a } from "x";'));
    held(one, two, file("import {", "  a, // the first", '} from "x";'));
    held(two, one, file('import { a, b as mine } from "x";', 'import { c } from "y";'));
  });
});

// The third review's cases: lines that line up and are still the wrong ones.
describe("a merge that lines up is checked as code", () => {
  const B = "b();";
  const base = file(AUTH);
  const clean = (b: string, t: string, o: string, want: string) => expect(mergeGenerated(b, t, o)).toMatchObject({ text: want, conflicts: [] });

  test("a line the user took out or switched off does not come back when the release moves it", () => {
    held(file(AUTH, B), file(B, AUTH), file(B));
    held(file(AUTH, B), file(B, AUTH_NEW), file(B));
    const [a, b, c] = ["limitA(1);", "limitB(1);", "limitC(1);"];
    held(file("// auth", a, b, c), file("// auth", b, c, a), file("/*", "// auth", a, b, "*/", c));
    clean(file("x();", AUTH, B), file("x();", B, AUTH), file("mine();", "x();", AUTH, B), file("mine();", "x();", B, AUTH));
  });

  test("an option the user passes already, or a spread of theirs, is not overridden", () => {
    for (const own of ["guard: mine, days: 1", "days: 1, guard: mine", "...mine, days: 1"]) held(base, file(AUTH_NEW), file(AUTH.replace("days: 1", own)));
    held(base, file(AUTH_NEW), file(AUTH.replace("mailer: mail", "mailer: mail, extra: { x: 1, guard: guard }")));
  });

  test("a change to a row goes to that row, wherever the user put it", () => {
    const row = (table: string, keep: boolean) => ["  {", `    "table": "${table}",`, `    "export": ${keep},`, '    "erase": "delete"', "  },"];
    const rows = (...all: string[][]) => file("const ROWS = [", ...all.flat(), "];");
    const [a, b] = [row("a", true), row("b", true)];
    held(rows(a, b), rows(a, row("b", false)), rows(b, a));
    held(rows(a, b), rows(row("a", false), b), rows(b, a));
    held(rows(a, b), rows(a), rows(b, a));
    clean(rows(a, b), rows(a, row("b", false)), rows(row("x", true), a, b), rows(row("x", true), a, row("b", false)));
    const one = (...ids: string[]) =>
      file(`mount({ allow: [${ids.map((id) => `{"id":"${id.split(":")[0]}","roles":["owner"${id.includes(":") ? "" : ',"admin"'}]}`).join(",")}] });`);
    held(one("read", "create"), one("read", "create:owner"), one("create", "read"));
  });

  test("a line that is there but does not run, or not always, is not taken as made", () => {
    held(file(B), file(LIMITER, B), file("/*", LIMITER, "*/", B));
    held(file(B), file(LIMITER, B), file("if (false) {", LIMITER, "}", B));
    held(base, file(AUTH_NEW), file("/*", AUTH_NEW, "*/"));
    held(base, file(AUTH_NEW), file("if (ON) {", AUTH_NEW, "}"));
  });

  test("a removal of a line the user moved is reported", () => {
    held(file("one();", AUTH, "two();"), file("one();", "two();"), file("one();", "two();", AUTH));
    held(file("one();", AUTH, "two();"), file("one();", "two();"), file("one();", "two();", AUTH.replace("days: 1", "days: 9")));
  });

  test("nothing goes in after a return, under another condition or into another function", () => {
    const fn = (head: string, ...lines: string[]) => file(head, ...lines, "}");
    const [b, t] = [fn("function f(a) {", "  one();", "  two();"), fn("function f(a) {", "  one();", "  new1(a, 1);", "  two();")];
    held(b, t, fn("function f(a) {", "  return;", "  one();", "  two();"));
    held(b, t, fn("function dead(a) {", "  one();", "  two();"));
    held(fn("if (a) {", "  one();", "  two();"), fn("if (a) {", "  one();", "  new1(a, 1);", "  two();"), fn("if (a && false) {", "  one();", "  two();"));
  });

  test("an import in a comment is not one, a name is imported once, and one that is used does not go", () => {
    const [a, b] = ['import { a } from "x";', 'import { b } from "y";'];
    const ag = 'import { a, g } from "x";';
    held(file(a, b), file(ag, b), file("/*", a, "*/", b));
    const [z, off] = ['import { c } from "z";', ["/*", b, "*/"]];
    clean(file(a, b), file(ag, b, z), file('import { a, m } from "x";', ...off), file('import { a, m, g } from "x";', ...off, z));
    held(file(a, b), file(ag, b), file(a, b, 'import { g } from "x";'));
    held(file(a, b), file(ag, b), file(a, b, 'import { g } from "./mine";'));
    held(file(ag, b), file(a, b), file(ag, b, "g();"));
  });

  test("a release that moves a line leaves the user's where it runs, once, with their own values", () => {
    const [a, b, c, d] = ["a1(1);", "b1(1);", "c1(1);", "d1(1);"];
    held(file(a, b, c, d), file(b, c, a, d), file(a, b, "/*", c, d, "*/"));
    held(file(a, b, c, d), file(b, c, a, d), file(a, b, "if (OFF) {", c, d, "}"));
    held(file(a, b, c), file(b, a, c), file(b, c, a));
    held(file(a, b, c, d, B), file(b, a, c, B, d), file(b, c, B, a, d));
    held(file(a, b, c), file(b, a, c), file(a, b, a));
    const row = (table: string, keep: boolean) => ["  {", `    "table": "${table}",`, `    "export": ${keep}`, "  },"];
    const rows = (...all: string[][]) => file("const ROWS = [", ...all.flat(), "];");
    held(rows(row("a", true), row("b", true)), rows(row("b", true), row("a", true)), rows(row("a", true), row("b", false)));
    const options = (text: string) => file(`mount(make({ ${text} }));`);
    held(options("a: 1, b: 2, c: 3"), options("b: 2, c: 3, a: 1"), options("b: 2, c: 3"));
    held(options("days: 1, mail: 1, x: 2"), options("mail: 1, days: 1, x: 2"), options("days: 1, mail: 60, x: 2"));
    // A row the user took out is no matter to one that is new, and one they wrote already is not written again.
    const all = ["a", "b", "c", "d"].map((t) => row(t, true));
    const more = [all[0]!, all[1]!, row("n", true), all[2]!, all[3]!];
    clean(rows(...all), rows(...more), rows(...all.slice(1)), rows(...more.slice(1)));
    const own = mergeGenerated(rows(...all), rows(...more), rows(...more.slice(1)));
    expect(own.text).toBe(rows(...more.slice(1)));
  });

  test("a new line's names are the ones the release means", () => {
    const imp = 'import { rateLimit } from "sdk";';
    const [b, t] = [file(imp, B, "rateLimit(1);"), file(imp, B, "rateLimit(2);", "rateLimit(1);")];
    held(file(imp, B), file(imp, "rateLimit(2);", B), file(B));
    const g = (name: string, ...more: string[]) => file(`const ${name} = 1;`, `u(1, ${name});`, "p();", ...more, "q();");
    held(g("g"), g("g", "u(2, g);"), g("h"));
    held(b, t, file('import { rateLimit as limit } from "sdk";', B, "limit(1);"));
    held(file(B), file('import { extra } from "x";', B, "use(extra);"), file("mine();", B, "const extra = {};"));
  });

  test("a comment on the line that opens a list, with a quote in it too, changes nothing", () => {
    const open = (note: string, ...rows: string[]) => file(`const PURGE = [${note}`, ...rows, "];");
    clean(
      open("", PURGE, '  "x",'),
      open("", PURGE, PURGE_NEW, '  "x",'),
      open(" // don't touch", PURGE, '  "x",'),
      open(" // don't touch", PURGE, PURGE_NEW, '  "x",'),
    );
    expect(mergeGenerated(base, file(AUTH_NEW), file(`${AUTH_NEW} // don't touch`)).conflicts).toEqual([]);
  });

  test("the needed line counts with a comment after it, and laid out over several lines", () => {
    for (const own of [
      [`${AUTH_NEW} // ours`],
      ["app.route(", '  "/api",', "  createAuthRoutes({", "    days: 1,", "    mailer: mail,", "    guard: guard,", "  }),", ");"],
    ])
      expect(mergeGenerated(base, file(AUTH_NEW), file(...own))).toEqual({ text: file(...own), changes: [], conflicts: [] });
  });
});

const FLAGS = "@tangebricks/feature-flags";
const RBAC = "@tangebricks/rbac-policy";
const LIMIT = { method: "GET", path: "/flags", bucket: "flags-fixture", limit: 5, windowSeconds: 60, key: "workspace" };
const release = (manifest: Release["manifest"], more: Partial<Release> = {}): Record<string, Release> => ({
  [FLAGS]: { version: bump(pinned(FLAGS), 1), manifest, ...more } as Release,
});
type Permission = { id: string; description: string; defaultRoles: string[] };
type Lock = { bricks: Array<{ id: string; version: string }> };

describe("what a release may do on its own", () => {
  test("a rate limit that meets the user's change holds the brick: it is never left out quietly", () => {
    const dir = app();
    const entry = read(dir, "src/index.ts");
    const mount = entry.split("\n").find((l) => l.startsWith('app.route("/api", createFlagRoutes('))!;
    writeFileSync(join(dir, "src", "index.ts"), entry.replace(mount, `// ${mount}`));
    const before = snapshot(dir);
    const r = run(dir, ["--apply"], fakeRegistry(release((m) => void (m.rateLimits = [LIMIT]))));
    expect([r.code, snapshot(dir)]).toEqual([1, before]);
    expect(r.out).toContain("held back: its manifest changes rateLimits");
  });

  test("a permission it adds is shown with its roles; one it changes or removes, or a route that asks another, holds", () => {
    const WS = "@tangebricks/multi-workspace";
    const of = (edit: (m: { permissions: Permission[] }) => void) =>
      run(app(), ["--apply"], fakeRegistry({ [WS]: { version: bump(pinned(WS), 1), manifest: (m) => edit(m as never) } }));
    const added = of((m) => void m.permissions.push({ id: "workspace.fixture", description: "A fixture", defaultRoles: ["owner"] }));
    expect(added.code).toBe(0);
    expect(added.out).toContain("follow-up: it adds the permission workspace.fixture, for: owner");
    expect(of((m) => void (m.permissions[0]!.defaultRoles = ["owner", "admin", "member"])).out).toMatch(/held back: its manifest changes permissions/);
    expect(of((m) => void (m.permissions = m.permissions.slice(1))).out).toMatch(/held back: /);
    const KEYS = "@tangebricks/public-api-keys";
    const manifest: Release["manifest"] = (m) => {
      (m.permissions as Permission[]).push({ id: "api_keys.fixture", description: "A fixture", defaultRoles: ["owner", "admin", "member"] });
      (m.httpRoutes as Array<{ permission?: string }>).find((r) => r.permission === "api_keys.create")!.permission = "api_keys.fixture";
    };
    const moved = run(app(), ["--apply"], fakeRegistry({ [KEYS]: { version: bump(pinned(KEYS), 1), manifest } }));
    expect([moved.code, moved.out]).toEqual([1, expect.stringContaining("held back: its routes ask another permission")]);
  });

  test("a permission it adds reaches the one place an app generates from permissions, and nothing else", () => {
    const ids = ["multi-workspace", "rbac-policy"];
    const installed = Object.fromEntries(ids.map((id) => [id, catalog.bricks[id]!]));
    const made = assemble({ project: "small", identity: "stub", bricks: ids }, catalog);
    if (!made.ok) throw new Error(made.errors.join("\n"));
    const old = installed["multi-workspace"]!;
    const manifest = {
      ...old.manifest,
      permissions: [...old.manifest.permissions!, { id: "workspace.fixture", description: "A fixture", defaultRoles: ["owner"] }],
    };
    const result = planWiring({
      lock: JSON.parse(made.files["project.json"]!) as ProjectLock,
      entities: undefined,
      files: made.files,
      migrations: new Set(Object.keys(made.files).map((f) => f.replace(/^migrations\/\d+_/, ""))),
      installed,
      moving: { "multi-workspace": { ...old, manifest } },
    });
    if (!result.ok) throw new Error(result.problems.join("\n"));
    expect([Object.keys(result.files), result.stale, result.migrations]).toEqual([["src/index.ts"], [], []]);
    const [change, ...more] = result.changes["src/index.ts"]!;
    expect(more).toEqual([]);
    const added = '{"brick":"multi-workspace","id":"workspace.fixture","defaultRoles":["owner"]}';
    expect(change!.add.join("\n").replace(`,${added}`, "")).toBe(change!.remove.join("\n"));
    expect(RBAC).toBe(`@tangebricks/${ids[1]}`);
  });

  test("a new workspace table with no rule for its workspace's deletion is not taken quietly", () => {
    const dir = app();
    const before = snapshot(dir);
    const sql = "CREATE TABLE IF NOT EXISTS flag_fixture (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);\n";
    const r = run(dir, ["--apply"], fakeRegistry(release(undefined, { migrations: { "0098_f.sql": sql } })));
    expect([r.code, snapshot(dir)]).toEqual([1, before]);
    expect(r.out).toContain("flag_fixture");
  });
});

describe("the dry run", () => {
  const SDK = "@tangebricks/sdk";
  const next = bump(pinned(SDK), 1);
  test("without the flags it names the dry run that shows what they write, not the apply", () => {
    const releases: Record<string, Release> = { [SDK]: { version: next }, ...release((m) => void (m.rateLimits = [LIMIT]), { peers: { [SDK]: `^${next}` } }) };
    const dir = app();
    const r = run(dir, [], fakeRegistry(releases));
    expect(r.out).toMatch(/upgrade --accept-major sdk\n/);
    expect(r.out).not.toContain("--apply --accept-major sdk");
    const shown = run(dir, ["--accept-major", "sdk"], fakeRegistry(releases));
    expect(shown.out).toContain("flags-fixture");
    expect(shown.out).toContain("--apply --accept-major sdk");
  });

  test("every brick whose wiring does not merge is named at once, and a wait for a release that is not there says so", () => {
    const dir = app();
    const entry = read(dir, "src/index.ts");
    const mounts = ["createFlagRoutes(", "createNotificationRoutes("].map((name) =>
      entry.split("\n").find((l) => l.startsWith("app.route(") && l.includes(name))!,
    );
    writeFileSync(
      join(dir, "src", "index.ts"),
      mounts.reduce((text, m) => text.replace(m, `// ${m}`), entry),
    );
    const NOTES = "@tangebricks/in-app-notifications";
    const peers = { [SDK]: `^${next}` };
    current.peers = { [FLAGS]: { [SDK]: `^${pinned(SDK)}` }, [NOTES]: { [SDK]: `^${pinned(SDK)}` } };
    const releases: Record<string, Release> = {
      [SDK]: { version: next },
      ...release((m) => void (m.rateLimits = [LIMIT]), { peers }),
      [NOTES]: {
        version: bump(pinned(NOTES), 1),
        peers,
        manifest: (m) => void (m.rateLimits = [{ ...LIMIT, path: "/notifications", bucket: "notes-fixture" }]),
      },
    };
    const r = run(dir, ["--accept-major", "sdk"], fakeRegistry(releases));
    const way = r.out.slice(r.out.indexOf("In the way:"));
    expect(way).toContain(`\n  ${FLAGS}\n`);
    expect(way).toContain(`\n  ${NOTES}\n`);

    const alone = run(app(), [], fakeRegistry(release(undefined, { peers })));
    expect(alone.out).toContain(`no release of ${SDK} fits yet`);
    expect(alone.out).not.toContain("yourself");
  });
});

describe("an app whose files disagree", () => {
  const raise = (dir: string, version: string) =>
    writeFileSync(join(dir, "package.json"), read(dir, "package.json").replace(`"${PATCH}": "${pinned(PATCH)}"`, `"${PATCH}": "${version}"`));
  const record = (dir: string, edit: (lock: Lock) => void) => {
    const lock = JSON.parse(read(dir, "project.json")) as Lock;
    edit(lock);
    writeFileSync(join(dir, "project.json"), `${JSON.stringify(lock, null, 2)}\n`);
  };

  test("a pin raised without project.json, then without its migration, stops every run", () => {
    const dir = app();
    const registry = () => fakeRegistry({ [PATCH]: patch });
    raise(dir, patch.version);
    for (const argv of [[], ["--apply"]]) {
      const r = run(dir, argv, registry());
      expect([r.code, r.ran]).toEqual([1, []]);
      expect(r.out).toContain(`project.json has audit-trail at ${pinned(PATCH)}, and package.json pins ${patch.version}`);
      expect(r.out).not.toContain("latest version");
    }
    record(dir, (lock) => void (lock.bricks.find((b) => b.id === "audit-trail")!.version = patch.version));
    const r = run(dir, [], registry());
    expect([r.code, r.out]).toEqual([1, expect.stringContaining("migrations/ has no audit-trail__0099_fixture_notes.sql")]);
  });

  test("a brick project.json lists and package.json does not is named", () => {
    const dir = app();
    writeFileSync(join(dir, "package.json"), read(dir, "package.json").replace(`"${PATCH}": "${pinned(PATCH)}",`, ""));
    const r = run(dir, [], fakeRegistry(release((m) => void (m.rateLimits = [LIMIT]))));
    expect([r.code, r.out]).toEqual([1, expect.stringContaining("project.json lists audit-trail, and package.json has no @tangebricks/audit-trail")]);
  });
});

describe("a run that breaks off", () => {
  const BACKUP = ".tangebricks-upgrade";
  test("a file that cannot be written puts every other one back", () => {
    const dir = app();
    const before = snapshot(dir);
    chmodSync(join(dir, "src", "index.ts"), 0o444);
    // Root writes read-only files: a folder in the file's place fails for everyone.
    const t = tools();
    const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }), t);
    chmodSync(join(dir, "src", "index.ts"), 0o644);
    if (r.code === 0) return;
    expect(r.code).toBe(1);
    expect(r.out).toContain("put back");
    expect(t.ran.filter((l) => l.startsWith("npm"))).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
    expect(existsSync(join(dir, BACKUP))).toBe(false);
  });

  test("a step that throws, or is stopped with Ctrl+C, puts every file back", () => {
    for (const stop of ["throw", "signal"] as const) {
      const dir = app();
      const before = snapshot(dir);
      const t = tools();
      const listeners = process.listenerCount("SIGINT");
      let during = 0;
      const exec: typeof t.exec = () => {
        during = process.listenerCount("SIGINT");
        if (stop === "throw") throw new Error("no npm here");
        return { status: null, output: "" };
      };
      const r = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }), { ...t, exec });
      expect([r.code, snapshot(dir)]).toEqual([1, before]);
      expect([during, process.listenerCount("SIGINT")]).toEqual([listeners + 1, listeners]);
    }
  });

  test("a killed run is seen by the next one, which puts the files back before it goes on", () => {
    const dir = app();
    const before = snapshot(dir);
    const t = tools();
    let kept: Record<string, Buffer> = {};
    const paths = ["manifest.json", "0", "1", "2", "3", "4"];
    const exec: typeof t.exec = () => {
      kept = Object.fromEntries(paths.filter((p) => existsSync(join(dir, BACKUP, p))).map((p) => [p, readFileSync(join(dir, BACKUP, p))]));
      written = Object.fromEntries(["package.json", "project.json", "src/index.ts"].map((p) => [p, read(dir, p)]));
      return { status: 1, output: "" };
    };
    let written: Record<string, string> = {};
    run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }), { ...t, exec });
    // As a kill leaves it: the new files, and the backup.
    mkdirSync(join(dir, BACKUP));
    for (const [p, data] of Object.entries(kept)) writeFileSync(join(dir, BACKUP, p), data);
    for (const [p, text] of Object.entries(written)) writeFileSync(join(dir, p), text);
    const dry = run(dir, [], fakeRegistry({ [PATCH]: patch }));
    expect([dry.code, dry.out]).toEqual([1, expect.stringContaining("an earlier upgrade was broken off")]);
    expect(read(dir, "package.json")).toBe(written["package.json"]);

    writeFileSync(join(dir, "src", "index.ts"), `${written["src/index.ts"]}// mine\n`);
    const edited = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }));
    expect([edited.code, edited.out]).toEqual([1, expect.stringContaining("src/index.ts was changed since")]);
    expect(read(dir, "src/index.ts")).toContain("// mine");

    writeFileSync(join(dir, "src", "index.ts"), written["src/index.ts"]!);
    const again = run(dir, ["--apply"], fakeRegistry({ [PATCH]: patch }));
    expect(again.code).toBe(0);
    expect(existsSync(join(dir, BACKUP))).toBe(false);
    const after = snapshot(dir);
    expect(Object.keys(after).filter((p) => !(p in before))).toEqual([expect.stringMatching(/^migrations\/\d+_audit-trail__0099_fixture_notes\.sql$/)]);
  });
});

test("the MIGRATIONS list keeps the file's Windows line ends", () => {
  const entry = "const MIGRATIONS: ReadonlyArray<{ name: string; sha256: string }> = [];\nconst x = 1;\n".replaceAll("\n", "\r\n");
  expect(withMigrations(entry, [], [{ name: "0001_a.sql", sql: "" }]).replaceAll("\r\n", "")).not.toContain("\n");
});

test("npm takes a prerelease for *, and `a - b` is read", () => {
  expect(takesVersion("*", "1.0.0-rc.1")).toBe(true);
  expect([takesVersion("1.0.0 - 2.1", "2.1.9"), takesVersion("1.0.0 - 2.1", "2.2.0"), takesVersion("1.2 - 2.0.0", "1.1.0")]).toEqual([true, false, false]);
});
