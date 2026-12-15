// Story 4.16: bakes what `tangebricks eject` needs outside the repository into dist/release/ (run by `pnpm build`, after
// tsc): index.json, the release index of this repository (first-party.ts: every published package at its version, the
// imports and settings of the files their exports reach, the lockfile's versions, the licence and the publish list), and
// presets/, a copy of the repository's preset blueprints. Generated, never written by hand, so it cannot drift from the
// packages published with it.
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_INDEX, RELEASE_PRESETS, buildReleaseIndex } from "../src/first-party.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageRoot, "..", "..");
const out = join(packageRoot, "dist", "release");

const index = buildReleaseIndex(repoRoot);
mkdirSync(join(out, RELEASE_PRESETS), { recursive: true });
writeFileSync(join(out, RELEASE_INDEX), `${JSON.stringify(index)}\n`);
const presets = readdirSync(join(repoRoot, "presets")).filter((f) => f.endsWith(".blueprint.json"));
for (const file of presets) copyFileSync(join(repoRoot, "presets", file), join(out, RELEASE_PRESETS, file));
console.log(`release index: ${index.packages.length} packages, ${presets.length} presets -> ${out}`);
