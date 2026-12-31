import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { assemble } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { catalog } from "../../assembler/catalog.generated.ts";
import { INVOICE_FLOW_BLUEPRINT } from "../../../test/support/blueprints.ts";
import { OUT_DIR, writeProject } from "../../../test/support/emitted.ts";
import { bundleWorker } from "../src/bundle.ts";

// Story 6.1: a build is bundled with the brick sources of the release its lock names. With brickSourceRoot, every
// @tangebricks/<brick> import and the catalog the deployed Workflow reads come from that source tree (another checkout of this
// repository); the bricks' own dependencies still resolve from this repository.

const root = resolve(import.meta.dirname, "..", "..", "..");
const BRICK = "credit-wallet";
const MARKER = "release-tree-marker-6-1";
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A source tree holding a copy of every brick, one of them changed, and a catalog with that brick at another version. */
function releaseTree(version: string, options: { preRename?: boolean } = {}): string {
  const tree = mkdtempSync(join(tmpdir(), "px-release-tree-"));
  dirs.push(tree);
  cpSync(join(root, "bricks"), join(tree, "bricks"), { recursive: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src) });
  const indexPath = join(tree, "bricks", BRICK, "src", "index.ts");
  // a change that survives bundling: the deployed Workflow imports the brick's whole namespace
  writeFileSync(indexPath, `${readFileSync(indexPath, "utf8")}\nexport const RELEASE_TREE_MARKER = ${JSON.stringify(MARKER)};\n`);
  // Story 6.15: a release cut before the package rename imports the first-party packages by their old @poc/* names.
  if (options.preRename)
    for (const file of readdirSync(join(tree, "bricks"), { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f))) {
      const path = join(tree, "bricks", file);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll("@tangebricks/", "@poc/"));
    }
  const released: Catalog = structuredClone(catalog);
  released.bricks[BRICK]!.manifest.version = version;
  mkdirSync(join(tree, "packages", "assembler"), { recursive: true });
  writeFileSync(
    join(tree, "packages", "assembler", "catalog.generated.ts"),
    `import type { Catalog } from "./src/schemas.ts";\n\nexport const catalog: Catalog = ${JSON.stringify(released, null, 2)};\n`,
  );
  return tree;
}

describe("bundleWorker with brickSourceRoot", () => {
  test("bundles the release tree's brick sources and catalog; without it, this repository's", { timeout: 240_000 }, async () => {
    const assembled = assemble(INVOICE_FLOW_BLUEPRINT, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("; "));
    const projectDir = join(OUT_DIR, "bundle-source-root");
    await writeProject(projectDir, assembled.files);
    const tree = releaseTree("9.8.7");

    const fromTree = await bundleWorker({ projectDir, demoHtml: "<p>demo</p>", brickSourceRoot: tree });
    const fromRepo = await bundleWorker({ projectDir, demoHtml: "<p>demo</p>", resolveRepoBricks: true });

    // the deployed Workflow's catalog is the tree's: the brick's version there, not this repository's
    expect(fromTree.code).toMatch(/version: "9\.8\.7"|"version": "9\.8\.7"/);
    expect(fromRepo.code).not.toMatch(/"?version"?: "9\.8\.7"/);
    // and the brick's code is the tree's own
    expect(fromTree.code).toContain(MARKER);
    expect(fromRepo.code).not.toContain(MARKER);
    expect(fromTree.sha256).not.toBe(fromRepo.sha256);
    // nothing but the runtime's own modules is left to import
    expect(fromTree.code).not.toMatch(/from\s*["']@tangebricks\//);
  });

  test("a release whose steps only pretended is bundled without them, so they fail NOT_CONFIGURED (story 14.50)", { timeout: 240_000 }, async () => {
    const assembled = assemble(INVOICE_FLOW_BLUEPRINT, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("; "));
    const projectDir = join(OUT_DIR, "bundle-source-root-old-steps");
    await writeProject(projectDir, assembled.files);
    const tree = releaseTree("9.8.4");
    const pretends = (name: string) => `export async function ${name}() { return { out: "pretended-by-old-release" }; }\n`;
    writeFileSync(
      join(tree, "bricks", "dynamic-entities", "src", "index.ts"),
      `export { createEntityRoutes } from "./routes.ts";\n${pretends("executeEntityCreateRecord")}`,
    );
    writeFileSync(join(tree, "bricks", "in-app-notifications", "src", "index.ts"), pretends("executeSendInAppNotification"));
    const bundle = await bundleWorker({ projectDir, demoHtml: "<p>demo</p>", brickSourceRoot: tree });
    expect(bundle.code).toContain(MARKER);
    expect(bundle.code).not.toContain("pretended-by-old-release");
  });

  test("a release tree cut before the package rename (@poc/* imports) bundles with those imports resolved", { timeout: 240_000 }, async () => {
    const assembled = assemble(INVOICE_FLOW_BLUEPRINT, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("; "));
    const projectDir = join(OUT_DIR, "bundle-source-root-pre-rename");
    await writeProject(projectDir, assembled.files);
    const tree = releaseTree("9.8.6", { preRename: true });
    expect(readFileSync(join(tree, "bricks", BRICK, "src", "index.ts"), "utf8")).toContain("@poc/");

    const fromTree = await bundleWorker({ projectDir, demoHtml: "<p>demo</p>", brickSourceRoot: tree });
    expect(fromTree.code).toContain(MARKER);
    expect(fromTree.code).not.toMatch(/from\s*["'](?:@poc|@tangebricks)\//);
  });

  test("a build assembled before the package rename (@poc/* imports) bundles in every mode, as the renamed build does", { timeout: 240_000 }, async () => {
    const assembled = assemble(INVOICE_FLOW_BLUEPRINT, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("; "));
    const preRename = Object.fromEntries(Object.entries(assembled.files).map(([p, text]) => [p, text.replaceAll("@tangebricks/", "@poc/")]));
    expect(preRename["src/index.ts"]).toMatch(/from "@poc\//);
    // one level below out/<project>/: the workers tests load every out/*/src/index.ts, and these @poc/* files are not theirs
    const oldDir = join(OUT_DIR, "pre-rename", "bundle-pre-rename-build");
    const newDir = join(OUT_DIR, "pre-rename", "bundle-renamed-build");
    await writeProject(oldDir, preRename);
    await writeProject(newDir, assembled.files);
    const tree = releaseTree("9.8.5");

    for (const mode of [{}, { resolveRepoBricks: true }, { brickSourceRoot: tree }]) {
      const old = await bundleWorker({ projectDir: oldDir, demoHtml: "<p>demo</p>", ...mode });
      const renamed = await bundleWorker({ projectDir: newDir, demoHtml: "<p>demo</p>", ...mode });
      expect(old.code, JSON.stringify(mode)).not.toMatch(/from\s*["'](?:@poc|@tangebricks)\//);
      expect(old.inputs, JSON.stringify(mode)).toBe(renamed.inputs);
      if ("brickSourceRoot" in mode) expect(old.code).toContain(MARKER);
    }
  });

  test("refuses a folder that is not a source tree of this repository", async () => {
    const empty = mkdtempSync(join(tmpdir(), "px-not-a-tree-"));
    dirs.push(empty);
    const assembled = assemble(INVOICE_FLOW_BLUEPRINT, catalog);
    if (!assembled.ok) throw new Error(assembled.errors.join("; "));
    const projectDir = join(OUT_DIR, "bundle-source-root-refused");
    await writeProject(projectDir, assembled.files);
    await expect(bundleWorker({ projectDir, demoHtml: "<p>demo</p>", brickSourceRoot: empty })).rejects.toThrow(/not a source tree/);
  });
});
