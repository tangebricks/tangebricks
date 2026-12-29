// Story 14.18: an upgrade across a platform minor. The moves are one set npm can install, or the dry run says what is in
// the way; and the wiring a brick's new release needs is merged into the app's own code.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { afterEach, describe, expect, test } from "vitest";
import { installableSet, takesVersion } from "../src/app-peers.ts";
import { mergeGenerated } from "../src/app-wiring.ts";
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
    for (const range of ranges) for (const v of versions) expect([range, v, takesVersion(range, v)]).toEqual([range, v, semver.satisfies(v, range)]);
  });

  test("what it cannot read is unknown, not refused", () => {
    for (const range of ["workspace:^", "latest", "1.0.0 - 2.0.0", "npm:other@1.0.0"]) expect(takesVersion(range, "1.5.0")).toBeUndefined();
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
    expect(without.waits.get("@tangebricks/sdk")).toEqual({ on: "@tangebricks/b", why: "@tangebricks/b stays at 1.0.0 and needs @tangebricks/sdk ^0.6.0" });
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
  const base = "import { a } from 'x';\n\nlimit(1);\nroute(make({ one: 1, mailer: mail }));\n// end\n";
  const theirs = "import { a, guard } from 'x';\n\nlimit(1);\nlimit(2);\nroute(make({ one: 1, mailer: mail, guard: guard }));\n// end\n";

  test("an untouched file becomes the new one; one that has it already stays", () => {
    expect(mergeGenerated(base, theirs, base)).toMatchObject({ text: theirs, conflicts: [] });
    expect(mergeGenerated(base, theirs, theirs)).toEqual({ text: theirs, changes: [], conflicts: [] });
  });

  test("the user's lines stay, around the change and on the same line", () => {
    const ours = `// mine\n${base.replace("one: 1", "one: 99").replace("{ a }", "{ a, b }").replace("// end", "extra();\n// end")}`;
    const merged = mergeGenerated(base, theirs, ours);
    // `b` and `guard` were both added at the same place in the import: that one is for the user.
    expect(merged.conflicts).toEqual([{ remove: ["import { a } from 'x';"], add: ["import { a, guard } from 'x';"] }]);
    expect(merged.text).toBe(
      "// mine\nimport { a, b } from 'x';\n\nlimit(1);\nlimit(2);\nroute(make({ one: 99, mailer: mail, guard: guard }));\nextra();\n// end\n",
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

  test("Windows line ends stay", () => {
    expect(mergeGenerated(base, theirs, base.replaceAll("\n", "\r\n")).text).toBe(theirs.replaceAll("\n", "\r\n"));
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
const LIMIT = { method: "GET", path: "/flags", bucket: "flags-fixture", limit: 5, windowSeconds: 60, key: "workspace" };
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
    expect(dry.out).toContain(`upgrade --apply --accept-major gateway-adapters --accept-major sdk`);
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
    // The way forward: that release by hand, its pin included. The upgrade then takes the rest.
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

  test("rate limits that meet the user's own change stay a follow-up; the brick still moves", () => {
    const dir = app();
    const entry = read(dir, "src/index.ts");
    const mount = entry.split("\n").find((l) => l.startsWith('app.route("/api", createFlagRoutes('))!;
    expect(mount).toBeDefined();
    writeFileSync(join(dir, "src", "index.ts"), entry.replace(mount, `mine();\n${mount}`));
    const release: Release = { version: bump(pinned(FLAGS), 2), manifest: (m) => void (m.rateLimits = [{ ...LIMIT }]) };
    const r = run(dir, ["--apply"], fakeRegistry({ [FLAGS]: release }));
    expect([r.code, deps(dir)[FLAGS]]).toEqual([0, release.version]);
    expect(r.out).toContain("follow-up: its rate limits changed");
    expect(read(dir, "src/index.ts")).toBe(entry.replace(mount, `mine();\n${mount}`));
  });

  test("only one of two breaking moves accepted: nothing crosses, and the other flag is named", () => {
    const dir = app();
    const releases = minor();
    const r = run(dir, ["--apply", "--accept-major", "sdk"], fakeRegistry(releases));
    expect(r.code).toBe(1);
    expect(r.out).toContain("--accept-major sdk --accept-major gateway-adapters");
    expect(deps(dir)).toEqual(first);
  });

  test("a release that does not need the new minor still goes in on its own", () => {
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
