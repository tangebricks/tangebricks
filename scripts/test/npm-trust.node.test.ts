// Story 4.5: `pnpm npm:trust` (scripts/npm-trust.ts), with a fake npm. The I/O matrix's trust-helper row: without --apply
// it prints one command per package on the publish list and runs nothing; with --apply it runs them 2 s apart, then
// reads each back with `npm trust list`. It never takes a token: npm's environment has none.
import { describe, expect, test } from "vitest";
import { join } from "node:path";
import { publishList } from "../lib/publish-list.ts";
import { TRUST_PAUSE_MS, alreadyTrusted, selectPackages, setUpTrust, trustArgs, trustEnv, trustListed } from "../npm-trust.ts";
import type { NpmRunner } from "../npm-trust.ts";

const repoRoot = join(import.meta.dirname, "..", "..");
const names = publishList(repoRoot).map((p) => p.name);

function fakeNpm(options: { version?: string; loggedIn?: boolean; failTrust?: string; unlisted?: string; preTrusted?: string } = {}) {
  const calls: string[][] = [];
  const trusted = new Set<string>(options.preTrusted ? [options.preTrusted] : []);
  const npm: NpmRunner = (args) => {
    calls.push(args);
    if (args[0] === "--version") return { status: 0, out: `${options.version ?? "11.15.0"}\n` };
    if (args[0] === "whoami") return options.loggedIn === false ? { status: 1, out: "npm error code ENEEDAUTH" } : { status: 0, out: "owner\n" };
    if (args[0] === "trust" && args[1] === "github") {
      if (args[2] === options.failTrust) return { status: 1, out: "npm error 403 Forbidden" };
      if (trusted.has(args[2]!))
        return {
          status: 1,
          out: "npm error code E409\nnpm error 409 Conflict - POST https://registry.npmjs.org/-/package/x/trust - a trusted publisher configuration that a token could also match already exists",
        };
      trusted.add(args[2]!);
      return { status: 0, out: "" };
    }
    if (args[0] === "trust" && args[1] === "list") {
      const listed = trusted.has(args[2]!) && args[2] !== options.unlisted;
      return {
        status: 0,
        out: listed ? `GitHub Actions: repository tangebricks/tangebricks, workflow release.yml, environment npm-publish\n` : "no trusted publishers\n",
      };
    }
    return { status: 1, out: `unexpected npm ${args.join(" ")}` };
  };
  return { npm, calls };
}

describe("pnpm npm:trust", () => {
  test("TRUST_HELPER: without --apply it prints the 45 commands and runs nothing", async () => {
    const { npm, calls } = fakeNpm();
    const lines: string[] = [];
    const result = await setUpTrust({ packages: names, apply: false, npm, sleep: async () => {}, log: (l) => lines.push(l) });
    expect(names).toHaveLength(45);
    expect(result.commands).toHaveLength(45);
    expect(result.commands[0]).toBe(`npm trust github ${names[0]} --file release.yml --repo tangebricks/tangebricks --env npm-publish --allow-publish -y`);
    expect(lines.slice(0, 45)).toEqual(result.commands);
    expect(lines.at(-1)).toMatch(/dry run: 45 commands printed, nothing run/);
    expect(calls).toEqual([]);
  });

  test("TRUST_HELPER: --apply runs them 2 s apart, then verifies each with npm trust list", async () => {
    const { npm, calls } = fakeNpm();
    const sleeps: number[] = [];
    const result = await setUpTrust({ packages: names, apply: true, npm, sleep: async (ms) => void sleeps.push(ms), log: () => {} });
    expect(result.failed).toEqual([]);
    expect(result.trusted).toEqual(names);
    expect(sleeps).toEqual(Array(44).fill(TRUST_PAUSE_MS));
    const trustCalls = calls.filter((c) => c[1] === "github");
    expect(trustCalls).toEqual(names.map((n) => trustArgs(n)));
    expect(calls.filter((c) => c[1] === "list").map((c) => c[2])).toEqual(names);
    // every trust command comes before the first list
    expect(calls.findIndex((c) => c[1] === "list")).toBeGreaterThan(calls.findLastIndex((c) => c[1] === "github"));
  });

  test("--apply refuses npm older than 11.15.0 and an npm that is not logged in, before any trust command", async () => {
    for (const fake of [fakeNpm({ version: "11.5.1" }), fakeNpm({ loggedIn: false })]) {
      await expect(setUpTrust({ packages: names, apply: true, npm: fake.npm, sleep: async () => {}, log: () => {} })).rejects.toThrow(
        /needs npm >= 11\.15\.0|not logged in/,
      );
      expect(fake.calls.some((c) => c[0] === "trust")).toBe(false);
    }
  });

  test("a failed trust command or a package that does not list the workflow is reported, the rest still set up", async () => {
    const { npm } = fakeNpm({ failTrust: names[1], unlisted: names[2] });
    const result = await setUpTrust({ packages: names, apply: true, npm, sleep: async () => {}, log: () => {} });
    expect(result.failed.map((f) => f.name)).toEqual([names[1], names[2]]);
    expect(result.trusted).toHaveLength(43);
    expect(trustListed("repository tangebricks/tangebricks, workflow release.yml")).toBe(true);
    expect(trustListed("repository someone/else, workflow release.yml")).toBe(false);
  });

  test("a package that already has the trusted publisher (npm's 409) is checked with npm trust list, not failed", async () => {
    const { npm } = fakeNpm({ preTrusted: names[0] });
    const lines: string[] = [];
    const result = await setUpTrust({ packages: names, apply: true, npm, sleep: async () => {}, log: (l) => lines.push(l) });
    expect(result.failed).toEqual([]);
    expect(result.trusted).toEqual(names);
    expect(lines).toContain(`${names[0]}: already has a trusted publisher; checked with npm trust list`);
    // It may have expired, which npm says only on the package's page: the last line names it.
    expect(result.before).toEqual([names[0]]);
    expect(lines.at(-1)).toContain(`may have expired (then their publish fails): ${names[0]}\n`);
    expect(alreadyTrusted("npm error 403 Forbidden")).toBe(false);
  });

  test("--only sets up just the named packages (bare names get the scope); an unknown name is refused", () => {
    expect(selectPackages(names, [])).toEqual(names);
    expect(selectPackages(names, ["--apply", "--only", "sdk, @tangebricks/core-auth"])).toEqual(
      names.filter((n) => n === "@tangebricks/sdk" || n === "@tangebricks/core-auth"),
    );
    expect(() => selectPackages(names, ["--only", "sdk,not-a-brick"])).toThrow(/not on the publish list: @tangebricks\/not-a-brick/);
    expect(() => selectPackages(names, ["--only"])).toThrow(/comma-separated/);
  });

  test("never a token: npm's environment drops NODE_AUTH_TOKEN, NPM_TOKEN and npm/pnpm settings", () => {
    const env = trustEnv({
      PATH: "/bin",
      NODE_AUTH_TOKEN: "x",
      NPM_TOKEN: "y",
      npm_config_userconfig: "/tmp/npmrc",
      NPM_CONFIG__AUTH: "z",
      PNPM_HOME: "/p",
      HOME: "/h",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});
