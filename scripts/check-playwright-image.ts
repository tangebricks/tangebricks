#!/usr/bin/env node
/**
 * CI's browser jobs (e2e and trial-web in .github/workflows/ci.yml) take their browsers from Playwright's own container
 * image. This fails, saying what to change, unless the image was made for the installed @playwright/test: after an
 * upgrade, Playwright would otherwise find no browser, or run with an older image unnoticed. The image names its version
 * in .docker-info.
 *
 *   node scripts/check-playwright-image.ts     (inside the image, after `pnpm install`)
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** What is wrong, or null when the image (its .docker-info; null when there is none) is that of the `installed` version. */
export function playwrightImageProblem(installed: string, dockerInfo: string | null): string | null {
  const wanted = `mcr.microsoft.com/playwright:v${installed}-noble`;
  const fix =
    `Set "image:" of the e2e and trial-web jobs in .github/workflows/ci.yml to ${wanted}@<digest>; ` +
    `\`docker buildx imagetools inspect ${wanted}\` prints the digest.`;
  if (dockerInfo === null) return `This job does not run in a Playwright image. ${fix}`;
  const { driverVersion } = JSON.parse(dockerInfo) as { driverVersion?: string };
  if (driverVersion === installed) return null;
  return `The container image is for Playwright ${driverVersion ?? "(unknown)"}, but @playwright/test ${installed} is installed. ${fix}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, "..");
  const { version } = JSON.parse(readFileSync(join(root, "node_modules/@playwright/test/package.json"), "utf8")) as { version: string };
  const infoPath = "/ms-playwright/.docker-info";
  const problem = playwrightImageProblem(version, existsSync(infoPath) ? readFileSync(infoPath, "utf8") : null);
  if (problem) {
    console.error(`::error::${problem}`);
    process.exit(1);
  }
  console.log(`The container image and @playwright/test are both ${version}`);
}
