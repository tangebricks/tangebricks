// Story 4.2: the publish list (scripts/lib/publish-list.ts). The repository's own list, and the CLOSURE_LEAK and
// EXPERIMENTAL_LISTED refusals on small hand-made workspaces.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { NEVER_PUBLISHED, computePublishList, publishList, publishListProblems, readBrickTiers, readWorkspace } from "../lib/publish-list.ts";
import type { BrickTier, WorkspacePackage } from "../lib/publish-list.ts";

const root = resolve(import.meta.dirname, "..", "..");

const pkg = (name: string, dir: string, dependencies: string[] = []): WorkspacePackage => ({ name: `@tangebricks/${name}`, dir, dependencies });

describe("story 4.2: the repository's publish list", () => {
  const list = publishList(root);
  const names = list.map((p) => p.name);
  const tiers = readBrickTiers(root);

  test("44 packages: every production and beta brick, the five roots and the internal packages they need", () => {
    const bricks = tiers.filter((t) => t.tier === "production" || t.tier === "beta").map((t) => `@tangebricks/${t.id}`);
    expect(bricks).toHaveLength(34);
    expect(names).toHaveLength(44);
    expect(names).toEqual(expect.arrayContaining(bricks));
    const others = names.filter((n) => !bricks.includes(n)).sort();
    expect(others).toEqual(
      ["assembler", "blueprint", "cli", "core-nodes", "create", "gateway-adapters", "mcp-server", "runtime", "sdk", "telemetry"].map(
        (n) => `@tangebricks/${n}`,
      ),
    );
  });

  test("no experimental brick, app or never-published package is listed", () => {
    for (const t of tiers.filter((t) => t.tier === "experimental")) expect(names, t.id).not.toContain(`@tangebricks/${t.id}`);
    for (const p of list) expect(p.dir.startsWith("apps/"), p.name).toBe(false);
    for (const name of NEVER_PUBLISHED) expect(names).not.toContain(name);
  });

  test("dependency order: every listed package comes after the listed packages it depends on", () => {
    const at = new Map(names.map((n, i) => [n, i]));
    for (const p of readWorkspace(root).filter((w) => at.has(w.name)))
      for (const dep of p.dependencies) expect(at.get(dep)!, `${p.name} after ${dep}`).toBeLessThan(at.get(p.name)!);
  });

  test("every listed package is set up to publish: built on pack, dist through publishConfig, the repo copy private on src", () => {
    for (const { name, dir } of list) {
      const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
        private: boolean;
        license: string;
        repository?: { url?: string; directory?: string };
        exports: Record<string, string>;
        bin?: Record<string, string>;
        files: string[];
        scripts: Record<string, string>;
        publishConfig: { access: string; types: string; exports: Record<string, { types?: string; default: string }>; bin?: Record<string, string> };
      };
      expect(manifest.private, name).toBe(true);
      expect(manifest.license, name).toBe("Apache-2.0");
      expect(manifest.repository?.directory, name).toBe(dir);
      expect(manifest.scripts.prepack, name).toBe("pnpm run build");
      expect(manifest.scripts.build, name).toContain("tsc -p tsconfig.build.json");
      expect(existsSync(join(root, dir, "tsconfig.build.json")), name).toBe(true);
      expect(manifest.publishConfig.access, name).toBe("public");
      // Story 4.4: @tangebricks/create ships dist/ only (its templates are built there), no src/.
      const shipped = name === "@tangebricks/create" ? ["dist"] : ["dist", "src"];
      expect(manifest.files, name).toEqual(expect.arrayContaining([...shipped, "README.md", "CHANGELOG.md", "LICENSE", "NOTICE"]));
      for (const file of ["README.md", "CHANGELOG.md", "LICENSE", "NOTICE"]) expect(existsSync(join(root, dir, file)), `${name} ${file}`).toBe(true);
      expect(Object.keys(manifest.publishConfig.exports).sort(), name).toEqual(Object.keys(manifest.exports).sort());
      for (const [subpath, target] of Object.entries(manifest.exports)) {
        expect(target, `${name} ${subpath}`).toMatch(/^\.\/(?!dist\/)/);
        expect(manifest.publishConfig.exports[subpath]!.default, `${name} ${subpath}`).toMatch(/^\.\/dist\/.+\.(js|json)$/);
      }
      if (manifest.bin) expect(Object.keys(manifest.publishConfig.bin ?? {}), name).toEqual(Object.keys(manifest.bin));
    }
  });

  test("no listed package imports another package's sources by relative path", () => {
    const assemble = readFileSync(join(root, "packages", "assembler", "src", "assemble.ts"), "utf8");
    const review = readFileSync(join(root, "packages", "assembler", "src", "upgrade-review.ts"), "utf8");
    for (const text of [assemble, review]) expect(text).not.toMatch(/from "\.\.\/\.\.\//);
    expect(readFileSync(join(root, "packages", "deploy", "src", "migration-lint.ts"), "utf8")).toContain('from "@tangebricks/assembler/migration-lint"');
    expect(readFileSync(join(root, "packages", "deploy", "src", "provisioner", "assets.ts"), "utf8")).toContain('from "@tangebricks/assembler/assets"');
  });
});

describe("story 4.2: the publish list's refusals", () => {
  const tiers: BrickTier[] = [
    { id: "wallet", tier: "beta" },
    { id: "auth", tier: "production" },
    { id: "lab", tier: "experimental" },
  ];
  const base = [
    pkg("sdk", "packages/sdk"),
    pkg("telemetry", "packages/telemetry", ["@tangebricks/sdk"]),
    pkg("cli", "packages/cli", ["@tangebricks/assembler"]),
    pkg("mcp-server", "packages/mcp-server", ["@tangebricks/sdk"]),
    pkg("create", "packages/create"),
    pkg("assembler", "packages/assembler", ["@tangebricks/sdk"]),
    pkg("wallet", "bricks/wallet", ["@tangebricks/sdk"]),
    pkg("auth", "bricks/auth", ["@tangebricks/sdk"]),
    pkg("lab", "bricks/lab", ["@tangebricks/sdk"]),
    pkg("deploy", "packages/deploy", ["@tangebricks/sdk"]),
    pkg("studio", "apps/studio", ["@tangebricks/sdk"]),
  ];

  test("the closure adds the internal packages a listed one needs, in dependency order", () => {
    const { packages, problems } = computePublishList(base, tiers);
    expect(problems).toEqual([]);
    expect(packages.map((p) => p.name)).toEqual(
      ["sdk", "assembler", "auth", "cli", "create", "mcp-server", "telemetry", "wallet"].map((n) => `@tangebricks/${n}`),
    );
    expect(packages.find((p) => p.name === "@tangebricks/assembler")!.reason).toBe("needed by @tangebricks/cli");
  });

  test("CLOSURE_LEAK: a listed package depending on an unlisted one fails, naming both", () => {
    const leak = base.map((p) => (p.name === "@tangebricks/wallet" ? { ...p, dependencies: [...p.dependencies, "@tangebricks/deploy"] } : p));
    expect(computePublishList(leak, tiers).problems).toEqual([
      "@tangebricks/wallet depends on @tangebricks/deploy, which is not on the publish list (an installed @tangebricks/wallet could not resolve it)",
    ]);
    const onExperimental = base.map((p) => (p.name === "@tangebricks/auth" ? { ...p, dependencies: ["@tangebricks/lab"] } : p));
    expect(computePublishList(onExperimental, tiers).problems).toEqual([
      "@tangebricks/auth depends on @tangebricks/lab, which is not on the publish list (an installed @tangebricks/auth could not resolve it)",
    ]);
  });

  test("EXPERIMENTAL_LISTED: an experimental brick, an app or a never-published package on a list fails, naming it", () => {
    const listed = ["@tangebricks/sdk", "@tangebricks/lab", "@tangebricks/studio", "@tangebricks/deploy"];
    expect(publishListProblems(listed, base, tiers)).toEqual([
      "@tangebricks/lab is experimental-tier; only production and beta bricks are published",
      "@tangebricks/studio (apps/studio) is an app; apps are never published",
      "@tangebricks/deploy is never published",
    ]);
    expect(publishListProblems(["@tangebricks/nope"], base, tiers)).toEqual(["@tangebricks/nope is listed but is not a workspace package"]);
  });

  test("a tier for a brick with no workspace package fails", () => {
    expect(computePublishList(base, [...tiers, { id: "ghost", tier: "beta" }]).problems).toEqual([
      "@tangebricks/ghost is beta-tier but bricks/ghost is not a workspace package",
    ]);
  });
});

describe("story 4.5: first-party peers count as needs", () => {
  test("readWorkspace reads a package's @tangebricks peerDependencies with its dependencies (devDependencies stay out)", () => {
    const dir = mkdtempSync(join(tmpdir(), "px-publish-list-"));
    try {
      const write = (rel: string, manifest: Record<string, unknown>) => {
        mkdirSync(join(dir, rel), { recursive: true });
        writeFileSync(join(dir, rel, "package.json"), JSON.stringify(manifest));
      };
      write("packages/sdk", { name: "@tangebricks/sdk" });
      write("packages/runtime", { name: "@tangebricks/runtime", dependencies: { "@tangebricks/sdk": "workspace:*" } });
      write("bricks/wallet", {
        name: "@tangebricks/wallet",
        dependencies: { hono: "4.13.20" },
        peerDependencies: { "@tangebricks/sdk": "workspace:^", "@tangebricks/runtime": "workspace:^", react: "^19" },
        devDependencies: { "@tangebricks/sdk": "workspace:*", "@tangebricks/harness": "workspace:*" },
      });
      expect(readWorkspace(dir).find((p) => p.name === "@tangebricks/wallet")!.dependencies).toEqual(["@tangebricks/runtime", "@tangebricks/sdk"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a package reached only as a peer stays on the list, and comes before the brick that peers it", () => {
    const tiers: BrickTier[] = [{ id: "wallet", tier: "beta" }];
    const workspace = [
      pkg("sdk", "packages/sdk"),
      pkg("telemetry", "packages/telemetry", ["@tangebricks/sdk"]),
      pkg("cli", "packages/cli"),
      pkg("mcp-server", "packages/mcp-server"),
      pkg("create", "packages/create"),
      // runtime is needed by nothing but the brick's peer
      pkg("runtime", "packages/runtime", ["@tangebricks/sdk"]),
      pkg("wallet", "bricks/wallet", ["@tangebricks/runtime", "@tangebricks/sdk"]),
    ];
    const { packages, problems } = computePublishList(workspace, tiers);
    expect(problems).toEqual([]);
    const names = packages.map((p) => p.name);
    expect(names).toContain("@tangebricks/runtime");
    expect(names.indexOf("@tangebricks/runtime")).toBeLessThan(names.indexOf("@tangebricks/wallet"));
    expect(names.indexOf("@tangebricks/sdk")).toBeLessThan(names.indexOf("@tangebricks/runtime"));
    expect(packages.find((p) => p.name === "@tangebricks/runtime")!.reason).toBe("needed by @tangebricks/wallet");
  });

  test("in this repository every brick names its first-party packages as peers (workspace:^, linked by a workspace:* devDependency)", () => {
    for (const p of readWorkspace(root).filter((w) => w.dir.startsWith("bricks/"))) {
      const manifest = JSON.parse(readFileSync(join(root, p.dir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      expect(
        Object.keys(manifest.dependencies ?? {}).filter((d) => d.startsWith("@tangebricks/")),
        p.name,
      ).toEqual([]);
      for (const [dep, spec] of Object.entries(manifest.peerDependencies ?? {}).filter(([d]) => d.startsWith("@tangebricks/"))) {
        expect(spec, `${p.name} -> ${dep}`).toBe("workspace:^");
        expect(manifest.devDependencies?.[dep], `${p.name} -> ${dep} (dev)`).toBe("workspace:*");
      }
    }
  });
});
