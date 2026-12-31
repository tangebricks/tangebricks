// `npm run account` in an app with the account screens: builds account/ into public/account/js/ with the app's own
// TypeScript. wrangler runs it before `dev` and `deploy` (build.command in wrangler.jsonc). `--check` builds nothing and
// only checks the types; it is part of `npm run typecheck`. An app without account/ is left alone: the screens can be deleted.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

/** The command: returns the exit code. */
export function main(argv: readonly string[], folder = process.cwd(), log: (line: string) => void = (l) => console.log(l)): number {
  const check = argv.length === 1 && argv[0] === "--check";
  if (argv.length > 0 && !check) {
    log("usage: npm run account [-- --check]");
    return 1;
  }
  const project = join(folder, "account", "tsconfig.json");
  const built = join(folder, "public", "account", "js");
  if (!existsSync(project)) {
    if (!check) log("account: this app has no account/ folder, so there is nothing to build");
    return 0;
  }
  let tsc: string;
  try {
    const require = createRequire(join(resolve(folder), "package.json"));
    const file = require.resolve("typescript/package.json");
    tsc = resolve(file, "..", (require(file) as { bin: { tsc: string } }).bin.tsc);
  } catch {
    log("account: TypeScript is not installed; run `npm install` first");
    return 1;
  }
  // A file taken out of account/ must not stay on the site.
  if (!check) rmSync(built, { recursive: true, force: true });
  const run = spawnSync(process.execPath, [tsc, "-p", project, ...(check ? ["--noEmit"] : [])], { cwd: folder, encoding: "utf8" });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
  if (output) log(output);
  return run.status ?? 1;
}
