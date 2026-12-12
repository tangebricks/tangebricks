#!/usr/bin/env node
/**
 * scripts/vapid-keys.ts (story 12.3): makes a VAPID key pair for Studio's push and writes it to a folder OUTSIDE the
 * repository, never to the terminal (only the public key is printed).
 *
 *   node scripts/vapid-keys.ts --state-dir <outside the repo>
 *
 * Writes two files, each created fresh (never over an existing file or through a link left in its place):
 *   <state-dir>/vapid-private-key.txt  the private key alone, the only copy, for `wrangler secret put VAPID_PRIVATE_KEY`
 *                                      run from apps/studio-api; delete it (or the folder) once the secret is set.
 *   <state-dir>/vapid.json             { publicKey, keyId, createdAt }: no private key, safe to keep.
 * A temporary test deploy makes a fresh pair into its run's state folder and discards it at teardown; the hosted Studio's
 * real pair is made by the owner (docs/push-vapid-keys.md).
 *
 * Refuses (exit 2): a folder inside this repository, inside any git checkout (an ancestor holds a `.git` directory, or a
 * `.git` file as in a worktree) or inside another copy of this repository (an ancestor's package.json has its name), all
 * judged after resolving links through the nearest existing ancestor; a path through a link that can't be resolved; and a
 * folder that already holds a pair (a new pair is a rotation: use a new folder).
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { generateVapidPair } from "./lib/vapid-pair.ts";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** True when something (a file, a folder, or a link, even a dangling one) is at `p`. */
function present(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * `p` with every link resolved: the real path of its nearest existing ancestor, with the parts that don't exist yet put
 * back. A path that doesn't exist yet can still lead through a link (`<outside>\link\keys`, where `link` is a junction to
 * the repository), so resolving only an existing target is not enough. Throws when a link on the way can't be resolved
 * (a dangling link).
 */
export function resolveThroughLinks(p: string): string {
  let existing = resolve(p);
  const missing: string[] = [];
  while (!present(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync.native(existing), ...missing);
}

const comparable = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

/** True when `child` is `parent` or inside it. Both are resolved paths; Windows paths are compared case-insensitively. */
export function within(child: string, parent: string): boolean {
  const rel = relative(comparable(parent), comparable(child));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function packageName(dir: string): string | null {
  try {
    const name = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }).name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

/** Why `dir` must not hold a private key, or null when it may. */
export function refusal(dir: string, repo = REPO): string | null {
  let target: string;
  let ownRepo: string;
  try {
    target = resolveThroughLinks(dir);
    ownRepo = resolveThroughLinks(repo);
  } catch {
    return "the state folder's path goes through a link that can't be resolved";
  }
  if (within(target, ownRepo)) return "the state folder is inside the repository";
  const ownName = packageName(ownRepo);
  for (let at = target; ; at = dirname(at)) {
    if (present(join(at, ".git"))) return `the state folder is inside a git checkout (${at})`;
    if (ownName !== null && packageName(at) === ownName) return `the state folder is inside another copy of the repository (${at})`;
    if (dirname(at) === at) return null;
  }
}

/** The key id Studio derives from a public key (push/vapid-config.ts): the first 16 hex characters of its sha256. */
export function vapidKeyId(publicKey: string): string {
  return createHash("sha256").update(publicKey, "utf8").digest("hex").slice(0, 16);
}

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf("--state-dir");
  const dir = at >= 0 ? argv[at + 1] : undefined;
  if (!dir) {
    console.error("usage: node scripts/vapid-keys.ts --state-dir <a folder outside the repository>");
    return 2;
  }
  const why = refusal(dir);
  if (why) {
    console.error(`refused: ${why}; a private key must never be written there`);
    return 2;
  }
  const target = resolveThroughLinks(dir);
  const json = join(target, "vapid.json");
  const privateFile = join(target, "vapid-private-key.txt");
  if (present(json) || present(privateFile)) {
    console.error(`refused: ${target} already holds a VAPID pair (a new pair is a rotation: use a new folder)`);
    return 2;
  }
  mkdirSync(target, { recursive: true });
  const pair = await generateVapidPair();
  // "wx": created fresh, so a file or a dangling link put in its place since the check above is refused, not followed.
  writeFileSync(privateFile, pair.privateKey, { mode: 0o600, flag: "wx" });
  const record = { publicKey: pair.publicKey, keyId: vapidKeyId(pair.publicKey), createdAt: new Date().toISOString() };
  writeFileSync(json, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    chmodSync(privateFile, 0o600);
  } catch {
    // Nothing more to do here on Windows: chmod there only sets or clears read-only, and the file takes the folder's ACLs.
    // So the folder must be one only the owner can read (inside their user profile, as the docs say).
  }
  console.log(`VAPID_PUBLIC_KEY=${pair.publicKey}`);
  console.log(`Key id: ${record.keyId}`);
  console.log(
    `The private key is in ${privateFile} (not printed; never paste or echo it). From apps/studio-api, set it with` +
      ` (bash) pnpm exec wrangler secret put VAPID_PRIVATE_KEY < "${privateFile}"` +
      ` or (PowerShell) Get-Content -Raw "${privateFile}" | pnpm exec wrangler secret put VAPID_PRIVATE_KEY,` +
      " then delete that file.",
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
