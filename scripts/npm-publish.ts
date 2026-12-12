#!/usr/bin/env node
/**
 * scripts/npm-publish.ts (`pnpm release:publish`, story 4.5): publishes the publish list (scripts/lib/publish-list.ts)
 * for a release tag, in dependency order. The release workflow (.github/workflows/release.yml) runs it on the owner's tag
 * push, after `pnpm release:check`; nobody else publishes to npm.
 *
 * 1. The tag (`--tag`, else GITHUB_REF_NAME) must be a release (v0.x.y or v0.x.y-rc.N) and every release-version package
 *    (the publish list's packages under packages/) must already carry its version (`pnpm release:prepare` stamps it and
 *    the release commit holds it): otherwise nothing is packed or published.
 * 2. Every package is packed, checked and staged as `pnpm registry:check` does (registry-check.ts packAndStage).
 * 3. scripts/lib/npm-publish.ts publishPackages: every package looked up first (same version with other content fails the
 *    run: bump its version); identical ones skipped; the rest published with `npm publish --access public --tag
 *    <next|latest>` (and `--provenance` on the real registry); then all are confirmed together in the packument (with
 *    their provenance attestations) and their tarballs compared with the local files, up to a shared 20-minute
 *    deadline. The first failure stops the run; a re-run resumes.
 *
 * The registry: without `--registry`, a throwaway local Verdaccio (a rehearsal; nothing leaves this machine). With
 * `--registry https://registry.npmjs.org/` (spelled exactly so), only under GITHUB_ACTIONS=true. Any other `--registry`,
 * an existing local one included (no credential would be written for it), is refused.
 *
 * Authentication on the real registry: trusted publishing (OIDC, the workflow's `id-token: write`) with npm >= 11.5.1;
 * for the first publish, before trusted publishing can be set up, the bootstrap token in NODE_AUTH_TOKEN. The token is
 * never written anywhere: the run's npm user config names `${NODE_AUTH_TOKEN}`, which npm reads from the environment.
 *
 * Usage:
 *   pnpm release:publish -- --tag v0.6.0-rc.1                                       rehearse on a local Verdaccio
 *   pnpm release:publish -- --tag "$GITHUB_REF_NAME" --registry https://registry.npmjs.org/   (the release workflow)
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv } from "../packages/cli/src/index.ts";
import {
  NPM_REGISTRY,
  atLeast,
  PublishRefusal,
  assertPublishRegistry,
  publishPackages,
  readFolderFiles,
  releaseVersionPackages,
  releaseVersionProblems,
} from "./lib/npm-publish.ts";
import type { LocalPackage, NpmPublisher } from "./lib/npm-publish.ts";
import { publishList } from "./lib/publish-list.ts";
import { isInside } from "./lib/registry-tracer.ts";
import { NPM_CACHE_DIR, packAndStage, startRegistry } from "./registry-check.ts";
import type { LocalRegistry } from "./registry-check.ts";
import { bareVersion, parseReleaseVersion } from "./release.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** npm with trusted publishing (OIDC) and provenance from GitHub Actions. */
export const MIN_NPM_FOR_TRUSTED_PUBLISHING = "11.5.1";

/**
 * The npm user config of a publish run: the registry and, when there is one, its credential. For the real registry the
 * credential is the literal text `${NODE_AUTH_TOKEN}` (npm expands it from the environment), and only when that variable
 * is set and not empty; without it npm uses trusted publishing (OIDC).
 */
export function publishUserConfig(registry: string, kind: "local" | "npm", env: NodeJS.ProcessEnv, localToken?: string): string {
  const host = registry.replace(/^https?:/, "");
  const lines = [`registry=${registry}`, `@tangebricks:registry=${registry}`];
  if (kind === "local" && localToken) lines.push(`${host}:_authToken=${localToken}`);
  if (kind === "npm" && (env.NODE_AUTH_TOKEN ?? "") !== "") lines.push(`${host}:_authToken=\${NODE_AUTH_TOKEN}`);
  return `${lines.join("\n")}\n`;
}

/** Runs `npm <args>` in `cwd` with `env`, output captured (and echoed). */
function runNpmCaptured(args: string[], cwd: string, env: NodeJS.ProcessEnv): { status: number | null; out: string } {
  console.log(`$ npm ${args.join(" ")}   (in ${cwd})`);
  const result =
    process.platform === "win32"
      ? spawnSync(["npm", ...args].join(" "), { cwd, env, encoding: "utf8", shell: true, maxBuffer: 64 * 1024 * 1024 })
      : spawnSync("npm", args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`;
  if (out.trim()) console.log(out.trim());
  return { status: result.status, out };
}

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let release: string;
  let target: string | undefined;
  let kind: "local" | "npm" = "local";
  try {
    const tag = flag(argv, "--tag") ?? env.GITHUB_REF_NAME;
    if (!tag) throw new PublishRefusal("--tag <v0.x.y[-rc.N]> is required (or GITHUB_REF_NAME, in the release workflow)");
    release = parseReleaseVersion(tag);
    if (release !== tag) throw new PublishRefusal(`the tag is spelled ${release}, not ${tag}`);
    target = flag(argv, "--registry");
    if (target !== undefined && target !== NPM_REGISTRY)
      throw new PublishRefusal(`--registry takes only ${NPM_REGISTRY} (from the release workflow); without it, a throwaway local Verdaccio is started`);
    if (target !== undefined) kind = assertPublishRegistry(target, env);
    // The tag and the release-version packages must agree before anything is packed.
    const problems = releaseVersionProblems(releaseVersionPackages(repoRoot), bareVersion(release));
    if (problems.length > 0)
      throw new PublishRefusal(
        `tag ${release} does not match the release-version packages, so nothing was published:\n  ${problems.join("\n  ")}\n(pnpm release:prepare -- ${bareVersion(release)} stamps them; the tag must be on the release commit)`,
      );
    if (kind === "npm") {
      const version = runNpmCaptured(["--version"], repoRoot, cleanEnv(env)).out.trim().split(/\s+/).at(-1) ?? "";
      if (!atLeast(version, MIN_NPM_FOR_TRUSTED_PUBLISHING))
        throw new PublishRefusal(
          `npm ${version || "(unknown)"} is too old: publishing to ${NPM_REGISTRY} needs npm >= ${MIN_NPM_FOR_TRUSTED_PUBLISHING} (npm i -g npm@11)`,
        );
    }
  } catch (error) {
    console.error(`release:publish refused: ${(error as Error).message}`);
    return 2;
  }

  const work = realpathSync(mkdtempSync(join(tmpdir(), "px-npm-publish-")));
  let registry: LocalRegistry | undefined;
  try {
    if (isInside(work, repoRoot) || isInside(repoRoot, work)) throw new Error(`${work} must be outside the repository (${repoRoot})`);
    const packed = packAndStage(work, repoRoot, publishList(repoRoot));
    const packages: LocalPackage[] = packed.map((p) => ({ name: p.name, version: p.version, stage: p.stage, files: readFolderFiles(p.stage) }));
    let url = target;
    if (url === undefined) {
      registry = await startRegistry(join(work, "registry"));
      url = registry.url;
    }
    const userconfig = join(work, "npmrc");
    writeFileSync(userconfig, publishUserConfig(url, kind, env, registry?.token));
    // cleanEnv drops npm_* and pnpm settings; npm gets this run's user config and a throwaway cache. NODE_AUTH_TOKEN and
    // the Actions OIDC variables (ACTIONS_ID_TOKEN_REQUEST_*) pass through for the real registry.
    const npmEnv: NodeJS.ProcessEnv = { ...cleanEnv(env), npm_config_userconfig: userconfig, npm_config_cache: join(work, NPM_CACHE_DIR) };
    const npmPublish: NpmPublisher = (pkg, args) => runNpmCaptured(args, pkg.stage, npmEnv);
    const outcomes = await publishPackages({
      registry: url,
      packages,
      fetch: (u) => fetch(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(60_000) }),
      npmPublish,
      provenance: kind === "npm",
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => console.log(line),
    });
    const published = outcomes.filter((o) => o.action === "published");
    const skipped = outcomes.filter((o) => o.action === "skipped");
    console.log(
      `release:publish ${release} to ${kind === "npm" ? NPM_REGISTRY : `a local registry (${url})`}: ${published.length} published, ${skipped.length} already there and identical: ${outcomes.map((o) => `${o.name}@${o.version} (${o.distTag}, ${o.action})`).join(", ")}`,
    );
    return 0;
  } catch (error) {
    console.error(`release:publish failed: ${(error as Error).message}`);
    return 1;
  } finally {
    await registry?.stop();
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
