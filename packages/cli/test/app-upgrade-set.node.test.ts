// Story 14.18: an upgrade across a platform minor. The moves are one set npm can install, or the dry run says what is in
// the way; and the wiring a brick's new release needs is merged into the app's own code.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { assemble } from "@tangebricks/assembler";
import type { ProjectLock } from "@tangebricks/assembler";
import { catalog } from "@tangebricks/assembler/catalog";
import { afterEach, describe, expect, test } from "vitest";
import { installableSet, takesVersion } from "../src/app-peers.ts";
import { planWiring } from "../src/app-wiring.ts";
import { mergeGenerated } from "../src/generated-merge.ts";
import { app, bump, current, fakeRegistry, files, pinned, pkg, read, run, snapshot, tools } from "./upgrade-fixture.ts";
import type { Release } from "./upgrade-fixture.ts";

describe("the versions a range takes", () => {
  test("the same as npm's own semver", () => {
    const versions = [
      "0.0.3",
      "0.6.0",
      "0.6.0-rc.1",
      "0.6.0-rc.10",
      "0.6.9",
      "0.7.0-rc.1",
      "0.7.0",
      "1.0.0",
      "1.2.3",
      "1.3.0",
      "2.0.0-beta",
      "4.13.20",
      "5.0.0",
    ];
    const ranges = "^0.6.0 ^0.6.0-rc.2 ~0.6.0 0.6.0 =0.6.0 ^0.0.3 ^0 ^0.0 0.x 1 1.2 1.x.x ^1 ~1 ~1.2 >=0.6.0 >0.6 >1 <=1.2 <=0.6.0 <0.7.0 * ^4 >=4.13.20"
      .split(" ")
      .concat("", "^0.6.0 || ^0.7.0", ">=0.6.0 <0.7.0", ">= 1.0.0 < 2.0.0", "^1.0.0 || >=4", ">=0.6.0-rc.1 <1");
    for (const range of ranges)
      for (const v of versions) expect([range, v, takesVersion(range, v)]).toEqual([range, v, range === "*" || range === "" || semver.satisfies(v, range)]);
  });

  test("what it cannot read is unknown, not refused", () => {
    for (const range of ["workspace:^", "latest", "npm:other@1.0.0"]) expect(takesVersion(range, "1.5.0")).toBeUndefined();
    expect(takesVersion("latest || ^1", "1.5.0")).toBe(true);
    expect(takesVersion("^1.0.0", "next")).toBeUndefined();
  });
});

describe("the largest set that fits", () => {
  const brick = (name: string, from: string, to: string) => ({
    name: `@tangebricks/${name}`,
    version: "1.0.0",
    needs: [{ name: "@tangebricks/sdk", range: from }],
    next: { version: "1.0.1", needs: [{ name: "@tangebricks/sdk", range: to }] },
  });
  const sdk = { name: "@tangebricks/sdk", version: "0.6.0", needs: [], next: { version: "0.7.0", needs: [] } };
  const all = (packages: Array<{ name: string }>) => new Set(packages.map((p) => p.name));

  test("everything, when everything moves; nothing across the minor when one package stays", () => {
    const packages = [brick("a", "^0.6.0", "^0.7.0"), brick("b", "^0.6.0", "^0.7.0"), sdk];
    expect(installableSet(packages, new Map(), all(packages)).moving).toEqual(all(packages));
    const without = installableSet(packages, new Map(), new Set(["@tangebricks/a", "@tangebricks/sdk"]));
    expect([...without.moving]).toEqual([]);
    expect(without.waits.get("@tangebricks/sdk")).toEqual({
      on: "@tangebricks/b",
      kind: "neededBy",
      why: "@tangebricks/b stays at 1.0.0 and needs @tangebricks/sdk ^0.6.0",
    });
    expect(without.waits.get("@tangebricks/a")!.on).toBe("@tangebricks/sdk");
  });

  test("a brick that takes both versions still moves", () => {
    const packages = [brick("a", "^0.6.0", "^0.6.0 || ^0.7.0"), brick("b", "^0.6.0", "^0.7.0"), sdk];
    expect([...installableSet(packages, new Map(), new Set(["@tangebricks/a"])).moving]).toEqual(["@tangebricks/a"]);
  });

  test("a peer that is one of the user's own packages: the brick waits, unless it did not fit before either", () => {
    const needs = (range: string) => ({
      name: "@tangebricks/ui",
      version: "1.0.0",
      needs: [{ name: "react", range: "^18.0.0" }],
      next: { version: "1.1.0", needs: [{ name: "react", range }] },
    });
    const wanted = new Set(["@tangebricks/ui"]);
    expect(installableSet([needs("^19.0.0")], new Map([["react", "18.3.1"]]), wanted).waits.get("@tangebricks/ui")!.why).toContain("react ^19.0.0");
    const before = installableSet([needs("^19.0.0")], new Map([["react", "17.0.2"]]), wanted);
    expect([[...before.moving], before.misfits.length]).toEqual([["@tangebricks/ui"], 1]);
  });

  test("two new releases that do not fit each other are not both taken", () => {
    const set = installableSet([brick("a", "*", "^0.8.0"), sdk], new Map(), new Set(["@tangebricks/a", "@tangebricks/sdk"]));
    expect([...set.moving]).toEqual(["@tangebricks/sdk"]);
  });
});

describe("merging the generated wiring", () => {
  const base = 'import { a } from "x";\n\nlimit(1);\nroute(make({ one: 1, mailer: mail }));\n// end\n';
  const theirs = 'import { a, guard } from "x";\n\nlimit(1);\nlimit(2);\nroute(make({ one: 1, mailer: mail, guard: guard }));\n// end\n';

  test("an untouched file becomes the new one; one that has it already stays", () => {
    expect(mergeGenerated(base, theirs, base)).toMatchObject({ text: theirs, conflicts: [] });
    expect(mergeGenerated(base, theirs, theirs)).toEqual({ text: theirs, changes: [], conflicts: [] });
  });

  test("the user's lines stay, around the change and on the same line", () => {
    const ours = `// mine\n${base.replace("one: 1", "one: 99").replace("{ a }", "{ a, b }").replace("// end", "// end\nextra();")}`;
    // A new line beside the edited one is a conflict (app-upgrade-safety.node.test.ts); here it stands apart.
    const apart = theirs.replace("limit(2);\n", "").replace("limit(1);", "limit(2);\nlimit(1);");
    const merged = mergeGenerated(base, apart, ours);
    expect(merged.conflicts).toEqual([]);
    // What is shown is what is written, the user's part included.
    expect(merged.changes).toContainEqual({
      remove: ["route(make({ one: 99, mailer: mail }));"],
      add: ["route(make({ one: 99, mailer: mail, guard: guard }));"],
    });
    expect(merged.text).toBe(
      '// mine\nimport { a, b, guard } from "x";\n\nlimit(2);\nlimit(1);\nroute(make({ one: 99, mailer: mail, guard: guard }));\n// end\nextra();\n',
    );
  });

  test("a line the user rewrote is a conflict, and settled once the needed lines are there", () => {
    const ours = base.replace("route(make({ one: 1, mailer: mail }));", "route(mine());");
    const merged = mergeGenerated(base, theirs, ours);
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.text).toContain("route(mine());");
    const settled = ours.replace("route(mine());", "limit(2);\nlog();\nroute(make({ one: 1, mailer: mail, guard: guard }));");
    expect(mergeGenerated(base, theirs, settled)).toMatchObject({ conflicts: [] });
    expect(mergeGenerated(base, theirs, settled).text).toContain("log();\n");
  });

  test("an import the user laid out their own way gets the name, once", () => {
    const wrapped = base.replace('import { a } from "x";', 'import {\n  a,\n  b,\n} from "x";');
    const text = mergeGenerated(base, theirs, wrapped).text;
    expect(text).toContain('import {\n  a,\n  b,\n  guard,\n} from "x";');
    expect(mergeGenerated(base, theirs, text)).toEqual({ text, changes: [], conflicts: [] });
  });

  test("an option is not put into a function of the user's own, and is seen beside theirs, however indented", () => {
    const own = base.replace("make({", "custom({");
    expect(mergeGenerated(base, theirs, own)).toMatchObject({ conflicts: [{ remove: [expect.stringContaining("make(")] }] });
    const beside = theirs.replace("guard: guard }", "guard: guard, extra: 1 }").replace("route(", "  route(");
    expect(mergeGenerated(base, theirs, beside)).toEqual({ text: beside, changes: [], conflicts: [] });
  });

  test("Windows line ends stay", () => {
    expect(mergeGenerated(base, theirs, base.replaceAll("\n", "\r\n")).text).toBe(theirs.replaceAll("\n", "\r\n"));
  });
});

const LIMIT = { method: "GET", path: "/flags", bucket: "flags-fixture", limit: 5, windowSeconds: 60, key: "workspace" };

const PRIVACY = "src/privacy.generated.ts";

describe("what the wiring needs besides its lines", () => {
  const ids = ["multi-workspace", "feature-flags"];
  const installed = Object.fromEntries(ids.map((id) => [id, catalog.bricks[id]!]));
  const small = assemble({ project: "small", identity: "stub", bricks: ids }, catalog);
  if (!small.ok) throw new Error(small.errors.join("\n"));
  const lock = JSON.parse(small.files["project.json"]!) as ProjectLock;
  const plan = (manifest: object, own: Record<string, string>, migrations: string[] = []) =>
    planWiring({
      lock,
      entities: undefined,
      files: own,
      migrations: new Set(migrations),
      installed,
      moving: { "feature-flags": { ...installed["feature-flags"]!, manifest: { ...installed["feature-flags"]!.manifest, ...manifest } } },
    });

  test("the app's first rate limit brings the limiter's table, unless the app has it", () => {
    const limits = { rateLimits: [LIMIT] };
    expect(Object.keys(small.files).some((f) => f.includes("px_rate_limits"))).toBe(false);
    expect(plan(limits, small.files)).toMatchObject({
      ok: true,
      migrations: [{ key: "shell__px_rate_limits.sql", sql: expect.stringContaining("CREATE TABLE") }],
    });
    expect(plan(limits, small.files, ["shell__px_rate_limits.sql"])).toMatchObject({ ok: true, migrations: [] });
  });

  test("a generated file that is gone and would change is a problem, not skipped", () => {
    const { "src/privacy.generated.ts": _gone, ...rest } = small.files;
    const wired = {
      workspaceData: { tables: [...(installed["feature-flags"]!.manifest.workspaceData?.tables ?? []), { table: "flag_fixture" }] },
      privacy: { tables: { ...installed["feature-flags"]!.manifest.privacy?.tables, flag_fixture: { subject: "workspace", erase: "delete", export: false } } },
      migrations: [...installed["feature-flags"]!.manifest.migrations, "migrations/0098_f.sql"],
    };
    const files = {
      ...installed["feature-flags"]!.files,
      "migrations/0098_f.sql": "CREATE TABLE flag_fixture (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);",
    };
    const input = {
      lock,
      entities: undefined,
      migrations: new Set<string>(),
      installed,
      moving: { "feature-flags": { manifest: { ...installed["feature-flags"]!.manifest, ...wired }, files } },
    };
    expect(planWiring({ ...input, files: small.files })).toMatchObject({ ok: true });
    expect(planWiring({ ...input, files: rest })).toMatchObject({ ok: false, problems: [expect.stringContaining("src/privacy.generated.ts is missing")] });
  });

  test("an app that moves to multi-workspace 3.0.0 gets the privacy export without the invites' token (story 14.47)", () => {
    const now = installed["multi-workspace"]!;
    // As released: 2.x says nothing about the token.
    const { exportOmit, ...invites } = now.manifest.privacy!.tables.mw_invites!;
    expect(exportOmit?.map(({ column }) => column)).toEqual(["token"]);
    const privacy = { ...now.manifest.privacy, tables: { ...now.manifest.privacy!.tables, mw_invites: invites } };
    const older = { ...now, manifest: { ...now.manifest, version: "2.2.0", privacy } };
    const before = assemble({ project: "small", identity: "stub", bricks: ids }, { ...catalog, bricks: { ...catalog.bricks, "multi-workspace": older } });
    if (!before.ok) throw new Error(before.errors.join("\n"));
    expect(before.files[PRIVACY]).not.toContain("PRIVACY_EXPORT_OMITTED");
    const result = planWiring({
      lock: JSON.parse(before.files["project.json"]!) as ProjectLock,
      entities: undefined,
      files: before.files,
      migrations: new Set<string>(),
      installed: { ...installed, "multi-workspace": older },
      moving: { "multi-workspace": now },
    });
    if (!result.ok) throw new Error(result.problems.join("\n"));
    expect(result.files[PRIVACY]).toBe(small.files[PRIVACY]);
    expect(result.files[PRIVACY]).toContain("PRIVACY_EXPORT_OMITTED");
  });
});

const SDK = "@tangebricks/sdk";
const ADAPTERS = "@tangebricks/gateway-adapters";
const FLAGS = "@tangebricks/feature-flags";
const ACCEPT = ["--accept-major", "sdk", "--accept-major", "gateway-adapters"];
const first = (JSON.parse(files["package.json"]!) as typeof pkg).dependencies;
const ours = Object.keys(first).filter((name) => name.startsWith("@tangebricks/"));
const oldRange = `^${pinned(SDK)}`;
const nextMinor = bump(pinned(SDK), 1);

afterEach(() => {
  current.peers = {};
  current.manifest = {};
});

/** Every package of the app at a release for the next platform minor; `change` alters the release of one. */
function minor(change: Record<string, Partial<Release>> = {}): Record<string, Release> {
  current.peers = Object.fromEntries(ours.filter((n) => n !== SDK).map((n) => [n, { [SDK]: oldRange }]));
  return Object.fromEntries(
    ours.map((name) => [
      name,
      {
        version: name === SDK || name === ADAPTERS ? nextMinor : bump(pinned(name), 2),
        ...(name === SDK ? {} : { peers: { [SDK]: `^${nextMinor}` } }),
        ...change[name],
      },
    ]),
  );
}
/** New wiring: a /readyz field, a table in the workspace purge with its migration, and a rate limit. */
const wired: Partial<Release> = {
  migrations: { "0098_fixture_flags.sql": "CREATE TABLE IF NOT EXISTS flag_fixture (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);\n" },
  manifest: (m) => {
    m.worker = { ...(m.worker as object), readyz: { field: "flags", export: "flagReadiness" } };
    m.workspaceData = { tables: [...((m.workspaceData as { tables: unknown[] } | undefined)?.tables ?? []), { table: "flag_fixture" }] };
    const privacy = m.privacy as { tables?: object } | undefined;
    m.privacy = { ...privacy, tables: { ...privacy?.tables, flag_fixture: { subject: "workspace", erase: "delete", export: false } } };
    m.rateLimits = [LIMIT];
  },
};
const secret: Partial<Release> = { manifest: (m) => void (m.secrets = [{ name: "FIXTURE_SECRET", required: true }]) };
const deps = (dir: string) => (JSON.parse(read(dir, "package.json")) as typeof pkg).dependencies;
const versions = (releases: Record<string, Release>) => Object.fromEntries(Object.entries(releases).map(([name, r]) => [name, r.version]));

describe("an upgrade across a platform minor", () => {
  test("the dry run names the flags, and with them every package moves at once with its wiring", () => {
    const dir = app();
    const before = snapshot(dir);
    const releases = minor({ [FLAGS]: wired });
    const dry = run(dir, [], fakeRegistry(releases));
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`waits: it needs ${SDK} ^${nextMinor}, which stays at ${pinned(SDK)}`);
    expect(dry.out).toContain(`upgrade --accept-major gateway-adapters --accept-major sdk\nThen add --apply`);
    expect(dry.out).toContain(`To take ${ours.length} of the ${ours.length} moves`);
    expect(dry.out).not.toContain("Not everything can move");
    const refused = run(dir, ["--apply"], fakeRegistry(releases));
    expect([refused.code, refused.ran]).toEqual([1, []]);
    expect(snapshot(dir)).toEqual(before);

    const preview = run(dir, ACCEPT, fakeRegistry(releases));
    expect(preview.out).toContain('+ "DELETE FROM \\"flag_fixture\\" WHERE workspace_id = ?",');
    expect(snapshot(dir)).toEqual(before);
    const applied = run(dir, ["--apply", ...ACCEPT], fakeRegistry(releases));
    expect(applied.code).toBe(0);
    expect(deps(dir)).toMatchObject(versions(releases));
    const entry = read(dir, "src/index.ts");
    expect(entry).toContain("flagReadiness(envObj)");
    expect(entry).toContain('"DELETE FROM \\"flag_fixture\\" WHERE workspace_id = ?"');
    expect(entry).toContain('"bucket":"flags-fixture"');
    expect(entry).toMatch(/"name": "\d{4}_feature-flags__0098_fixture_flags\.sql"/);
    expect(applied.out).not.toContain("its rate limits changed");
    // The next run finds nothing left to do.
    expect(applied.out).not.toContain("Not applied");
  });

  test("the user's own changes to the wired file stay", () => {
    const dir = app();
    const mine = read(dir, "src/index.ts").replace("const app = new Hono();", 'const app = new Hono();\napp.get("/mine", (c) => c.text("mine"));');
    writeFileSync(join(dir, "src", "index.ts"), mine);
    expect(run(dir, ["--apply", ...ACCEPT], fakeRegistry(minor({ [FLAGS]: wired }))).code).toBe(0);
    const entry = read(dir, "src/index.ts");
    expect(entry).toContain('app.get("/mine", (c) => c.text("mine"));');
    expect(entry).toContain("flagReadiness(envObj)");
  });

  test("a brick that has to be held back stops the set before anything is written, and says what to do", () => {
    const dir = app();
    const before = snapshot(dir);
    const releases = minor({ [FLAGS]: secret });
    for (const argv of [[], ACCEPT, ["--apply"], ["--apply", ...ACCEPT]]) {
      const r = run(dir, argv, fakeRegistry(releases));
      expect(r.code).toBe(argv.includes("--apply") ? 1 : 0);
      expect(r.out).toContain("Not everything can move");
      expect(r.out).toMatch(/In the way:\n {2}@tangebricks\/feature-flags\n {4}its manifest changes secrets/);
      expect(r.out).toContain("so they wait:");
      expect(r.out).not.toContain("To take ");
      expect(r.ran).toEqual([]);
      expect(snapshot(dir)).toEqual(before);
    }
    // The way forward: that release by hand, its pin and project.json included. The upgrade then takes the rest.
    const lock = JSON.parse(read(dir, "project.json")) as { bricks: Array<{ id: string; version: string }> };
    lock.bricks.find((b) => b.id === "feature-flags")!.version = releases[FLAGS]!.version;
    writeFileSync(join(dir, "project.json"), `${JSON.stringify(lock, null, 2)}\n`);
    writeFileSync(join(dir, "package.json"), read(dir, "package.json").replace(`"${FLAGS}": "${pinned(FLAGS)}"`, `"${FLAGS}": "${releases[FLAGS]!.version}"`));
    const rest = run(dir, ["--apply", ...ACCEPT], fakeRegistry(releases));
    expect(rest.code).toBe(0);
    expect(deps(dir)).toMatchObject(versions(releases));
  });

  test("wiring the user rewrote stops it with the lines it needs, and goes on once they are there", () => {
    const dir = app();
    const generated = 'return c.json({ ok: isReady, checks, ...extra }, isReady ? 200 : 503, { "Cache-Control": "no-store" });';
    const original = read(dir, "src/index.ts");
    const compute = original.slice(original.indexOf("  const extra: Record<string, unknown> = {};"), original.indexOf(generated));
    expect(compute).toContain("emailReadiness(envObj)");
    writeFileSync(join(dir, "src", "index.ts"), original.replace(compute, "  const extra = myReadiness(envObj);\n  "));
    const releases = minor({ [FLAGS]: wired });
    const before = snapshot(dir);
    const r = run(dir, ["--apply", ...ACCEPT], fakeRegistry(releases));
    expect(r.code).toBe(1);
    expect(r.out).toContain("src/index.ts was changed where it needs this:");
    expect(r.out).toContain("+ const value: unknown = flagReadiness(envObj);");
    expect(snapshot(dir)).toEqual(before);
    writeFileSync(join(dir, "src", "index.ts"), original);
    expect(run(dir, ["--apply", ...ACCEPT], fakeRegistry(releases)).code).toBe(0);
  });

  test("a brick with new wiring moves on its own, built with another hono than the bricks beside it", () => {
    const dir = app();
    const releases = { [FLAGS]: { ...wired, version: bump(pinned(FLAGS), 1), hono: bump(pinned("hono"), 2) } };
    const r = run(dir, ["--apply"], fakeRegistry(releases));
    expect(r.code).toBe(0);
    expect(read(dir, "src/index.ts")).toContain("flagReadiness(envObj)");
    const lock = JSON.parse(read(dir, "project.json")) as { bricks: Array<{ id: string; version: string }> };
    expect(lock.bricks.find((b) => b.id === "feature-flags")!.version).toBe(releases[FLAGS]!.version);
  });

  test("a capability a brick adds is recorded; one it drops holds it back", () => {
    type Lock = { bricks: Array<{ id: string; capabilities: Record<string, string> }>; capabilities: Record<string, string> };
    const version = bump(pinned(FLAGS), 1);
    const more = app();
    const adds: Release = { version, manifest: (m) => void (m.provides = [...(m.provides as string[]), "flag-fixture"]) };
    expect(run(more, ["--apply"], fakeRegistry({ [FLAGS]: adds })).code).toBe(0);
    const lock = JSON.parse(read(more, "project.json")) as Lock;
    expect(lock.capabilities["flag-fixture"]).toBe(version);
    expect(lock.bricks.find((b) => b.id === "feature-flags")!.capabilities["flag-fixture"]).toBe(version);
    const less = app();
    const drops: Release = { version, manifest: (m) => void (m.provides = []) };
    expect(run(less, ["--apply"], fakeRegistry({ [FLAGS]: drops })).out).toContain("held back: it no longer provides");
  });

  test("a newest release still built for the old minor is named as in the way, and moves on its own", () => {
    const dir = app();
    const releases = minor({ [FLAGS]: { peers: { [SDK]: oldRange } } });
    const r = run(dir, ["--apply", ...ACCEPT], fakeRegistry(releases));
    expect(r.code).toBe(0);
    expect(deps(dir)).toEqual({ ...first, [FLAGS]: releases[FLAGS]!.version });
    expect(r.out).toContain(`the newest ${FLAGS}, ${releases[FLAGS]!.version}, needs ${SDK} ${oldRange}`);
    const dry = run(app(), ACCEPT, fakeRegistry(releases));
    expect(dry.out).toContain("In the way:");
    expect(dry.out).toContain(`no release of ${FLAGS} fits yet`);
  });

  test("MCP tools a release takes back hold it until they are off the app's list", () => {
    const KEYS = "@tangebricks/public-api-keys";
    const dir = app();
    type Tools = { tools: Array<{ name: string }> };
    const release: Release = {
      version: bump(pinned(KEYS), 2),
      manifest: (m) => {
        const worker = m.worker as { mcpAuthenticator: object };
        m.worker = { ...worker, mcpAuthenticator: { ...worker.mcpAuthenticator, keyRoles: ["member"] } };
      },
    };
    const r = run(dir, ["--apply"], fakeRegistry({ [KEYS]: release }));
    expect(r.code).toBe(1);
    const gone = /no longer offers these MCP tools: ([^.]+)\./.exec(r.out)![1]!.split(", ");
    const list = JSON.parse(read(dir, "mcp-tools.json")) as Tools;
    writeFileSync(join(dir, "mcp-tools.json"), JSON.stringify({ ...list, tools: list.tools.filter((t) => !gone.includes(t.name)) }));
    const again = run(dir, ["--apply"], fakeRegistry({ [KEYS]: release }));
    expect(again.code).toBe(0);
    expect(again.out).toContain("which the upgrade does not regenerate");
  });

  test("an exemption from permission checks for a route the app has holds a brick back; one for a new route is reported", () => {
    const AUTH = "@tangebricks/core-auth";
    type Exempt = { method: string; path: string; reason: string };
    const change = (edit: (list: Exempt[]) => Exempt[]): Release => ({
      version: bump(pinned(AUTH), 2),
      manifest: (m) => void (m.permissionExempt = edit(m.permissionExempt as Exempt[])),
    });
    const held = run(app(), [], fakeRegistry({ [AUTH]: change((list) => list.map((e, i) => (i === 0 ? { ...e, reason: `${e.reason}, changed` } : e))) }));
    expect(held.out).toContain("held back: its manifest changes permissionExempt");
    const added = run(app(), [], fakeRegistry({ [AUTH]: change((list) => [...list, { ...list[0]!, path: "/auth/fixture" }]) }));
    expect(added.out).toContain("it adds routes that need no workspace permission");
    // Story 15.12: a release that declared no routes may have had them, so they are not called new.
    const same = change((list) => [...list, { ...list[0]!, path: "/auth/fixture" }]);
    const registry = fakeRegistry({ [AUTH]: same });
    const listed = run(app(), [], {
      ...registry,
      files: (name, version) => {
        const files = registry.files(name, version);
        if (!files.ok || name !== AUTH || version !== pinned(AUTH)) return files;
        const { httpRoutes: _routes, ...manifest } = JSON.parse(files.value.get("brick.manifest.json")!.toString("utf8")) as Record<string, unknown>;
        return { ok: true, value: new Map([...files.value, ["brick.manifest.json", Buffer.from(JSON.stringify(manifest))]]) };
      },
    });
    expect(listed.out).toContain("it now lists routes that need no workspace permission");
  });

  test("only one of two breaking moves accepted: nothing crosses, and the other flag is named", () => {
    const dir = app();
    const releases = minor();
    const r = run(dir, ["--apply", "--accept-major", "sdk"], fakeRegistry(releases));
    expect(r.code).toBe(1);
    expect(r.out).toContain("--accept-major sdk --accept-major gateway-adapters");
    expect(deps(dir)).toEqual(first);
  });

  test("without the flags, a release that does not need the new minor still goes in", () => {
    const dir = app();
    const releases = minor({ [FLAGS]: { peers: { [SDK]: oldRange } } });
    const r = run(dir, ["--apply"], fakeRegistry(releases));
    expect(r.code).toBe(0);
    expect(deps(dir)).toEqual({ ...first, [FLAGS]: releases[FLAGS]!.version });
  });

  test("another package in the app that needs the old minor is named as in the way", () => {
    const dir = app();
    writeFileSync(
      join(dir, "package-lock.json"),
      JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/my-plugin": { version: "2.0.0", peerDependencies: { [SDK]: oldRange } } } }),
    );
    const r = run(dir, ["--apply", ...ACCEPT], fakeRegistry(minor()));
    expect(r.code).toBe(1);
    expect(r.out).toContain(`my-plugin stays at 2.0.0 and needs ${SDK} ${oldRange}`);
    expect(r.out).toContain("npm uninstall my-plugin");
    expect(r.ran).toEqual([]);
  });

  test("npm test is only suggested to an app that has the script", () => {
    const dir = app();
    expect(run(dir, ["--apply", ...ACCEPT], fakeRegistry(minor())).out).toContain("Next: npm test, npm run dev");
    const older = app();
    writeFileSync(
      join(older, "package.json"),
      read(older, "package.json")
        .replace(/\n {4}"test": "[^"]*",?/, "")
        .replace(/,(\n {2}\},\n {2}"dependencies")/, "$1"),
    );
    expect(run(older, ["--apply", ...ACCEPT], fakeRegistry(minor()), tools()).out).toContain("Next: npm run dev");
  });
});
