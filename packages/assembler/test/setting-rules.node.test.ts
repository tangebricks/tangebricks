import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ManifestSchema, assemble, buildUpgradeReview, checkBrickConfig, checkSettingsUpgrade } from "../src/index.ts";
import type { ProjectLock } from "../src/index.ts";
import { catalog } from "../catalog.generated.ts";

// Story 6.17 (and its review): a brick can refuse a combination of its own settings and of whether the app provides a
// capability (manifest `settingRules`, fail closed), and give a new setting another value for apps upgraded from an older
// version (`upgradeDefault`). core-auth uses both: `authProfile` "free" needs an email sender and refuses `passwords:
// true`; an app that ran core-auth before 2.4.0 keeps passwords ("paid"), new apps get "free".

const repoRoot = join(import.meta.dirname, "..", "..", "..");
const withAuth = (config: Record<string, unknown>, mailer: boolean) => ({
  project: "auth-profile-app",
  bricks: ["multi-workspace", { id: "core-auth", config }, ...(mailer ? ["omnichannel-outbound"] : [])],
});
const entryOf = (files: Record<string, string>) => files["src/index.ts"] ?? "";
const lockOf = (files: Record<string, string>) => JSON.parse(files["project.json"]!) as ProjectLock;
/** A lock as core-auth 2.3.0 recorded it: the brick, with only the settings that version had. */
const lock23: ProjectLock = {
  project: "auth-profile-app",
  bricks: [
    { id: "multi-workspace", version: catalog.bricks["multi-workspace"]!.manifest.version, settings: {} },
    { id: "core-auth", version: "2.3.0", settings: { sessionDuration: 86400 } },
  ],
};

describe("setting rules (story 6.17)", () => {
  test("free with an email sender assembles; the routes get the mailer and authProfile free", () => {
    const built = assemble(withAuth({}, true), catalog);
    expect(built.ok, JSON.stringify(!built.ok && built.errors)).toBe(true);
    if (built.ok) expect(entryOf(built.files)).toMatch(/createAuthRoutes\(\{[^)]*authProfile: "free"[^)]*mailer: /);
  });

  test("free with no email sender is refused, saying how to fix it; paid without one assembles", () => {
    const free = assemble(withAuth({}, false), catalog);
    expect(free.ok).toBe(false);
    if (!free.ok)
      expect(free.errors.join("\n")).toMatch(/core-auth: authProfile free .* needs an email sender: enable omnichannel-outbound .* or set authProfile paid/);
    expect(assemble(withAuth({ authProfile: "paid" }, false), catalog).ok).toBe(true);
    // A rule on a capability needs the whole app: a single brick's settings check does not apply it.
    expect(checkBrickConfig("core-auth", {}, catalog)).toEqual([]);
  });

  test("free with an explicit passwords: true is refused, at assembly and when the setting is changed", () => {
    const built = assemble(withAuth({ authProfile: "free", passwords: true }, true), catalog);
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.errors.join("\n")).toMatch(/core-auth: passwords: true needs authProfile paid/);
    expect(checkBrickConfig("core-auth", { passwords: true }, catalog)).toEqual([expect.stringContaining("needs authProfile paid")]);
    expect(checkBrickConfig("core-auth", { authProfile: "paid", passwords: true }, catalog)).toEqual([]);
  });

  test("no CPU limit is recorded or emitted for paid: Workers Paid's default already covers a password hash", () => {
    const built = assemble(withAuth({ authProfile: "paid" }, false), catalog);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect("limits" in (lockOf(built.files) as Record<string, unknown>)).toBe(false);
    expect(built.files["wrangler.jsonc"]).not.toContain("cpu_ms");
  });

  test("every preset that uses core-auth assembles to an app with a sign-in method (an email sender, or passwords)", () => {
    const presets = readdirSync(join(repoRoot, "presets")).filter((f) => f.endsWith(".blueprint.json"));
    let checked = 0;
    for (const file of presets) {
      const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", file), "utf8")) as { bricks: Array<string | { id: string }> };
      if (!blueprint.bricks.some((b) => (typeof b === "string" ? b : b.id) === "core-auth")) continue;
      const built = assemble(blueprint, catalog);
      expect(built.ok, `${file}: ${JSON.stringify(!built.ok && built.errors)}`).toBe(true);
      if (!built.ok) continue;
      const call = /createAuthRoutes\(\{([^)]*)\}\)/.exec(entryOf(built.files))?.[1] ?? "";
      expect(/mailer: /.test(call) || /authProfile: "paid"/.test(call), `${file}: ${call}`).toBe(true);
      checked += 1;
    }
    expect(checked).toBeGreaterThanOrEqual(5);
  });

  test("the manifest schema: a rule names the brick's own settings or a capability; an upgradeDefault must be accepted", () => {
    const base = {
      manifestVersion: 2,
      kind: "brick",
      id: "my-brick",
      version: "1.0.0",
      trust: "first-party",
      settings: { mode: { type: "enum", values: ["a", "b"], default: "a" } },
      worker: { package: "@tangebricks/my-brick", routes: [] },
    };
    const rule = (when: unknown[]) => ({ ...base, settingRules: [{ when, message: "mode b is refused here" }] });
    expect(ManifestSchema.safeParse(rule([{ setting: "mode", equals: "b" }])).success).toBe(true);
    expect(ManifestSchema.safeParse(rule([{ setting: "other", equals: "b" }])).success).toBe(false);
    expect(
      ManifestSchema.safeParse(
        rule([
          { setting: "mode", equals: "b" },
          { capabilityProvided: "some-capability", equals: false },
        ]),
      ).success,
    ).toBe(true);
    expect(ManifestSchema.safeParse(rule([{ capabilityProvided: "Not A Capability", equals: false }])).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, cpuLimits: [{ cpuMs: 1000 }] }).success).toBe(false);
    const withUpgrade = (upgradeDefault: unknown) => ({ ...base, settings: { mode: { type: "enum", values: ["a", "b"], default: "a", upgradeDefault } } });
    expect(ManifestSchema.safeParse(withUpgrade("b")).success).toBe(true);
    expect(ManifestSchema.safeParse(withUpgrade("c")).success).toBe(false);
    // Story 6.18: a plan hint names one of the brick's own settings and suggests a value it accepts.
    const hint = (h: Record<string, unknown>) => ({
      ...base,
      planHints: [{ setting: "mode", plan: "workers-paid", suggest: "b", message: "This account is on Workers Paid; you can set mode: b", ...h }],
    });
    expect(ManifestSchema.safeParse(hint({})).success).toBe(true);
    expect(ManifestSchema.safeParse(hint({ setting: "other" })).success).toBe(false);
    expect(ManifestSchema.safeParse(hint({ suggest: "c" })).success).toBe(false);
    expect(ManifestSchema.safeParse(hint({ plan: "enterprise" })).success).toBe(false);
    expect(ManifestSchema.safeParse(hint({ message: "<script>" })).success).toBe(false);
    expect(catalog.bricks["core-auth"]!.manifest.planHints).toEqual([
      {
        setting: "authProfile",
        plan: "workers-paid",
        suggest: "paid",
        message: "This account is on Workers Paid; you can set authProfile: paid to allow passwords",
      },
    ]);
  });
});

describe("upgradeDefault (story 6.17 review): an upgrade keeps passwords; new apps are passwordless", () => {
  test("a 2.3 lock (core-auth without authProfile) upgraded to 2.4 gets authProfile paid, without an email sender", () => {
    const built = assemble(withAuth({}, false), catalog, { previousLock: lock23, acknowledgeUpgrades: ["core-auth@3"] });
    expect(built.ok, JSON.stringify(!built.ok && built.errors)).toBe(true);
    if (!built.ok) return;
    expect(entryOf(built.files)).toContain('authProfile: "paid"');
    expect(lockOf(built.files).bricks!.find((b) => b.id === "core-auth")!.settings).toMatchObject({ authProfile: "paid" });
    // checkSettingsUpgrade (the deploy's settings check) names the value the upgraded app gets, and what new apps get.
    expect(checkSettingsUpgrade(lock23, catalog).added).toContainEqual({
      brick: "core-auth",
      setting: "authProfile",
      default: "paid",
      newAppsDefault: "free",
      since: "2.4.0",
    });

    // the next deploy compares with the lock just recorded: the value stays paid
    const again = assemble(withAuth({}, false), catalog, { previousLock: lockOf(built.files) });
    expect(again.ok && entryOf(again.files)).toContain('authProfile: "paid"');
  });

  test("a new app (no lock, or a lock without the brick) gets the default, free; a value the blueprint sets always wins", () => {
    const fresh = assemble(withAuth({}, true), catalog);
    expect(fresh.ok && entryOf(fresh.files)).toContain('authProfile: "free"');
    const added = assemble(withAuth({}, true), catalog, { previousLock: { bricks: [lock23.bricks![0]!] }, acknowledgeUpgrades: ["core-auth@3"] });
    expect(added.ok && entryOf(added.files)).toContain('authProfile: "free"');
    const chosen = assemble(withAuth({ authProfile: "free" }, true), catalog, { previousLock: lock23, acknowledgeUpgrades: ["core-auth@3"] });
    expect(chosen.ok && entryOf(chosen.files)).toContain('authProfile: "free"');
    // a lock that recorded free (a new app's) keeps free
    if (fresh.ok) {
      const next = assemble(withAuth({}, true), catalog, { previousLock: lockOf(fresh.files) });
      expect(next.ok && entryOf(next.files)).toContain('authProfile: "free"');
    }
  });

  test("the upgrade review shows the setting the upgraded app gets, and what new apps get", () => {
    const next = new Map([
      ["multi-workspace", catalog.bricks["multi-workspace"]!.manifest.version],
      ["core-auth", catalog.bricks["core-auth"]!.manifest.version],
    ]);
    const derived = buildUpgradeReview({ baseline: lock23, next, catalog, blueprintConfig: { "core-auth": {} } });
    const fromCatalog = derived.bricks.find((b) => b.id === "core-auth")!.settings.find((s) => s.setting === "authProfile");
    expect(fromCatalog).toMatchObject({ change: "added", to: "paid", newAppsDefault: "free" });
    const built = assemble(withAuth({}, false), catalog, { previousLock: lock23, acknowledgeUpgrades: ["core-auth@3"] });
    if (!built.ok) throw new Error("did not assemble");
    const nextSettings = new Map((lockOf(built.files).bricks ?? []).map((b) => [b.id, b.settings as Record<string, string | number | boolean>]));
    const fromBuild = buildUpgradeReview({ baseline: lock23, next, catalog, nextSettings }).bricks.find((b) => b.id === "core-auth")!.settings;
    expect(fromBuild.find((s) => s.setting === "authProfile")).toMatchObject({ change: "added", to: "paid", newAppsDefault: "free" });
  });
});
