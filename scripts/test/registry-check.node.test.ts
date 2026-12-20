// Stories 4.1 and 4.2: `pnpm registry:check`, offline. The tarball, staging, pinning, install and bundle checks and the
// apps' generators run on small hand-made inputs; the live drill runs against the fake Cloudflare, with a stand-in
// wrangler that talks HTTP to the run's real proxy (so every request goes through the proxy, the guard and the ledger as
// the real one would) and a stand-in for the deployed Worker that answers from the database the Worker is bound to. What
// this does not prove: that real npm, tsc and wrangler accept the apps, and that the real deployed Worker behaves the
// same; `pnpm registry:check` (CI's registry job) and the live run settle those.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import { assemble } from "../../packages/assembler/src/index.ts";
import { catalog } from "../../packages/assembler/catalog.generated.ts";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import type { FakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { memoryStore } from "../../packages/deploy/src/provisioner/index.ts";
import type { LedgerData } from "../../packages/deploy/src/provisioner/index.ts";
import { splitStatements } from "../../packages/sdk/src/migrate.ts";
import { publishList, readBrickTiers } from "../lib/publish-list.ts";
import { runRegistryLive, runRegistryTeardown } from "../lib/registry-live.ts";
import type { RegistryLiveDeps, ToolRun } from "../lib/registry-live.ts";
import {
  TRACER_APP_SOURCE,
  TRACER_PACKAGES,
  TRACER_PACKAGE_NAMES,
  TRACER_SECRET_NAME,
  allExportsAppFiles,
  appImports,
  allExportsAppSource,
  assertLocalRegistry,
  installProblems,
  junkReason,
  lockPins,
  metafileProblems,
  firstPartyNeeds,
  productionAppFiles,
  productionBlueprint,
  productionBricks,
  publishedExports,
  readTarball,
  secretShapesIn,
  stagedManifest,
  tarballProblems,
  tracerAppFiles,
  verdaccioConfig,
  wranglerConfig,
} from "../lib/registry-tracer.ts";

const root = resolve(import.meta.dirname, "..", "..");
const TOKEN = "cfut_RegistryTracerOfflineToken41aaaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";

const roots: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A gzipped ustar tarball of `files` under package/ (what `pnpm pack` writes), with one long path as a pax record. */
function tarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 99), 0, "utf8");
    h.write("0000644\0", 100);
    h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    h.write(type, 156);
    h.write("ustar\0", 257);
    return h;
  };
  const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  for (const [path, text] of Object.entries(files)) {
    const full = `package/${path}`;
    const body = Buffer.from(text, "utf8");
    if (full.length > 99) {
      const record = `path=${full}\n`;
      let line = `${record.length + 3} ${record}`;
      line = `${record.length + String(line.length).length + 1} ${record}`;
      const pax = Buffer.from(line, "utf8");
      blocks.push(header("PaxHeader", pax.length, "x"), pad(pax));
    }
    blocks.push(header(full, body.length, "0"), pad(body));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const builtManifest = (name: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    name,
    version: "0.0.0",
    private: true,
    license: "Apache-2.0",
    repository: { type: "git", url: "git+https://github.com/tangebricks/tangebricks.git", directory: "packages/x" },
    type: "module",
    exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
    publishConfig: { access: "public" },
    files: ["dist", "src", "README.md", "CHANGELOG.md", "LICENSE", "NOTICE"],
    types: "./dist/index.d.ts",
    dependencies: { zod: "4.6.7" },
    ...extra,
  });
const builtFiles = (name: string, extra: Record<string, unknown> = {}) => ({
  "package.json": builtManifest(name, extra),
  "dist/index.js": 'export { a } from "./a.js";\n',
  "dist/a.js": "export const a = 1;\n",
  "dist/index.d.ts": 'export { a } from "./a.ts";\n',
  "src/index.ts": 'export { a } from "./a.ts";\n',
  "README.md": "# x\n",
  LICENSE: "Apache License\n",
  NOTICE: "x\n",
});
const problemsOf = (name: string, files: Record<string, string>) => tarballProblems(name, readTarball(tarball(files)));

describe("story 4.1: the packed tarballs", () => {
  test("a built tarball with a long path reads back whole and has no problems", () => {
    const long = `dist/${"x".repeat(120)}.js`;
    const files = readTarball(tarball({ ...builtFiles("@tangebricks/sdk"), [long]: "export {};\n" }));
    expect(files.get(long)?.toString("utf8")).toBe("export {};\n");
    expect(files.get("dist/index.js")?.toString("utf8")).toContain("./a.js");
    expect(tarballProblems("@tangebricks/sdk", files)).toEqual([]);
  });

  test("RAW_TS_LEAK: exports that still point at .ts fail, naming the package", () => {
    const problems = problemsOf("@tangebricks/telemetry", builtFiles("@tangebricks/telemetry", { exports: { ".": "./src/index.ts" } }));
    expect(problems).toContain('@tangebricks/telemetry: exports["."] points at TypeScript source (./src/index.ts), not built output');
  });

  test('exports["."] needs a string default pointing at dist/*.js, not only types', () => {
    const typesOnly = problemsOf("@tangebricks/sdk", builtFiles("@tangebricks/sdk", { exports: { ".": { types: "./dist/index.d.ts" } } }));
    expect(typesOnly).toContain(`@tangebricks/sdk: exports["."] is not { types, default } (the tarball's exports come from publishConfig)`);
    const notDist = problemsOf("@tangebricks/sdk", {
      ...builtFiles("@tangebricks/sdk", { exports: { ".": { types: "./dist/index.d.ts", default: "./lib/index.js" } } }),
      "lib/index.js": "",
    });
    expect(notDist).toContain('@tangebricks/sdk: exports["."].default (./lib/index.js) is not a dist/*.js or dist/*.json file');
  });

  test("MISSING_DIST: a tarball without dist/index.js fails", () => {
    const files = builtFiles("@tangebricks/credit-wallet");
    delete (files as Record<string, string>)["dist/index.js"];
    expect(problemsOf("@tangebricks/credit-wallet", files)).toContain(
      '@tangebricks/credit-wallet: exports["."].default (./dist/index.js) is not in the tarball (dist/ was not built before pack)',
    );
  });

  test("built JavaScript that imports a .ts file, a non-private manifest and a workspace: version each fail", () => {
    const files = {
      ...builtFiles("@tangebricks/sdk", { private: false, dependencies: { "@tangebricks/x": "workspace:*" } }),
      "dist/index.js": 'export { a } from "./a.ts";\n',
      "dist/b.js": 'import {\n  b,\n} from "./b.ts";\nconst c = await import("./c.ts");\n',
    };
    const problems = problemsOf("@tangebricks/sdk", files);
    expect(problems).toContain('@tangebricks/sdk: the packed package.json is not "private": true (the repository copy must stay private)');
    expect(problems).toContain("@tangebricks/sdk: a dependency still says workspace:");
    expect(problems).toContain("@tangebricks/sdk: dist/index.js imports a .ts file (the build did not rewrite its import specifiers)");
    expect(problems).toContain("@tangebricks/sdk: dist/b.js imports a .ts file (the build did not rewrite its import specifiers)");
  });

  test("generated source that writes a .ts import into a string is not an import", () => {
    const files = {
      ...builtFiles("@tangebricks/assembler"),
      "dist/a.js": `export const lines = [\n  ...(x ? [] : ['import { stubIdentity } from "./identity.stub.ts";']),\n];\nconst importLine = \`import { serveAsset } from "./ejected-assets.ts";\`;\n`,
    };
    expect(problemsOf("@tangebricks/assembler", files)).toEqual([]);
  });

  test("staging flips private and, story 4.5, drops devDependencies; nothing else", () => {
    const packed = JSON.parse(builtManifest("@tangebricks/sdk")) as Record<string, unknown>;
    const staged = stagedManifest(packed);
    expect(staged.private).toBe(false);
    expect({ ...staged, private: true }).toEqual(packed);
    expect(packed.private).toBe(true);
    const withDev = { ...packed, devDependencies: { "@tangebricks/runtime": "0.6.0", vitest: "5.1.1" } };
    expect(stagedManifest(withDev)).toEqual({ ...packed, private: false });
    expect(withDev.devDependencies).toBeDefined();
  });

  test("story 4.5: a peer dependency still on workspace: fails", () => {
    const problems = problemsOf("@tangebricks/core-auth", builtFiles("@tangebricks/core-auth", { peerDependencies: { "@tangebricks/sdk": "workspace:^" } }));
    expect(problems).toContain("@tangebricks/core-auth: a peer dependency still says workspace:");
    expect(problemsOf("@tangebricks/core-auth", builtFiles("@tangebricks/core-auth", { peerDependencies: { "@tangebricks/sdk": "^0.6.0" } }))).toEqual([]);
  });

  test("story 4.5: a packed brick's first-party peer reads ^<version>, and its staged manifest has no devDependencies", { timeout: 180_000 }, () => {
    const out = mkdtempSync(join(tmpdir(), "px-pack-peer-"));
    roots.push(out);
    const brick = join(root, "bricks", "feature-flags");
    const result =
      process.platform === "win32"
        ? spawnSync(`pnpm pack --pack-destination "${out}"`, { cwd: brick, encoding: "utf8", shell: true })
        : spawnSync("pnpm", ["pack", "--pack-destination", out], { cwd: brick, encoding: "utf8" });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const tgz = readdirSync(out).find((f) => f.endsWith(".tgz"))!;
    const files = readTarball(readFileSync(join(out, tgz)));
    const manifest = JSON.parse(files.get("package.json")!.toString("utf8")) as Record<string, Record<string, string> | undefined>;
    const sdk = (JSON.parse(readFileSync(join(root, "packages", "sdk", "package.json"), "utf8")) as { version: string }).version;
    expect(manifest.peerDependencies).toEqual({ "@tangebricks/sdk": `^${sdk}` });
    expect(Object.keys(manifest.dependencies ?? {}).filter((d) => d.startsWith("@tangebricks/"))).toEqual([]);
    expect(stagedManifest(manifest).devDependencies).toBeUndefined();
    expect(tarballProblems("@tangebricks/feature-flags", files)).toEqual([]);
  });
});

describe("story 4.2: every subpath, bin, file and field of a tarball", () => {
  const multi = (subpathTarget: unknown) => ({
    ...builtFiles("@tangebricks/runtime", {
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./expressions": subpathTarget },
    }),
    "dist/expressions.js": "export const e = 1;\n",
    "dist/expressions.d.ts": "export declare const e = 1;\n",
  });

  test("every subpath built under dist/ passes; a JSON subpath needs no types", () => {
    expect(problemsOf("@tangebricks/runtime", multi({ types: "./dist/expressions.d.ts", default: "./dist/expressions.js" }))).toEqual([]);
    const json = {
      ...builtFiles("@tangebricks/core-nodes", {
        exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./manifest": { default: "./dist/core-nodes.manifest.json" } },
      }),
      "dist/core-nodes.manifest.json": "{}",
    };
    expect(problemsOf("@tangebricks/core-nodes", json)).toEqual([]);
  });

  test("SUBPATH_RAW_TS: a non-root subpath still on .ts fails, naming the package and the subpath", () => {
    expect(problemsOf("@tangebricks/runtime", multi("./src/expressions.ts"))).toEqual([
      '@tangebricks/runtime: exports["./expressions"] points at TypeScript source (./src/expressions.ts), not built output',
    ]);
    expect(problemsOf("@tangebricks/runtime", multi({ types: "./dist/expressions.d.ts", default: "./src/expressions.ts" }))).toEqual([
      '@tangebricks/runtime: exports["./expressions"] points at TypeScript source (./src/expressions.ts), not built output',
    ]);
    expect(problemsOf("@tangebricks/runtime", multi({ default: "./dist/expressions.js" }))).toEqual([
      `@tangebricks/runtime: exports["./expressions"] is not { types, default } (the tarball's exports come from publishConfig)`,
    ]);
    expect(problemsOf("@tangebricks/runtime", multi({ types: "./dist/missing.d.ts", default: "./dist/expressions.js" }))).toEqual([
      '@tangebricks/runtime: exports["./expressions"].types (./dist/missing.d.ts) is not in the tarball',
    ]);
  });

  test('the package-level "types" must be a dist/*.d.ts file in the tarball', () => {
    expect(problemsOf("@tangebricks/sdk", builtFiles("@tangebricks/sdk", { types: "./src/index.ts" }))).toEqual([
      '@tangebricks/sdk: "types" (./src/index.ts) is not a dist/*.d.ts file',
    ]);
    expect(problemsOf("@tangebricks/sdk", builtFiles("@tangebricks/sdk", { types: "./dist/missing.d.ts" }))).toEqual([
      '@tangebricks/sdk: "types" (./dist/missing.d.ts) is not in the tarball',
    ]);
  });

  test("a bin must be built JavaScript under dist/ in the tarball", () => {
    const withBin = (bin: unknown) => ({ ...builtFiles("@tangebricks/cli", { bin }), "dist/bin.js": "#!/usr/bin/env node\n" });
    expect(problemsOf("@tangebricks/cli", withBin({ tangebricks: "./dist/bin.js" }))).toEqual([]);
    expect(problemsOf("@tangebricks/cli", withBin({ tangebricks: "./src/bin.ts" }))).toEqual([
      '@tangebricks/cli: bin "tangebricks" points at TypeScript source (./src/bin.ts), not built output',
    ]);
    expect(problemsOf("@tangebricks/cli", withBin({ tangebricks: "./dist/other.js" }))).toEqual([
      '@tangebricks/cli: bin "tangebricks" (./dist/other.js) is not in the tarball',
    ]);
  });

  test("JUNK_IN_TARBALL: test folders and files, fixtures, source maps and environment files fail, naming the file", () => {
    const files = {
      ...builtFiles("@tangebricks/sdk"),
      "test/a.test.ts": "",
      "src/fixtures/x.json": "{}",
      "src/b.spec.ts": "",
      "dist/index.js.map": "{}",
      ".env": "X=1",
      "src/.env.local": "X=1",
    };
    expect(problemsOf("@tangebricks/sdk", files)).toEqual([
      "@tangebricks/sdk: test/a.test.ts must not be in the tarball (a test folder)",
      "@tangebricks/sdk: src/fixtures/x.json must not be in the tarball (a fixtures folder)",
      "@tangebricks/sdk: src/b.spec.ts must not be in the tarball (a test file)",
      "@tangebricks/sdk: dist/index.js.map must not be in the tarball (a source map)",
      "@tangebricks/sdk: .env must not be in the tarball (an environment file)",
      "@tangebricks/sdk: src/.env.local must not be in the tarball (an environment file)",
    ]);
    expect(junkReason("dist/testing.js")).toBeUndefined();
    expect(junkReason("src/contest/x.ts")).toBeUndefined();
  });

  test("JUNK_IN_TARBALL: create's app templates may ship their test folder; other junk there still fails (story 4.26)", () => {
    expect(junkReason("dist/templates/reference-ai-saas/test/app.test.ts", "@tangebricks/create")).toBeUndefined();
    expect(junkReason("dist/templates/reference-ai-saas/test/helpers.ts", "@tangebricks/create")).toBeUndefined();
    expect(junkReason("dist/templates/reference-ai-saas/.dev.vars", "@tangebricks/create")).toBe("an environment file");
    expect(junkReason("dist/templates/reference-ai-saas/fixtures/x.json", "@tangebricks/create")).toBe("a fixtures folder");
    expect(junkReason("dist/templates/reference-ai-saas/dist/index.js.map", "@tangebricks/create")).toBe("a source map");
    // Only create's templates: create's own test folder, and another package's templates folder, still fail.
    expect(junkReason("test/a.test.ts", "@tangebricks/create")).toBe("a test folder");
    expect(junkReason("dist/templates/x/test/a.test.ts", "@tangebricks/sdk")).toBe("a test folder");
    expect(junkReason("dist/templates/x/test/a.test.ts")).toBe("a test folder");
  });

  test("JUNK_IN_TARBALL: a token-shaped string fails, naming the file and the kind, never the value", () => {
    // Built from parts so this file holds no token-shaped literal itself.
    const npm = ["npm", "_", "a".repeat(36)].join("");
    const github = ["ghp", "_", "B".repeat(36)].join("");
    const cloudflare = ["cfut", "_", "c".repeat(40)].join("");
    const key = ["-----BEGIN ", "PRIVATE KEY-----\n", "M".repeat(64)].join("");
    const files = { ...builtFiles("@tangebricks/sdk"), "dist/a.js": `const t = "${npm}";\n`, "src/b.ts": `${github}\n${cloudflare}\n`, "README.md": key };
    const problems = problemsOf("@tangebricks/sdk", files);
    expect(problems).toEqual([
      "@tangebricks/sdk: dist/a.js contains a npm token-shaped string",
      "@tangebricks/sdk: README.md contains a private key-shaped string",
      "@tangebricks/sdk: src/b.ts contains a GitHub token-shaped string",
      "@tangebricks/sdk: src/b.ts contains a Cloudflare API token-shaped string",
    ]);
    for (const p of problems) for (const secret of [npm, github, cloudflare]) expect(p).not.toContain(secret);
    // A pattern that only describes a key (the redaction rules in telemetry) is not one.
    expect(secretShapesIn("/-----BEGIN [A-Z ]*PRIVATE KEY-----/g")).toEqual([]);
  });

  test("publish metadata: access, repository, licence, files and README/LICENSE/NOTICE are required", () => {
    const files = builtFiles("@tangebricks/sdk", { publishConfig: undefined, repository: undefined, license: "MIT", files: undefined });
    delete (files as Record<string, string>)["NOTICE"];
    delete (files as Record<string, string>)["LICENSE"];
    expect(problemsOf("@tangebricks/sdk", files)).toEqual([
      '@tangebricks/sdk: publishConfig.access is not "public"',
      "@tangebricks/sdk: the packed package.json has no repository",
      "@tangebricks/sdk: the licence is MIT, not Apache-2.0",
      '@tangebricks/sdk: the packed package.json has no "files" list',
      "@tangebricks/sdk: the tarball has no LICENSE",
      "@tangebricks/sdk: the tarball has no NOTICE",
    ]);
  });

  test("the repository's own listed packages keep private: true and exports on their TypeScript sources", () => {
    for (const { name, dir } of publishList(root)) {
      const repo = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as { private: boolean; exports: Record<string, string> };
      expect(repo.private, name).toBe(true);
      for (const target of Object.values(repo.exports)) expect(target, name).not.toMatch(/dist\//);
    }
  });
});

describe("story 4.1: the local registry and the tracer app", () => {
  test("only the loopback registry is ever published to", () => {
    expect(() => assertLocalRegistry("http://127.0.0.1:4873/")).not.toThrow();
    for (const url of ["https://registry.npmjs.org/", "http://localhost:4873/", "http://127.0.0.1/", "https://127.0.0.1:4873/"])
      expect(() => assertLocalRegistry(url), url).toThrow(/refusing to publish/);
  });

  test("Verdaccio serves @tangebricks/* only from local publishes and proxies everything else to npmjs", () => {
    const config = verdaccioConfig({ storage: "C:\\tmp\\storage", htpasswd: "C:\\tmp\\htpasswd" }) as {
      storage: string;
      packages: Record<string, { proxy?: string }>;
      uplinks: Record<string, { url: string }>;
    };
    expect(config.storage).toBe("C:/tmp/storage");
    expect(Object.keys(config.packages)[0]).toBe("@tangebricks/*");
    expect(config.packages["@tangebricks/*"]!.proxy).toBeUndefined();
    expect(config.packages["**"]!.proxy).toBe("npmjs");
    expect(config.uplinks.npmjs!.url).toBe("https://registry.npmjs.org/");
  });

  test("third-party versions are pinned from the lockfile's root importer, and a missing one is a problem", () => {
    const lock = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    devDependencies:",
      "      hono:",
      "        specifier: 4.13.20",
      "        version: 4.13.20",
      "      typescript:",
      "        specifier: 5.9.3",
      "        version: 5.9.3",
      "  packages/sdk:",
      "    dependencies:",
      "      hono:",
      "        specifier: 4.1.0",
      "        version: 4.1.0",
    ].join("\n");
    expect(lockPins(lock, ["hono", "typescript"])).toEqual({ pins: { hono: "4.13.20", typescript: "5.9.3" }, problems: [] });
    expect(lockPins(lock, ["zod"]).problems).toEqual(['no exact version of "zod" at the root of pnpm-lock.yaml']);
    // the real lockfile pins everything the apps need
    expect(lockPins(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"), ["hono", "typescript", "@types/node", "@types/react", "react"]).problems).toEqual([]);
  });

  test("the app depends on the published versions and exact third-party versions only, behind a bearer secret", () => {
    const files = tracerAppFiles({
      versions: { "@tangebricks/sdk": "0.0.0", "@tangebricks/telemetry": "0.0.0", "@tangebricks/credit-wallet": "2.1.0" },
      pins: { hono: "4.13.20", typescript: "5.9.3" },
      wrangler: "4.162.0",
      workersTypes: "5.20261113.1",
    });
    const pkg = JSON.parse(files["package.json"]!) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    for (const spec of [...Object.values(pkg.dependencies), ...Object.values(pkg.devDependencies)]) expect(spec).toMatch(/^\d+\.\d+\.\d+$/);
    expect(JSON.parse(files["tsconfig.json"]!).compilerOptions).toMatchObject({ strict: true, skipLibCheck: false });
    expect(JSON.parse(files["wrangler.jsonc"]!).d1_databases[0].binding).toBe("DB");
    expect(TRACER_APP_SOURCE).toContain(`c.env.${TRACER_SECRET_NAME}`);
    expect(TRACER_APP_SOURCE).toContain('app.use("*", bearerSecret)');
  });
});

describe("story 4.2: the all-exports app and the production-bricks app", () => {
  const runtime = JSON.parse(
    builtManifest("@tangebricks/runtime", {
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./expressions": { types: "./dist/e.d.ts", default: "./dist/e.js" } },
    }),
  );
  const coreNodes = JSON.parse(
    builtManifest("@tangebricks/core-nodes", {
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./manifest": { default: "./dist/m.json" } },
    }),
  );

  test("every subpath of every package is imported (a JSON one as JSON) and kept", () => {
    const packages = [publishedExports(runtime), publishedExports(coreNodes)];
    expect(packages[1]!.subpaths).toEqual([
      { subpath: ".", json: false },
      { subpath: "./manifest", json: true },
    ]);
    const source = allExportsAppSource(packages);
    expect(source).toContain('import * as m0 from "@tangebricks/runtime";');
    expect(source).toContain('import * as m1 from "@tangebricks/runtime/expressions";');
    expect(source).toContain('import * as m2 from "@tangebricks/core-nodes";');
    expect(source).toContain('import m3 from "@tangebricks/core-nodes/manifest";');
    expect(source).toContain('"@tangebricks/core-nodes/manifest": m3,');
    const files = allExportsAppFiles({ packages, pins: { typescript: "5.9.3", "@types/node": "24.19.2", "@types/react": "19.3.0", react: "19.3.1" } });
    const pkg = JSON.parse(files["package.json"]!) as { dependencies: Record<string, string> };
    expect(pkg.dependencies).toEqual({ "@tangebricks/core-nodes": "0.0.0", "@tangebricks/runtime": "0.0.0", react: "19.3.1" });
    expect(JSON.parse(files["tsconfig.json"]!).compilerOptions).toMatchObject({ strict: true, skipLibCheck: false });
    expect(files["src/third-party.d.ts"]).toContain('declare module "bun:sqlite"');
  });

  test("the production-bricks app is the assembler's app of every production-tier brick, on the published versions", () => {
    const tiers = readBrickTiers(root);
    const ids = productionBricks(tiers);
    expect(ids).toHaveLength(11);
    const assembled = assemble(productionBlueprint(tiers), catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("\n"));
    for (const id of ids) expect(assembled.files["src/index.ts"], id).toContain(`from "@tangebricks/${id}"`);
    const versions = Object.fromEntries(publishList(root).map((p) => [p.name, "9.9.9"]));
    const { files, problems } = productionAppFiles({
      assembled: assembled.files,
      versions,
      pins: { typescript: "5.9.3" },
      wrangler: "4.162.0",
      workersTypes: "5.20261113.1",
    });
    expect(problems).toEqual([]);
    const pkg = JSON.parse(files["package.json"]!) as { dependencies: Record<string, string> };
    for (const spec of Object.values(pkg.dependencies)) expect(spec).toMatch(/^\d+\.\d+\.\d+$/);
    for (const id of ids) expect(pkg.dependencies[`@tangebricks/${id}`], id).toBe("9.9.9");
    expect(JSON.parse(files["tsconfig.json"]!).compilerOptions).toMatchObject({ strict: true });
    // A dependency with no published version is a problem, not a silent workspace: version.
    const missing = productionAppFiles({
      assembled: assembled.files,
      versions: {},
      pins: { typescript: "5.9.3" },
      wrangler: "4.162.0",
      workersTypes: "5.20261113.1",
    });
    expect(missing.problems).toContain("the assembled app depends on @tangebricks/core-auth, which is not on the publish list");
  });

  test("story 4.5: appImports lists the @tangebricks packages the app's src imports, not the peers it only pins", () => {
    const folder = mkdtempSync(join(tmpdir(), "px-app-imports-"));
    roots.push(folder);
    mkdirSync(join(folder, "src", "lib"), { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ dependencies: { "@tangebricks/credit-wallet": "2.1.0" } }));
    writeFileSync(join(folder, "src", "index.ts"), 'import { a } from "@tangebricks/core-auth";\nimport type { B } from "@tangebricks/sdk/types";\n');
    writeFileSync(join(folder, "src", "lib", "x.js"), "const m = await import('@tangebricks/gateway-adapters');\n");
    writeFileSync(join(folder, "src", "notes.md"), '"@tangebricks/ignored"\n');
    expect(appImports(folder)).toEqual(["@tangebricks/core-auth", "@tangebricks/gateway-adapters", "@tangebricks/sdk"]);
  });

  test("story 4.5: the production-bricks app pins every first-party peer, followed through peers and dependencies", () => {
    const assembled = {
      "package.json": JSON.stringify({ dependencies: { "@tangebricks/admin": "workspace:*", "@tangebricks/adapters": "workspace:*", hono: "4.13.20" } }),
    };
    const versions = {
      "@tangebricks/admin": "1.0.0",
      "@tangebricks/adapters": "0.6.0",
      "@tangebricks/runtime": "0.6.0",
      "@tangebricks/workspaces": "1.3.0",
      "@tangebricks/wallet": "2.1.0",
      "@tangebricks/sdk": "0.6.0",
    };
    const needs = firstPartyNeeds([
      { name: "@tangebricks/admin", manifest: { peerDependencies: { "@tangebricks/workspaces": "^1.3.0", "@tangebricks/sdk": "^0.6.0" } } },
      { name: "@tangebricks/workspaces", manifest: { peerDependencies: { "@tangebricks/sdk": "^0.6.0" } } },
      {
        name: "@tangebricks/adapters",
        manifest: { dependencies: { "@tangebricks/runtime": "0.6.0", zod: "4.6.7" }, peerDependencies: { "@tangebricks/wallet": "^2.1.0" } },
      },
      { name: "@tangebricks/runtime", manifest: { dependencies: { "@tangebricks/sdk": "0.6.0" } } },
      { name: "@tangebricks/wallet", manifest: { peerDependencies: { "@tangebricks/sdk": "^0.6.0", "@tangebricks/ledger": "^1.0.0" } } },
    ]);
    expect(needs["@tangebricks/adapters"]).toEqual({ deps: ["@tangebricks/runtime"], peers: ["@tangebricks/wallet"] });
    const { files, problems } = productionAppFiles({
      assembled,
      versions,
      needs,
      pins: { typescript: "5.9.3" },
      wrangler: "4.162.0",
      workersTypes: "5.20261113.1",
    });
    expect(problems).toEqual(["@tangebricks/wallet names @tangebricks/ledger as a peer, which is not on the publish list"]);
    // runtime is a normal dependency (npm installs it), not pinned by the app
    expect((JSON.parse(files["package.json"]!) as { dependencies: Record<string, string> }).dependencies).toEqual({
      "@tangebricks/adapters": "0.6.0",
      "@tangebricks/admin": "1.0.0",
      "@tangebricks/sdk": "0.6.0",
      "@tangebricks/wallet": "2.1.0",
      "@tangebricks/workspaces": "1.3.0",
      hono: "4.13.20",
    });
  });
});

describe("story 4.1: the install and bundle checks", () => {
  const published = publishList(root).map((p) => p.name);
  /** An app folder whose node_modules holds the three packages as installed copies (or as `overrides` say). */
  function appWith(overrides: Record<string, Record<string, unknown> | "link-into-repo"> = {}, extra: string[] = []) {
    const folder = scratch("registry-app-");
    for (const name of [...TRACER_PACKAGE_NAMES, ...extra]) {
      const dir = join(folder, "node_modules", ...name.split("/"));
      const override = overrides[name];
      if (override === "link-into-repo") {
        mkdirSync(join(dir, ".."), { recursive: true });
        symlinkSync(join(root, "packages", "sdk"), dir, "junction");
        continue;
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ ...JSON.parse(builtManifest(name)), private: false, ...override }));
    }
    mkdirSync(join(folder, "node_modules", "hono"), { recursive: true });
    writeFileSync(join(folder, "node_modules", "hono", "package.json"), "{}");
    return folder;
  }

  test("installed copies of the staged packages pass", () => {
    expect(installProblems(appWith(), root, published, TRACER_PACKAGE_NAMES)).toEqual([]);
  });

  test("REPO_RESOLUTION: a package resolving into the repository fails, naming the path", () => {
    const problems = installProblems(appWith({ "@tangebricks/sdk": "link-into-repo" }), root, published, TRACER_PACKAGE_NAMES);
    expect(problems.some((p) => p.startsWith("node_modules/@tangebricks/sdk resolves into the repository"))).toBe(true);
  });

  test("an installed manifest on TypeScript source, or the repo's private copy, fails", () => {
    const problems = installProblems(
      appWith({ "@tangebricks/telemetry": { exports: { ".": "./src/index.ts" }, private: true } }),
      root,
      published,
      TRACER_PACKAGE_NAMES,
    );
    expect(problems).toContain("node_modules/@tangebricks/telemetry: exports point at TypeScript source (./src/index.ts)");
    expect(problems).toContain("node_modules/@tangebricks/telemetry: the installed package.json is not the staged copy (private is true)");
  });

  test("a @tangebricks package not on the publish list, or a required one missing, fails", () => {
    const problems = installProblems(appWith({}, ["@tangebricks/deploy"]), root, published, [...TRACER_PACKAGE_NAMES, "@tangebricks/runtime"]);
    expect(problems).toEqual(["node_modules/@tangebricks/deploy: @tangebricks/deploy is not on the publish list", "@tangebricks/runtime was not installed"]);
  });

  test("the bundle must read every required @tangebricks package from node_modules/<name>/dist/, and nothing outside the app", () => {
    const folder = scratch("registry-meta-");
    const good = {
      inputs: Object.fromEntries([
        ["src/index.ts", {}],
        ["node_modules/hono/dist/index.js", {}],
        ...TRACER_PACKAGES.map((p) => [`node_modules/${p.name}/dist/index.js`, {}]),
      ]),
    };
    expect(metafileProblems(good, folder, root, TRACER_PACKAGE_NAMES)).toEqual([]);
    const leaked = { inputs: { ...good.inputs, "node_modules/@tangebricks/sdk/src/index.ts": {} } };
    expect(metafileProblems(leaked, folder, root, TRACER_PACKAGE_NAMES)).toEqual([
      "the build read node_modules/@tangebricks/sdk/src/index.ts, not a dist/*.js or dist/*.json file",
    ]);
    const outside = { inputs: { ...good.inputs, "../../elsewhere/x.js": {} } };
    expect(metafileProblems(outside, folder, root, TRACER_PACKAGE_NAMES)).toEqual(["the build read ../../elsewhere/x.js, outside the app folder"]);
    const missing = { inputs: { "src/index.ts": {}, "node_modules/@tangebricks/sdk/dist/index.js": {} } };
    expect(metafileProblems(missing, folder, root, TRACER_PACKAGE_NAMES)).toEqual([
      "the build read nothing of @tangebricks/telemetry's dist/",
      "the build read nothing of @tangebricks/credit-wallet's dist/",
    ]);
  });
});

// ---- the live drill, offline

interface World {
  fake: FakeCloudflare;
  store: ReturnType<typeof memoryStore>;
  deps: RegistryLiveDeps;
  lines: string[];
  /** The ledger as it stood when each create reached Cloudflare. */
  atCreate: Array<{ what: string; ledger: LedgerData | null }>;
  ran: string[][];
}

function world(options: { workerBroken?: boolean } = {}): World {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
  const store = memoryStore();
  const work = scratch("registry-live-");
  const folder = join(work, "app");
  mkdirSync(join(folder, "migrations"), { recursive: true });
  for (const name of readdirSync(join(root, "bricks", "credit-wallet", "migrations")))
    writeFileSync(join(folder, "migrations", name), readFileSync(join(root, "bricks", "credit-wallet", "migrations", name)));
  writeFileSync(join(folder, "wrangler.jsonc"), wranglerConfig({ worker: "tangebricks-registry-tracer", databaseName: "x", databaseId: "y" }));
  const atCreate: World["atCreate"] = [];
  const ran: string[][] = [];
  const lines: string[] = [];
  const config = () =>
    JSON.parse(readFileSync(join(folder, "wrangler.jsonc"), "utf8")) as {
      name: string;
      compatibility_date: string;
      d1_databases: Array<{ database_name: string; database_id: string }>;
    };

  /** Stands in for wrangler: the same API calls, sent over HTTP to the run's proxy with the proxy token. */
  const wrangler = async (args: string[], env: Record<string, string>): Promise<ToolRun> => {
    ran.push(args);
    const api = async (method: string, path: string, body?: RequestInit["body"], headers: Record<string, string> = {}) => {
      const res = await fetch(`${env.CLOUDFLARE_API_BASE_URL}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}${path}`, {
        method,
        headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, ...headers },
        ...(body !== undefined ? { body } : {}),
      });
      return (await res.json()) as { success: boolean; result: unknown; errors?: Array<{ message: string }> };
    };
    const json = { "content-type": "application/json" };
    if (args[0] === "d1" && args[1] === "create") {
      const res = await api("POST", "/d1/database", JSON.stringify({ name: args[2] }), json);
      return res.success ? { status: 0, out: `Created ${args[2]}` } : { status: 1, out: res.errors?.[0]?.message ?? "failed" };
    }
    const db = config().d1_databases[0]!;
    if (args[0] === "d1" && args[1] === "migrations" && args[2] === "apply") {
      const files = readdirSync(join(folder, "migrations")).sort();
      const batch = files.flatMap((f) => splitStatements(readFileSync(join(folder, "migrations", f), "utf8")).map((sql) => ({ sql })));
      const res = await api("POST", `/d1/database/${db.database_id}/query`, JSON.stringify({ batch }), json);
      return res.success ? { status: 0, out: `applied ${files.length}` } : { status: 1, out: res.errors?.[0]?.message ?? "failed" };
    }
    if (args[0] === "d1" && args[1] === "migrations" && args[2] === "list") return { status: 0, out: "✅ No migrations to apply!" };
    if (args[0] === "deploy") {
      const secrets = JSON.parse(readFileSync(args[args.indexOf("--secrets-file") + 1]!, "utf8")) as Record<string, string>;
      const name = config().name;
      const form = new FormData();
      form.set(
        "metadata",
        JSON.stringify({
          main_module: "index.js",
          compatibility_date: config().compatibility_date,
          bindings: [{ name: "DB", type: "d1", id: db.database_id }, ...Object.entries(secrets).map(([k, v]) => ({ name: k, type: "secret_text", text: v }))],
        }),
      );
      form.set("index.js", new Blob(["export default { fetch() { return new Response('tracer'); } };"], { type: "application/javascript+module" }), "index.js");
      const put = await api("PUT", `/workers/scripts/${name}`, form);
      if (!put.success) return { status: 1, out: `upload failed: ${put.errors?.[0]?.message}` };
      const sub = await api("POST", `/workers/scripts/${name}/subdomain`, JSON.stringify({ enabled: true }), json);
      return sub.success ? { status: 0, out: `Uploaded ${name}\n  https://${name}.fake-subdomain.workers.dev\n` } : { status: 1, out: "subdomain failed" };
    }
    return { status: 1, out: `the stand-in wrangler does not know ${args.join(" ")}` };
  };

  /** Stands in for the deployed tracer: its bearer check against the secret it was given, its balance from its own D1. */
  const workerFetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const script = url.hostname.split(".")[0]!;
    const meta = fake.metadataOf(script) as { bindings?: Array<{ type: string; id?: string }> } | undefined;
    const dbId = meta?.bindings?.find((b) => b.type === "d1")?.id;
    const dbName = fake.state().databases.find((d) => d.uuid === dbId)?.name;
    if (!dbName) return new Response("no such Worker", { status: 404 });
    const expected = fake.secretOf(script, TRACER_SECRET_NAME) ?? "";
    if (expected.length < 32 || request.headers.get("authorization") !== `Bearer ${expected}`) return Response.json({ error: "Unauthorized" }, { status: 401 });
    if (options.workerBroken) return Response.json({ error: "Failed to fetch wallet balance" }, { status: 500 });
    if (url.pathname === "/v1/tracer") return Response.json({ sdk: 1.5, telemetry: "[REDACTED:bearer]", placeholder: "[REDACTED]" });
    fake.exec(dbName, "INSERT OR IGNORE INTO credit_wallets (workspace_id, balance_milli) VALUES ('registry-tracer', 0)");
    const milli = Number(fake.rows(dbName, "SELECT balance_milli FROM credit_wallets WHERE workspace_id = 'registry-tracer'")[0]!.balance_milli);
    return Response.json({ currentBalance: milli / 1000, currentBalanceMilli: milli });
  };

  const cloudflareFetch = async (request: Request) => {
    const path = new URL(request.url).pathname;
    if ((request.method === "POST" && path.endsWith("/d1/database")) || (request.method === "PUT" && /\/workers\/scripts\/[^/]+$/.test(path)))
      atCreate.push({ what: `${request.method} ${path.replace(ACCOUNT, "{account}")}`, ledger: store.snapshot() });
    return fake.fetch(request);
  };

  const deps: RegistryLiveDeps = {
    credentials: { token: TOKEN, accountId: ACCOUNT },
    cloudflareFetch,
    workerFetch,
    ledgerStore: store,
    folder,
    wrangler,
    randomHex: (bytes) => randomBytes(bytes).toString("hex"),
    sleep: async () => {},
    pollTimeoutMs: 50,
    pollIntervalMs: 1,
    log: (line) => lines.push(line),
  };
  return { fake, store, deps, lines, atCreate, ran };
}

describe("story 4.1: --live against the fake Cloudflare", () => {
  test("LIVE_OK and LIVE_NO_SECRET: 401 without the secret, 200 and a zero balance with it; teardown leaves nothing", async () => {
    const w = world();
    const result = await runRegistryLive(w.deps);
    expect(result.stoppedBecause).toBeUndefined();
    expect(result.completed).toBe(true);
    expect(result.checks).toMatchObject({ noSecret: 401, wrongSecret: 401, withSecret: { status: 200, currentBalance: 0, currentBalanceMilli: 0 } });
    expect(result.names.worker).toMatch(/^px-tangebricks-test-[0-9a-f]{8}-registry$/);
    expect(result.names.database).toBe(`${result.names.worker}-db`);
    expect(w.ran.map((a) => a.slice(0, 3).join(" "))).toEqual([
      "d1 create " + result.names.database,
      "d1 migrations apply",
      "d1 migrations list",
      "deploy --secrets-file " + w.ran[3]![2],
    ]);
    // torn down: nothing of the run is left in the account
    expect(w.fake.state().databases).toEqual([]);
    expect(w.fake.state().scripts).toEqual([]);
    expect(result.teardown.leftBehind).toEqual([]);
    expect(result.teardown.removed.sort()).toEqual([`d1_database ${result.names.database}`, `worker_script ${result.names.worker}`]);
    expect(result.proxy.refusals).toEqual([]);
    // the secret and the token never reach the log or the result's recorded parts
    const recorded = JSON.stringify({ lines: w.lines, checks: result.checks, calls: result.calls, teardown: result.teardown });
    for (const value of [result.secrets.tracerSecret!, TOKEN, ACCOUNT, result.secrets.proxyToken!]) expect(recorded).not.toContain(value);
    // the secrets file was removed
    expect(readdirSync(join(w.deps.folder, ".."))).not.toContain("tracer-secrets.json");
  });

  test("every create is in the ledger before Cloudflare sees it", async () => {
    const w = world();
    const result = await runRegistryLive(w.deps);
    expect(result.completed).toBe(true);
    expect(w.atCreate.map((c) => c.what)).toEqual([
      "POST /client/v4/accounts/{account}/d1/database",
      `PUT /client/v4/accounts/{account}/workers/scripts/${result.names.worker}`,
    ]);
    expect(w.atCreate[0]!.ledger!.entries).toEqual([expect.objectContaining({ kind: "d1_database", name: result.names.database, status: "creating" })]);
    expect(w.atCreate[1]!.ledger!.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "worker_script", name: result.names.worker, status: "creating" })]),
    );
    expect(w.store.snapshot()!.entries.every((e) => e.status === "removed")).toBe(true);
  });

  test("a failed check still tears everything down, and the run fails", async () => {
    const w = world({ workerBroken: true });
    const result = await runRegistryLive(w.deps);
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toMatch(/with the secret answers 200 with a zero balance failed/);
    expect(w.fake.state().databases).toEqual([]);
    expect(w.fake.state().scripts).toEqual([]);
    expect(result.teardown.leftBehind).toEqual([]);
  });

  test("LIVE_LEFTOVER: a resource teardown could not remove fails the run and is listed", async () => {
    const w = world();
    w.fake.fail({ when: (method, path) => method === "DELETE" && /\/workers\/scripts\//.test(path), respond: { status: 500 } });
    const result = await runRegistryLive(w.deps);
    expect(result.completed).toBe(false);
    expect(result.teardown.leftBehind.join("\n")).toMatch(/teardown failed/);
    expect(result.stoppedBecause).toMatch(/teardown left:/);
  });

  test("a wrangler write outside this run's prefix is refused by the guard and nothing is created", async () => {
    const w = world();
    const real = w.deps.wrangler;
    w.deps.wrangler = (args, env) => real(args[0] === "d1" && args[1] === "create" ? ["d1", "create", "someone-elses-db"] : args, env);
    const result = await runRegistryLive(w.deps);
    expect(result.completed).toBe(false);
    expect(result.stoppedBecause).toMatch(/creating the D1 database with wrangler failed/);
    expect(w.fake.state().databases).toEqual([]);
    expect(result.proxy.refusals.join("\n")).toMatch(/does not carry/);
  });

  test("a ledger that still lists a live resource is refused before anything is sent", async () => {
    const w = world();
    w.store.write({ suffix: "0123abcd", entries: [{ kind: "d1_database", name: "px-tangebricks-test-0123abcd-registry-db", status: "created", at: "x" }] });
    await expect(runRegistryLive(w.deps)).rejects.toThrow(/not yet removed/);
    expect(w.fake.requests).toEqual([]);
  });

  test("--teardown: what an interrupted run left is removed; a resource it cannot remove is listed as left behind", async () => {
    const w = world();
    const suffix = "0123abcd";
    const db = `px-tangebricks-test-${suffix}-registry-db`;
    const worker = `px-tangebricks-test-${suffix}-registry`;
    const dbId = w.fake.seedDatabase(db);
    w.fake.seedScript(worker);
    w.store.write({
      suffix,
      entries: [
        { kind: "d1_database", name: db, id: dbId, status: "created", at: "x" },
        { kind: "worker_script", name: worker, status: "created", at: "x" },
      ],
    });
    w.fake.fail({ when: (method, path) => method === "DELETE" && /\/workers\/scripts\//.test(path), respond: { status: 500 } });
    const failed = await runRegistryTeardown(w.deps);
    expect(failed.leftBehind.join("\n")).toMatch(/teardown failed: .*run again with --teardown/);
    expect(failed.leftBehind.join("\n")).not.toContain(TOKEN);
    w.fake.clearFaults();
    const done = await runRegistryTeardown(w.deps);
    expect(done.leftBehind).toEqual([]);
    expect(done.removed).toContain(`worker_script ${worker}`);
    expect(w.fake.state().scripts).toEqual([]);
  });

  test("--teardown: a resource of this run that the ledger does not list is reported as left behind", async () => {
    const w = world();
    const suffix = "0123abcd";
    w.store.write({ suffix, entries: [] });
    w.fake.seedDatabase(`px-tangebricks-test-${suffix}-registry-db`);
    w.fake.seedDatabase("px-tangebricks-test-99999999-other");
    const result = await runRegistryTeardown(w.deps);
    expect(result.leftBehind).toEqual([`d1_database px-tangebricks-test-${suffix}-registry-db`]);
  });
});
