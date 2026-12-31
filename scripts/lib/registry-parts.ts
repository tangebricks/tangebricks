// Story 15.8: the app of `pnpm registry:check` that uses one part of a brick (docs/using-bricks-outside-the-monorepo.md,
// "Using part of a brick"). It is the guide's two examples from fixtures/brick-parts, each behind a small Worker entry, and
// imports bricks by sub-path only. Plain functions, so the offline tests call them too.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { wranglerConfig } from "./registry-tracer.ts";

const EXAMPLES = ["src/wallet-ledger.ts", "src/workspace-guard.ts"] as const;

/** The packages the app installs by name. */
export const PARTS_PACKAGES = ["@tangebricks/credit-wallet", "@tangebricks/multi-workspace", "@tangebricks/sdk"] as const;

const QUEUE_ENTRY = `import type { D1Database, MessageBatch } from "@cloudflare/workers-types";
import { chargeRender } from "./wallet-ledger.js";

export default {
  async queue(batch: MessageBatch<{ jobId: string }>, env: { DB: D1Database }): Promise<void> {
    for (const message of batch.messages) {
      await chargeRender(env.DB, message.body.jobId);
      message.ack();
    }
  },
};
`;

// No identity is set up here, so this Worker refuses everybody.
const GUARD_ENTRY = `import { createApp } from "./workspace-guard.js";

export default createApp(async (c) => c.json({ error: "Unauthorized" }, 401));
`;

export interface PartsBuild {
  /** The Worker entry wrangler builds. */
  entry: string;
  outdir: string;
  /** The brick whose part the entry uses. */
  brick: string;
  /** Whether the app itself uses Hono in this entry. */
  hono: boolean;
}

export const PARTS_BUILDS: readonly PartsBuild[] = [
  { entry: "src/queue.ts", outdir: "dist/queue", brick: "@tangebricks/credit-wallet", hono: false },
  { entry: "src/guard.ts", outdir: "dist/guard", brick: "@tangebricks/multi-workspace", hono: true },
];

/** The parts app's files (no .npmrc: it names the run's registry port). */
export function partsAppFiles(input: {
  repoRoot: string;
  versions: Record<string, string>;
  pins: { hono: string; typescript: string };
  wrangler: string;
  workersTypes: string;
}): Record<string, string> {
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const version = (name: string): string => {
    const found = input.versions[name];
    if (!found) throw new Error(`${name} was not published to the local registry`);
    return found;
  };
  return {
    "package.json": json({
      name: "registry-parts-app",
      version: "0.0.0",
      private: true,
      type: "module",
      dependencies: { ...Object.fromEntries(PARTS_PACKAGES.map((name) => [name, version(name)])), hono: input.pins.hono },
      devDependencies: { "@cloudflare/workers-types": input.workersTypes, typescript: input.pins.typescript, wrangler: input.wrangler },
    }),
    "tsconfig.json": json({
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023"],
        module: "ESNext",
        moduleResolution: "Bundler",
        types: ["@cloudflare/workers-types"],
        strict: true,
        noUncheckedIndexedAccess: true,
        verbatimModuleSyntax: true,
        // The parts' own .d.ts files are checked too.
        skipLibCheck: false,
        noEmit: true,
      },
      include: ["src"],
    }),
    "wrangler.jsonc": wranglerConfig({
      worker: "tangebricks-registry-parts",
      databaseName: "tangebricks-registry-parts",
      databaseId: "00000000-0000-4000-8000-000000000158",
    }),
    ...Object.fromEntries(EXAMPLES.map((path) => [path, readFileSync(join(input.repoRoot, "fixtures", "brick-parts", path), "utf8")])),
    "src/queue.ts": QUEUE_ENTRY,
    "src/guard.ts": GUARD_ENTRY,
  };
}

/** Problems with the app's own source: a brick imported by its main entry, so the app no longer shows that a sub-path is enough. */
export function wholeBrickImports(files: Record<string, string>): string[] {
  return Object.entries(files).flatMap(([path, text]) =>
    path.startsWith("src/") ? [...text.matchAll(/["'](@tangebricks\/(?!sdk["'])[a-z0-9-]+)["']/g)].map((m) => `${path} imports ${m[1]} by its main entry`) : [],
  );
}

/** Problems with one build: a route module or the main entry of the brick in it, no file of the brick at all, or Hono where the app uses none. */
export function partsBuildProblems(meta: { inputs?: Record<string, unknown> }, build: PartsBuild): string[] {
  const inputs = Object.keys(meta.inputs ?? {}).map((i) => i.split("\\").join("/"));
  const own = inputs.flatMap((i) =>
    i.includes(`node_modules/${build.brick}/`) ? [i.slice(i.indexOf(`node_modules/${build.brick}/`) + `node_modules/${build.brick}/`.length)] : [],
  );
  const problems = own.length === 0 ? [`${build.entry}: the build read nothing of ${build.brick}`] : [];
  for (const file of own)
    if (/(?:^|\/)(?:index|[a-z-]*routes)\.js$/.test(file)) problems.push(`${build.entry}: the build read ${build.brick}/${file}, which is not in the part`);
  const hono = inputs.some((i) => /(?:^|\/)node_modules\/hono\//.test(i));
  if (hono !== build.hono)
    problems.push(`${build.entry}: the build ${hono ? "reads hono, and nothing in it needs it" : "reads no hono, so this check looked at the wrong build"}`);
  return problems;
}
