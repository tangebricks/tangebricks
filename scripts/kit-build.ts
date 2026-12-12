#!/usr/bin/env node
// pnpm kit:build (story 11.2): builds the deploy kit of this working tree, the prebuilt modules compose turns a build into
// a Worker from (packages/deploy/src/kit). The same commit always gives the same kit and the same kit hash. Kits are kept
// by kit hash: one catalog can have several (a release that changed only platform code).
//
//   pnpm kit:build                         build it into out/kits/<kitHash>/ and print its pin
//   pnpm kit:build -- --assets <dir>       also lay out Studio's static assets: <dir>/__kits/<kitHash>/{manifest.json,kit.pack}
//                                          for this kit and for every kit pinned in packages/deploy/kits.lock.json found in
//                                          --from <dir> (checked against its pin; a pinned kit that is missing is reported),
//                                          and <dir>/__kits/current.json, this kit's pin: the kit Studio prefers.
//   pnpm kit:build -- --release-files <dir>  write kit-<kitHash>.manifest.json and kit-<kitHash>.pack, the files a release
//                                          attaches (a later Studio build collects them with --from)
//   pnpm kit:build -- --pin <tag>          append this kit to packages/deploy/kits.lock.json as release <tag> (append-only:
//                                          the same kit again is a no-op; an entry is never changed or removed)
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { KITS_LOCK_FILE, LOCAL_KITS_DIR, buildLocalKit, createFsKitSource, readKitsLock } from "../packages/deploy/src/kit/fs-source.ts";
import { CURRENT_KIT_FILE, KIT_MANIFEST_FILE, KIT_PACK_FILE, KITS_ASSET_PREFIX, loadKit } from "../packages/deploy/src/kit/source.ts";
import type { KitPin } from "../packages/deploy/src/kit/manifest.ts";

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

/** Appends a pin to the lock (append-only): the same kit again is a no-op; several kits may share one catalog. */
export function appendPin(lock: { kits: KitPin[] }, pin: KitPin): { kits: KitPin[]; added: boolean } {
  if (lock.kits.some((k) => k.kitHash === pin.kitHash)) return { kits: lock.kits, added: false };
  return { kits: [...lock.kits, pin], added: true };
}

async function main(): Promise<number> {
  const pin = await buildLocalKit();
  const folder = join(LOCAL_KITS_DIR, pin.kitHash);
  console.log(JSON.stringify({ catalogVersion: pin.catalogVersion, kitHash: pin.kitHash, folder }, null, 2));

  const releaseFiles = option("--release-files");
  if (releaseFiles) {
    mkdirSync(releaseFiles, { recursive: true });
    copyFileSync(join(folder, KIT_MANIFEST_FILE), join(releaseFiles, `kit-${pin.kitHash}.manifest.json`));
    copyFileSync(join(folder, KIT_PACK_FILE), join(releaseFiles, `kit-${pin.kitHash}.pack`));
    console.log(`release files written to ${resolve(releaseFiles)}`);
  }

  const tag = option("--pin");
  if (tag) {
    const lock = readKitsLock();
    const next = appendPin(lock, { ...pin, release: tag });
    if (next.added) writeFileSync(KITS_LOCK_FILE, JSON.stringify({ ...lock, kits: next.kits }, null, 2) + "\n");
    console.log(next.added ? `pinned in ${KITS_LOCK_FILE} as ${tag}` : "already pinned");
  }

  const assets = option("--assets");
  if (assets) {
    const root = join(assets, ...KITS_ASSET_PREFIX.split("/").filter(Boolean));
    rmSync(root, { recursive: true, force: true });
    const place = (kitHash: string, manifest: string, pack: string) => {
      mkdirSync(join(root, kitHash), { recursive: true });
      copyFileSync(manifest, join(root, kitHash, KIT_MANIFEST_FILE));
      copyFileSync(pack, join(root, kitHash, KIT_PACK_FILE));
    };
    place(pin.kitHash, join(folder, KIT_MANIFEST_FILE), join(folder, KIT_PACK_FILE));
    const from = option("--from");
    const missing: string[] = [];
    let placed = 1;
    for (const pinned of readKitsLock().kits) {
      if (pinned.kitHash === pin.kitHash) continue;
      const manifest = from ? join(from, `kit-${pinned.kitHash}.manifest.json`) : "";
      const pack = from ? join(from, `kit-${pinned.kitHash}.pack`) : "";
      if (!from || !existsSync(manifest) || !existsSync(pack)) {
        missing.push(`${pinned.release} (${pinned.kitHash.slice(0, 12)})`);
        continue;
      }
      place(pinned.kitHash, manifest, pack);
      placed += 1;
      // Checked against its pin now, so a wrong file fails the Studio build rather than a deploy.
      await loadKit(createFsKitSource(root), pinned, { verifyModules: true });
    }
    await loadKit(createFsKitSource(root), pin, { verifyModules: true });
    // Studio's own kit, preferred by its deploys: generated here, never set by hand.
    writeFileSync(join(root, CURRENT_KIT_FILE), JSON.stringify({ ...pin, release: "this-studio" }, null, 2) + "\n");
    console.log(`Studio assets: ${placed} kit(s) in ${resolve(root)}; this Studio's kit is ${pin.kitHash.slice(0, 12)}`);
    if (missing.length > 0) console.log(`not included (deploys and rollbacks that need them answer KIT_NOT_FOUND): ${missing.join(", ")}`);
  }
  return 0;
}

if (import.meta.main) process.exit(await main());
