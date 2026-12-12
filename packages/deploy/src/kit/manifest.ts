import { z } from "zod";

// Story 11.2: a deploy kit is the platform half of a deployed Worker (the gate, the GraphRunner Workflow, the /__px proof
// routes, the catalog executors) and every @tangebricks brick and package an assembled project can import, prebuilt by
// esbuild into ES modules for one catalog version. Its manifest names every module with its sha256, and the kit's hash is
// the sha256 of the manifest's canonical JSON, so that one hash pins every byte. This file is pure: it runs in workerd
// (hosted Studio) and in Node (the CLI and the kit builder).

export const KIT_SCHEMA_VERSION = 1;

/** The module paths the deploy entry imports from the kit, by role. */
const KitPlatformSchema = z.object({
  gate: z.string().min(1),
  graphWorkflow: z.string().min(1),
  proofRoutes: z.string().min(1),
  catalogBricks: z.string().min(1),
  demoHtml: z.string().min(1),
  /** Test kits only: the proof fixture bricks (fixtureManifests, fixtureExecutors). */
  fixtures: z.string().min(1).optional(),
});

const KitModuleSchema = z.object({
  /** Relative path inside the kit, e.g. "bricks/core-auth.js" or "chunks/chunk-ABC.js". */
  path: z.string().regex(/^[a-z0-9][a-z0-9._/-]*\.js$/i),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Byte offset and length of the module in the kit's pack. */
  offset: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  /** The other kit modules it imports (statically or dynamically), as kit paths. */
  imports: z.array(z.string()),
  /** Whether it imports a node:* module (the Worker then needs nodejs_compat). */
  node: z.boolean(),
});

export const KitManifestSchema = z.object({
  schema: z.literal(KIT_SCHEMA_VERSION),
  /** The catalog's catalogVersion (packages/assembler/catalog.generated.ts). */
  catalogVersion: z.string().min(1),
  esbuild: z.string().min(1),
  /** The sucrase version compose type-strips with (informational: compose uses its own pinned one). */
  sucrase: z.string().min(1),
  minified: z.boolean(),
  /** A test kit (it carries the proof fixtures): refused by hosted Studio. */
  fixtures: z.boolean(),
  /** The brick versions the kit was built from: a build's lock must name exactly these for the bricks it uses. */
  bricks: z.record(z.string(), z.string()),
  /** The closed map: every bare specifier an assembled project may import, to the kit module that answers it. */
  specifiers: z.record(z.string(), z.string()),
  platform: KitPlatformSchema,
  /** The Workflow class name the deploy entry exports (the upload's workflow binding names it). */
  workflowClass: z.string().min(1),
  modules: z.array(KitModuleSchema),
});

export type KitManifest = z.infer<typeof KitManifestSchema>;
export type KitModule = z.infer<typeof KitModuleSchema>;

/** JSON with object keys sorted at every level and no whitespace: the bytes the kit hash is taken over. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const encoder = new TextEncoder();

/** Hex sha256 of bytes or of a string's UTF-8 bytes (Web Crypto: the same in workerd and Node). */
export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The kit's hash: sha256 of its manifest's canonical JSON. */
export function kitHashOf(manifest: KitManifest): Promise<string> {
  return sha256Hex(canonicalJson(manifest));
}

/** One released (or locally built) kit Studio may compose with: its catalog version, its pinned hash and its bricks. */
export const KitPinSchema = z.object({
  catalogVersion: z.string().min(1),
  kitHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** The release it shipped in ("local" for a kit built from a working tree). */
  release: z.string().min(1),
  bricks: z.record(z.string(), z.string()),
});
export type KitPin = z.infer<typeof KitPinSchema>;

/** packages/deploy/kits.lock.json: every released kit, oldest first. Entries are append-only. */
export const KitsLockSchema = z.object({
  $comment: z.string().optional(),
  kits: z.array(KitPinSchema),
});
export type KitsLock = z.infer<typeof KitsLockSchema>;
