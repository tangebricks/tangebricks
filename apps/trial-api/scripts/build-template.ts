// Builds the one app a trial deploys (template-assets/<id>.json): the same project `npm create @tangebricks` writes from
// this repository's preset, bundled into one module, with its migrations and its public files. `pnpm run deploy` runs it
// first, so a deployed trial backend always carries the template of its own commit.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { catalog } from "@tangebricks/assembler/catalog";
import { assetsFromProjectFiles } from "@tangebricks/assembler/assets";
import { planEject } from "@tangebricks/cli";
import { workerBuildOptions, workerResolution } from "../../../packages/deploy/src/bundle.ts";
import type { Template } from "../src/deploy-template.ts";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "..", "..");

export async function buildTemplate(id: string): Promise<Template> {
  const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", `${id}.blueprint.json`), "utf8")) as unknown;
  const plan = planEject({ blueprint, catalog, repoRoot, date: "2026-01-01", mode: "registry" });
  if (!plan.ok) throw new Error(`${id}: ${plan.errors.join("; ")}`);
  mkdirSync(join(repoRoot, "out"), { recursive: true });
  const dir = mkdtempSync(join(repoRoot, "out", "trial-template-"));
  try {
    for (const [path, text] of Object.entries(plan.files)) {
      if (!path.startsWith("src/") && !path.endsWith(".json")) continue;
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const wrangler = JSON.parse(plan.files["wrangler.jsonc"]!.replace(/^\s*\/\/.*$/gm, "")) as {
      main: string;
      compatibility_date: string;
      compatibility_flags?: string[];
      ai?: unknown;
    };
    // The app's own entry, without its Cron Trigger: a temporary account allows none.
    const out = await build({
      ...workerBuildOptions(),
      ...workerResolution({ resolveRepoBricks: true }),
      absWorkingDir: dir,
      entryPoints: [join(dir, wrangler.main)],
      write: false,
      minifyWhitespace: true,
    });
    const assets = assetsFromProjectFiles(plan.files).map((file) => ({ path: file.path, base64: Buffer.from(file.content).toString("base64") }));
    const migrations = Object.keys(plan.files)
      .filter((path) => /^migrations\/[^/]+\.sql$/.test(path))
      .sort()
      .map((path) => ({ name: path.slice("migrations/".length), sql: plan.files[path]! }));
    if (assets.length === 0 || migrations.length === 0) throw new Error(`${id}: no page or no migrations`);
    return {
      code: out.outputFiles[0]!.text,
      compatibilityDate: wrangler.compatibility_date,
      compatibilityFlags: wrangler.compatibility_flags ?? [],
      ai: wrangler.ai !== undefined,
      migrations,
      assets,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const id of ["reference-ai-saas"]) {
    const template = await buildTemplate(id);
    const text = JSON.stringify(template);
    writeFileSync(join(appRoot, "template-assets", `${id}.json`), text);
    console.log(`${id}: ${text.length} bytes, ${template.migrations.length} migrations, ${template.assets.length} files, AI ${template.ai}`);
  }
}
