import kitsLockJson from "../../../packages/deploy/kits.lock.json" with { type: "json" };
import { ComposeRefusal, compose } from "../../../packages/deploy/src/kit/compose.ts";
import type { ComposeResult } from "../../../packages/deploy/src/kit/compose.ts";
import { KitManifestSchema, KitsLockSchema } from "../../../packages/deploy/src/kit/manifest.ts";
import type { KitPin } from "../../../packages/deploy/src/kit/manifest.ts";
import {
  KIT_MANIFEST_FILE,
  createAssetsKitSource,
  loadKitOncePerIsolate,
  lockedBricks,
  mismatchedBricks,
  readCurrentKitPin,
  selectKitPin,
} from "../../../packages/deploy/src/kit/source.ts";
import type { KitSource } from "../../../packages/deploy/src/kit/source.ts";
import { ENVIRONMENT_OF_PROJECT_ORG } from "./project-org.ts";

// Story 11.2: how Studio builds a real Worker without a bundler. The build's assembled files and a kit go through compose
// (packages/deploy/src/kit/compose.ts), the same function the CLI runs, so a hosted deploy and a CLI deploy of one build
// upload the same bytes. Which kits exist: the released ones pinned in packages/deploy/kits.lock.json, plus this
// Studio's own kit (its pin written into its assets by `pnpm kit:build -- --assets` at its build). Where they are read
// from: Studio's static assets (KITS), or a source the caller injects (the CLI's kits on disk, tests). Kits are keyed by
// their hash everywhere: one catalog can have several kits (a release that changed only platform code).

export interface StudioKitConfig {
  source: KitSource;
  /** Every kit Studio may compose with, oldest first. */
  pins: KitPin[];
  /** The kit hash a new deploy prefers when it fits the build's lock (this Studio's own kit). */
  current?: string;
  /** Studio's own kit, read once from its assets; added to `pins` and preferred. */
  ownPin?: () => Promise<KitPin | null>;
}

const releasedPins: KitPin[] = KitsLockSchema.parse(kitsLockJson).kits;

type StudioApiKitsBinding = { fetch(request: Request): Promise<Response> };

// The assets of one Studio deployment never change, so its own pin is read once per isolate (per binding).
const ownPins = new WeakMap<StudioApiKitsBinding, Promise<KitPin | null>>();
// Only a pin that was read is cached: a missing file or a failed read is asked again on the next deploy.
function ownPinOf(assets: StudioApiKitsBinding): Promise<KitPin | null> {
  const cached = ownPins.get(assets);
  if (cached) return cached;
  return readCurrentKitPin(assets).then(
    (pin) => {
      if (pin) ownPins.set(assets, Promise.resolve(pin));
      return pin;
    },
    () => null,
  );
}

/**
 * The kits a deploy composes with: an injected config (the CLI, tests), else Studio's KITS assets with the released pins
 * and this Studio's own kit. Null when there is no KITS binding: the deploy then needs an injected bundler.
 */
function studioKitConfig(env: { KITS?: StudioApiKitsBinding }, injected?: StudioKitConfig): StudioKitConfig | null {
  if (injected) return injected;
  const assets = env.KITS;
  if (!assets) return null;
  return {
    source: createAssetsKitSource(assets),
    pins: [...releasedPins],
    ownPin: () => ownPinOf(assets),
  };
}

/** A deploy that cannot be composed: the code, the message and the details Studio answers with (nothing is uploaded). */
interface KitDeployRefusal {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * The pins and the preferred kit, with Studio's own kit added. The own pin's catalog and bricks are the kit's verified
 * manifest's, never current.json's word: a wrong current.json cannot pass a build off onto a kit with other bricks.
 */
async function resolvePins(config: StudioKitConfig): Promise<{ pins: KitPin[]; current?: string }> {
  const listed = config.ownPin ? await config.ownPin() : null;
  let own: KitPin | null = null;
  if (listed) {
    const kit = await loadKitOncePerIsolate(config.source, listed);
    own = { ...listed, catalogVersion: kit.manifest.catalogVersion, bricks: kit.manifest.bricks };
  }
  const pins = own && !config.pins.some((p) => p.kitHash === own.kitHash) ? [...config.pins, own] : config.pins;
  const current = own?.kitHash ?? config.current;
  return { pins, ...(current ? { current } : {}) };
}

/** A recorded kit the pins do not list, if its source still holds it (its manifest names its catalog). */
async function pinFromSource(source: KitSource, kitHash: string): Promise<KitPin | null> {
  const bytes = await source.read({ kitHash, catalogVersion: "" }, KIT_MANIFEST_FILE).catch(() => null);
  if (!bytes) return null;
  try {
    const manifest = KitManifestSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
    return { catalogVersion: manifest.catalogVersion, kitHash, release: "recorded", bricks: manifest.bricks };
  } catch {
    return null;
  }
}

/**
 * Composes one build for a deploy. `kitHash` (a rollback or a promotion of a recorded deployment) asks for exactly that
 * kit; otherwise the kit is chosen by the build's lock, this Studio's own kit first. Throws a KitDeployRefusalError.
 */
export async function composeBuildForDeploy(params: {
  config: StudioKitConfig;
  buildHash: string;
  files: Record<string, string>;
  envName: string;
  assetsHash?: string;
  kitHash?: string;
}): Promise<ComposeResult> {
  const { config, files } = params;
  let resolved: Awaited<ReturnType<typeof resolvePins>>;
  try {
    resolved = await resolvePins(config);
  } catch (error) {
    if (error instanceof ComposeRefusal) throw kitRefusal({ code: error.code, message: error.message, details: error.details });
    throw error;
  }
  const { pins, current } = resolved;
  const locked = lockedBricks(files);
  let pin: KitPin | null;
  if (params.kitHash) {
    pin = pins.find((p) => p.kitHash === params.kitHash) ?? (await pinFromSource(config.source, params.kitHash));
    if (!pin)
      throw kitRefusal({
        code: "KIT_NOT_FOUND",
        message: `The build ${params.buildHash} was deployed with kit ${params.kitHash.slice(0, 12)}, which this Studio does not keep; nothing was uploaded.`,
        details: { kitHash: params.kitHash },
      });
  } else {
    if (pins.length === 0)
      throw kitRefusal({
        code: "KITS_NOT_CONFIGURED",
        message: "This Studio has no deploy kit installed (build its assets with `pnpm kit:build -- --assets`); nothing was uploaded.",
      });
    pin = selectKitPin(pins, locked, current);
    if (!pin) {
      const nearest = pins.find((p) => p.kitHash === current) ?? pins[pins.length - 1];
      const mismatched = mismatchedBricks(nearest, locked);
      throw kitRefusal({
        code: "BUILD_SOURCE_MISMATCH",
        message: `The build ${params.buildHash} was assembled for ${mismatched.map((b) => `${b.brick}@${b.locked}`).join(", ")}, but no kit this Studio keeps has those brick versions; nothing was uploaded. Deploy a new revision assembled with the current catalog.`,
        details: { mismatched },
      });
    }
  }
  try {
    const kit = await loadKitOncePerIsolate(config.source, pin);
    return await compose({
      files,
      kit,
      environment: params.envName,
      ...(params.assetsHash ? { assetsHash: params.assetsHash } : {}),
    });
  } catch (error) {
    if (error instanceof ComposeRefusal) throw kitRefusal({ code: error.code, message: error.message, details: error.details });
    throw error;
  }
}

class KitDeployRefusalError extends Error {
  readonly refusal: KitDeployRefusal;
  constructor(refusal: KitDeployRefusal) {
    super(refusal.message);
    this.name = "KitDeployRefusalError";
    this.refusal = refusal;
  }
}

function kitRefusal(refusal: KitDeployRefusal): KitDeployRefusalError {
  return new KitDeployRefusalError(refusal);
}

/**
 * Story 11.2: the kits a real deploy composes with, or null when it uses the injected Node bundler: no kits, or
 * "esbuild" asked for (deploy option `builder`, or PX_DEPLOY_BUILDER) while a bundler is there (a dev fallback).
 */
export function kitsForDeploy(
  env: { KITS?: StudioApiKitsBinding; PX_DEPLOY_BUILDER?: string },
  deploy: { kits?: StudioKitConfig; builder?: "kit" | "esbuild"; bundle?: unknown } | undefined,
): StudioKitConfig | null {
  const config = studioKitConfig(env, deploy?.kits);
  const builder = (deploy?.builder ?? env.PX_DEPLOY_BUILDER ?? "").trim().toLowerCase();
  return config && !(builder === "esbuild" && deploy?.bundle) ? config : null;
}

/** What a composed Worker adds to Studio's prepared upload, and what its deployment records (an exact rollback replays it). */
export interface ComposedUploadFields {
  modules?: ComposeResult["modules"];
  mainModule?: string;
  kit?: { kitHash: string; catalogVersion: string };
  /** The Workflow class the composed Worker exports (the kit's, not this Studio's current one). */
  workflowClass?: string;
}

/** Composes for a deploy, a refusal thrown as the caller's own refusal error (`refuse`); nothing is uploaded on one. */
export async function composeOrRefuse(
  config: StudioKitConfig,
  params: Omit<Parameters<typeof composeBuildForDeploy>[0], "config">,
  refuse: (code: string, message: string, details?: Record<string, unknown>) => Error,
): Promise<ComposeResult & { bundleCode: string; fields: ComposedUploadFields }> {
  let composed: ComposeResult;
  try {
    composed = await composeBuildForDeploy({ config, ...params });
  } catch (error) {
    if (error instanceof KitDeployRefusalError) throw refuse(error.refusal.code, error.refusal.message, error.refusal.details);
    throw error;
  }
  const main = composed.modules.find((m) => m.name === composed.mainModule)!;
  return {
    ...composed,
    bundleCode: new TextDecoder().decode(main.content),
    fields: {
      modules: composed.modules,
      mainModule: composed.mainModule,
      kit: { kitHash: composed.kitHash, catalogVersion: composed.catalogVersion },
      workflowClass: composed.workflowClass,
    },
  };
}

/** The kit fields a deployment's state records for an upload (none for a bundler-built one). */
export function kitRecordOf(upload: ComposedUploadFields | null | undefined): { kitHash?: string; kitCatalogVersion?: string } {
  return upload?.kit ? { kitHash: upload.kit.kitHash, kitCatalogVersion: upload.kit.catalogVersion } : {};
}

/** The composed parts of an upload, for the provisioner's bundle (none for a bundler-built one). */
export function composedBundleParts(upload: ComposedUploadFields | null | undefined): { modules?: ComposeResult["modules"]; mainModule?: string } {
  return upload?.modules && upload.mainModule ? { modules: upload.modules, mainModule: upload.mainModule } : {};
}

/**
 * Story 11.2: the kit a promotion composes with: the one the source environment was deployed with, when it runs the same
 * build, so Production runs exactly the kit Preview tested. Undefined otherwise (the build's lock chooses).
 */
export async function promotedKitHash(
  db: { prepare(sql: string): { bind(...values: unknown[]): { first<T>(): Promise<T | null> } } },
  project: string,
  fromEnv: string | undefined,
  buildHash: string,
): Promise<string | undefined> {
  if (!fromEnv) return undefined;
  const row = await db
    .prepare(`SELECT build_hash, deployed_state_json FROM project_environments WHERE project_id = ? AND env_name = ? AND ${ENVIRONMENT_OF_PROJECT_ORG} LIMIT 1`)
    .bind(project, fromEnv)
    .first<{ build_hash: string | null; deployed_state_json: string | null }>();
  if (!row || row.build_hash !== buildHash || !row.deployed_state_json) return undefined;
  try {
    const kitHash = (JSON.parse(row.deployed_state_json) as { kitHash?: unknown }).kitHash;
    return typeof kitHash === "string" ? kitHash : undefined;
  } catch {
    return undefined;
  }
}
