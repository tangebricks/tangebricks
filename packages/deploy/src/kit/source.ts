import { ComposeRefusal } from "./compose.ts";
import type { LoadedKit } from "./compose.ts";
import { KitManifestSchema, KitPinSchema, kitHashOf, sha256Hex } from "./manifest.ts";
import type { KitManifest, KitPin } from "./manifest.ts";

// Story 11.2: where kits are read from, which kit a build composes with, and the check that a kit is the pinned one.
// Pure (Web APIs only): hosted Studio reads kits from its own static assets (createAssetsKitSource); the CLI reads a kit
// it built from the repository (kit/fs-source.ts). R2 can be added later as another KitSource.

export const KIT_MANIFEST_FILE = "manifest.json";
export const KIT_PACK_FILE = "kit.pack";
/** The path prefix of kits in Studio's static assets: one folder per kit, named by its kit hash. */
export const KITS_ASSET_PREFIX = "/__kits";
/** Studio's own kit (the one built with it), written by `pnpm kit:build -- --assets` next to the kits. */
export const CURRENT_KIT_FILE = "current.json";

/** The kit a source is asked for: its catalog version and the hash it is pinned to. */
export type KitRef = Pick<KitPin, "catalogVersion" | "kitHash">;

/** Reads one file of one kit; null when the kit or the file is not there. */
export interface KitSource {
  read(kit: KitRef, file: typeof KIT_MANIFEST_FILE | typeof KIT_PACK_FILE): Promise<Uint8Array | null>;
}

const KIT_HASH = /^[0-9a-f]{64}$/;

/**
 * A static-assets binding (or any fetcher): kits at /__kits/<kitHash>/<file>. Keyed by the kit hash, not the catalog
 * version: a release that changes only platform code has the same catalog and another kit, and both are kept.
 */
export function createAssetsKitSource(assets: { fetch(request: Request): Promise<Response> }): KitSource {
  return {
    async read({ kitHash }, file) {
      if (!KIT_HASH.test(kitHash)) return null;
      const response = await assets.fetch(new Request(`https://kits.invalid${KITS_ASSET_PREFIX}/${kitHash}/${file}`));
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`the kit file ${kitHash.slice(0, 12)}/${file} answered ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

/**
 * Studio's own kit pin from its assets (/__kits/current.json), or null when the assets hold none (a fresh clone). Throws
 * when the read fails. Its `bricks` are a hint only: the composer takes them from the kit's verified manifest.
 */
export async function readCurrentKitPin(assets: { fetch(request: Request): Promise<Response> }): Promise<KitPin | null> {
  const response = await assets.fetch(new Request(`https://kits.invalid${KITS_ASSET_PREFIX}/${CURRENT_KIT_FILE}`));
  if (response.status === 404) return null;
  // Anything else that is not a file is a failed read (an asset outage), not "no kit": the caller may try again.
  if (!response.ok) throw new Error(`${CURRENT_KIT_FILE} answered ${response.status}`);
  try {
    const pin = KitPinSchema.parse(await response.json());
    return KIT_HASH.test(pin.kitHash) ? pin : null;
  } catch {
    return null;
  }
}

/** The bricks and versions a build was assembled for (its project.json lock); [] when it records none. */
export function lockedBricks(files: Readonly<Record<string, string>>): Array<{ id: string; version: string }> {
  try {
    const bricks = (JSON.parse(files["project.json"] ?? "{}") as { bricks?: Array<{ id?: unknown; version?: unknown }> }).bricks ?? [];
    return bricks.filter((b) => typeof b.id === "string" && typeof b.version === "string").map((b) => ({ id: b.id as string, version: b.version as string }));
  } catch {
    return [];
  }
}

/**
 * The kit a new deploy composes with: a pin whose bricks are exactly the build's locked versions. The preferred kit
 * (`preferKitHash`, the Studio's own) wins when it qualifies; otherwise the newest qualifying pin (pins are oldest first).
 * Null when none qualifies: the build was assembled for brick versions no kept kit has (BUILD_SOURCE_MISMATCH).
 */
export function selectKitPin(pins: readonly KitPin[], locked: ReadonlyArray<{ id: string; version: string }>, preferKitHash?: string): KitPin | null {
  const fits = pins.filter((pin) => locked.every((b) => pin.bricks[b.id] === b.version));
  if (fits.length === 0) return null;
  return fits.find((p) => p.kitHash === preferKitHash) ?? fits[fits.length - 1]!;
}

/** For BUILD_SOURCE_MISMATCH's details: the locked bricks the nearest pin has at other versions. */
export function mismatchedBricks(pin: KitPin | undefined, locked: ReadonlyArray<{ id: string; version: string }>) {
  return locked.filter((b) => pin?.bricks[b.id] !== b.version).map((b) => ({ brick: b.id, locked: b.version, bundled: pin?.bricks[b.id] ?? null }));
}

const decoder = new TextDecoder();

/**
 * Reads a kit and checks it is the pinned one: its manifest's hash must equal the pin, and (with verifyModules) every
 * module's bytes in the pack must match the manifest's sha256. Refuses with KIT_NOT_FOUND or KIT_HASH_MISMATCH.
 */
export async function loadKit(source: KitSource, pin: KitRef, options: { verifyModules: boolean }): Promise<LoadedKit> {
  const manifestBytes = await source.read(pin, KIT_MANIFEST_FILE);
  if (!manifestBytes) throw new ComposeRefusal("KIT_NOT_FOUND", `The kit ${pin.kitHash.slice(0, 12)} is not stored with this Studio.`, pin);
  let manifest: KitManifest;
  try {
    manifest = KitManifestSchema.parse(JSON.parse(decoder.decode(manifestBytes)));
  } catch {
    throw new ComposeRefusal("KIT_HASH_MISMATCH", `The kit for catalog ${pin.catalogVersion.slice(0, 12)} has an unreadable manifest.`, pin);
  }
  const kitHash = await kitHashOf(manifest);
  if (kitHash !== pin.kitHash || manifest.catalogVersion !== pin.catalogVersion)
    throw new ComposeRefusal("KIT_HASH_MISMATCH", `The stored kit for catalog ${pin.catalogVersion.slice(0, 12)} is not the pinned one.`, {
      ...pin,
      found: kitHash,
    });
  const pack = await source.read(pin, KIT_PACK_FILE);
  if (!pack) throw new ComposeRefusal("KIT_NOT_FOUND", `The kit for catalog ${pin.catalogVersion.slice(0, 12)} has no module pack.`, pin);
  const byPath = new Map(manifest.modules.map((m) => [m.path, m]));
  for (const m of manifest.modules) {
    if (m.offset + m.bytes > pack.byteLength)
      throw new ComposeRefusal("KIT_HASH_MISMATCH", `The kit's pack is shorter than its manifest says (${m.path}).`, pin);
    if (options.verifyModules && (await sha256Hex(pack.subarray(m.offset, m.offset + m.bytes))) !== m.sha256)
      throw new ComposeRefusal("KIT_HASH_MISMATCH", `The kit module ${m.path} does not match its pinned hash.`, { ...pin, module: m.path });
  }
  return {
    manifest,
    kitHash,
    moduleBytes(path) {
      const m = byPath.get(path);
      if (!m) throw new ComposeRefusal("KIT_HASH_MISMATCH", `The kit has no module ${path}.`, pin);
      return pack.subarray(m.offset, m.offset + m.bytes);
    },
  };
}

// Verified once per isolate (the owner's pick): a kit's bytes are hashed on its first load in this isolate; later deploys
// reuse the checked copy, whichever source object (one per request) read it. Keyed by the kit hash: the bytes were checked
// against exactly that hash, so the same hash is the same kit.
const verifiedKits = new Map<string, Promise<LoadedKit>>();

export function loadKitOncePerIsolate(source: KitSource, pin: KitRef): Promise<LoadedKit> {
  let loaded = verifiedKits.get(pin.kitHash);
  if (!loaded) {
    loaded = loadKit(source, pin, { verifyModules: true });
    // A failed load is not cached: the next deploy tries again (the refusal is answered every time it still applies).
    loaded.catch(() => verifiedKits.delete(pin.kitHash));
    verifiedKits.set(pin.kitHash, loaded);
  }
  return loaded;
}
