// Story 4.31: what the upgrade command asks the registry, through npm itself so the user's .npmrc (registry, auth,
// proxy) applies: a package's `latest` dist-tag (`npm view`), and a version's files (`npm pack` into a throwaway
// folder, read with the shared tarball reader). Tests pass their own UpgradeRegistry instead.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTarball } from "./tarball.ts";
import { runNpm } from "./write.ts";

/** A registry answer, or why there is none (offline, not on the registry, ...). */
type RegistryAnswer<T> = { ok: true; value: T } | { ok: false; problem: string };

export interface UpgradeRegistry {
  /** The version the `latest` dist-tag names (never `next` or another tag). */
  latest(name: string): RegistryAnswer<string>;
  /** The files of `name@version`'s tarball, by path inside the package. */
  files(name: string, version: string): RegistryAnswer<Map<string, Buffer>>;
}

/** The last useful lines of npm's output, for a problem message. */
function tail(output: string | undefined): string {
  const lines = (output ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^npm (?:error|ERR!) (?:A complete log|Log files)/.test(l));
  return lines.slice(-3).join(" / ") || "no output";
}

/** The registry npm sees from `cwd`, with `env` (registryEnv's: the registry and cache in effect, nothing else of npm's). */
export function npmRegistry(cwd: string, env: NodeJS.ProcessEnv): UpgradeRegistry {
  return {
    latest(name) {
      const ran = runNpm("npm", ["view", name, "dist-tags.latest", "--json"], cwd, "pipe", env);
      if (ran.error || ran.status !== 0) return { ok: false, problem: `npm view ${name} failed: ${ran.error?.message ?? tail(ran.output)}` };
      let value: unknown;
      try {
        value = JSON.parse((ran.output ?? "").trim() || "null");
      } catch {
        value = (ran.output ?? "").trim();
      }
      return typeof value === "string" && value.length > 0
        ? { ok: true, value }
        : { ok: false, problem: `npm view ${name}: the registry has no latest version` };
    },
    files(name, version) {
      const folder = mkdtempSync(join(tmpdir(), "tangebricks-upgrade-"));
      try {
        // The folder is the working directory, so no path (which could hold a space) is passed on the command line; the
        // app's own .npmrc (a project registry or its auth) goes with it.
        if (existsSync(join(cwd, ".npmrc"))) copyFileSync(join(cwd, ".npmrc"), join(folder, ".npmrc"));
        const ran = runNpm("npm", ["pack", `${name}@${version}`, "--silent"], folder, "pipe", env);
        const tgz = readdirSync(folder).find((f) => f.endsWith(".tgz"));
        if (ran.error || ran.status !== 0 || !tgz)
          return { ok: false, problem: `npm pack ${name}@${version} failed: ${ran.error?.message ?? tail(ran.output)}` };
        return { ok: true, value: readTarball(readFileSync(join(folder, tgz))) };
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  };
}
