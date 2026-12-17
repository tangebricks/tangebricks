// `pnpm --filter @tangebricks/studio-api dev` runs this first. On a fresh clone there is no apps/studio-api/.dev.vars, so
// Studio starts without its own secrets and sign-up fails (no BETTER_AUTH_SECRET). This writes .dev.vars from
// .dev.vars.example once: each `NAME=replace-with-...` line gets a fresh random value, every other line (the commented
// provider settings included) is copied as it is. An existing .dev.vars is never touched, and no value is ever printed.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STUDIO_API = resolve(fileURLToPath(new URL("../apps/studio-api", import.meta.url)));
const PLACEHOLDER = /^([A-Za-z_][A-Za-z0-9_]*)=replace-with-\S*(\r?)$/;

/** .dev.vars made from the example's text: each placeholder line gets `randomHex(32)`, every other line is kept. */
export function studioDevVarsFrom(example: string, randomHex: (bytes: number) => string): { text: string; generated: string[] } {
  const generated: string[] = [];
  const lines = example.split("\n").map((line) => {
    const match = PLACEHOLDER.exec(line);
    if (!match) return line;
    generated.push(match[1]!);
    return `${match[1]}=${randomHex(32)}${match[2]}`;
  });
  return { text: lines.join("\n"), generated };
}

export interface EnsureStudioDevVarsResult {
  /** True when this call wrote .dev.vars; false when it was already there. */
  readonly created: boolean;
  /** The names given generated values (empty when nothing was written). */
  readonly generated: string[];
}

/** Writes `<dir>/.dev.vars` from `<dir>/.dev.vars.example` unless it exists. Throws when the example is missing. */
export function ensureStudioDevVars(dir: string, opts: { randomHex?: (bytes: number) => string } = {}): EnsureStudioDevVarsResult {
  const target = join(dir, ".dev.vars");
  // An existing .dev.vars is all wrangler needs: leave it, even when the example is gone.
  if (existsSync(target)) return { created: false, generated: [] };
  const examplePath = join(dir, ".dev.vars.example");
  let example: string;
  try {
    example = readFileSync(examplePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${examplePath} is missing: it is the template .dev.vars is made from.`);
    throw error;
  }
  const { text, generated } = studioDevVarsFrom(example, opts.randomHex ?? ((bytes) => randomBytes(bytes).toString("hex")));
  try {
    // Exclusive create: a .dev.vars that appears meanwhile is never overwritten. Owner-only, as it holds secrets.
    writeFileSync(target, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return { created: false, generated: [] };
    throw error;
  }
  return { created: true, generated };
}

export function main(dir: string = STUDIO_API): number {
  try {
    const result = ensureStudioDevVars(dir);
    if (result.created) {
      console.log(`Created ${join(dir, ".dev.vars")} (git-ignored) with generated values for ${result.generated.join(", ")}.`);
    }
    return 0;
  } catch (error) {
    console.error(`studio-dev-vars: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exit(main());
