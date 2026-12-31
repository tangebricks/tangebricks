import { transform } from "sucrase";
import { IntegrationManifestSchema, PROJECT_INTEGRATIONS_FILE, appCompatibilityFlags, formatIssues } from "@tangebricks/assembler";
import { PROJECT_ENTITIES_FILE } from "../project-entities.ts";
import { offersMcpOAuth, resolvePublicMode } from "../public-mode.ts";
import { LexError, lexModule, rewriteSpecifiers } from "./lexer.ts";
import { sha256Hex } from "./manifest.ts";
import type { KitManifest } from "./manifest.ts";

// Story 11.2: turns an assembled project (a build's files, exactly as the assembler wrote them) and a prebuilt kit into
// the modules of one Worker upload. It is a pure function: no network, no file system, no clock, so it gives the same
// bytes in workerd (hosted Studio) and in Node (the CLI), and the bytes depend only on the files and the kit.
//
//   1. src/index.ts and every TypeScript or JSON file it reaches are made modules: TypeScript is type-stripped with the
//      pinned sucrase, JSON becomes `export default <json>;`.
//   2. Every specifier is rewritten: a relative one to the app module it names, a bare one through the kit manifest's
//      closed map (an unknown one refuses the deploy), node:* and cloudflare:* are left for the runtime.
//   3. The deploy entry (worker.js) wraps the app as bundleWorker's entry does: the access-key gate, the GraphRunner
//      Workflow class, the signed /__px proof routes and the catalog executors, all from the kit.
//   4. Only the kit modules the entry reaches are uploaded. bundleSha is sha256 over the sorted "<name>\n<sha256>" lines
//      (a kit module's sha256 comes from the pinned manifest), joined with the assets hash as before.

const MAIN_MODULE = "worker.js";
const APP_PREFIX = "app/";
const KIT_PREFIX = "kit/";
const PRE_RENAME_SCOPE = "@poc/";
const NEW_SCOPE = "@tangebricks/";

export type ComposeRefusalCode =
  | "COMPOSE_UNKNOWN_SPECIFIER"
  | "COMPOSE_DYNAMIC_IMPORT"
  | "COMPOSE_UNREADABLE_MODULE"
  | "COMPOSE_ISOLATED_BRICK_UNSUPPORTED"
  | "COMPOSE_TAIL_WORKER_UNSUPPORTED"
  | "COMPOSE_NO_ENTRY"
  | "COMPOSE_INVALID_PROJECT"
  | "KIT_NOT_FOUND"
  | "KIT_HASH_MISMATCH"
  | "KIT_FIXTURES_REFUSED";

/** Why a deploy cannot be composed. Nothing is uploaded when it is thrown. */
export class ComposeRefusal extends Error {
  readonly code: ComposeRefusalCode;
  readonly details: Record<string, unknown>;
  constructor(code: ComposeRefusalCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ComposeRefusal";
    this.code = code;
    this.details = details;
  }
}

/** A kit whose bytes are at hand (and already checked against its pinned hash by whoever loaded it). */
export interface LoadedKit {
  manifest: KitManifest;
  kitHash: string;
  /** The bytes of one kit module (by its kit path). */
  moduleBytes(path: string): Uint8Array;
}

export interface ComposeInput {
  /** The build's assembled files (builds.files_json). */
  files: Readonly<Record<string, string>>;
  kit: LoadedKit;
  /** The deploy environment (PX_ENVIRONMENT baked into the executors, as bundleWorker's `environment`). */
  environment: string;
  /** As bundleWorker's publicMode: default "the identity is a real guard". */
  publicMode?: boolean;
  /** sha256 of the project's static assets (Studio's assetsHashOf), folded into bundleSha. */
  assetsHash?: string;
  /** Tests only: allow a kit built with the proof fixtures, and wire them in as bundleWorker's fixtureBricksModule does. */
  allowFixtures?: boolean;
}

interface ComposedModule {
  /** The module's name in the upload (also the path relative imports resolve against). */
  name: string;
  content: Uint8Array;
  sha256: string;
}

export interface ComposeResult {
  mainModule: string;
  /** Sorted by name: the entry, the app's modules, then the kit's. */
  modules: ComposedModule[];
  /** Those of every app, and "nodejs_compat" when an uploaded module imports node:*. */
  compatibilityFlags: string[];
  /** sha256 over the sorted (name, sha256) lines: the code alone. */
  codeSha: string;
  /** The code hash with the assets hash folded in, as Studio's bundleSha has always been. */
  bundleSha: string;
  kitHash: string;
  catalogVersion: string;
  /** The GraphRunner Workflow class the entry exports (the kit's): what the Workflow binding names. */
  workflowClass: string;
  publicMode: boolean;
}

const encoder = new TextEncoder();

/** The directory part of a module name ("app/src/index.js" → ["app", "src"]). */
const dirOf = (name: string) => name.split("/").slice(0, -1);

/** A relative specifier from one module name to another ("./x.js" or "../../kit/y.js"). */
export function relativeSpecifier(from: string, to: string): string {
  const fromDir = dirOf(from);
  const toParts = to.split("/");
  let common = 0;
  while (common < fromDir.length && common < toParts.length - 1 && fromDir[common] === toParts[common]) common += 1;
  const up = fromDir.length - common;
  const rest = toParts.slice(common).join("/");
  return up === 0 ? `./${rest}` : `${"../".repeat(up)}${rest}`;
}

/** A project-relative path for a relative specifier seen in `fromPath`, or null when it leaves the project. */
function resolveRelative(fromPath: string, specifier: string): string | null {
  const parts = fromPath.split("/").slice(0, -1);
  for (const seg of specifier.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/** The upload name of a project file made a module. */
const appModuleName = (path: string) => `${APP_PREFIX}${path.endsWith(".ts") ? `${path.slice(0, -3)}.js` : `${path}.js`}`;

function stripTypes(path: string, code: string): string {
  try {
    return transform(code, { transforms: ["typescript"], disableESTransforms: true, filePath: path }).code;
  } catch (error) {
    throw new ComposeRefusal("COMPOSE_UNREADABLE_MODULE", `${path} could not be type-stripped: ${error instanceof Error ? error.message : String(error)}`, {
      file: path,
    });
  }
}

function projectIdentity(files: Readonly<Record<string, string>>): string {
  try {
    const identity = (JSON.parse(files["project.json"] ?? "{}") as { identity?: unknown }).identity;
    return typeof identity === "string" && identity.length > 0 ? identity : "stub";
  } catch {
    return "stub";
  }
}

/** Story 6.13: the project's imported integration manifests as a JSON array literal, or null (as bundleWorker reads them). */
function projectIntegrations(files: Readonly<Record<string, string>>): string | null {
  const text = files[PROJECT_INTEGRATIONS_FILE];
  if (text === undefined) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ComposeRefusal("COMPOSE_INVALID_PROJECT", `${PROJECT_INTEGRATIONS_FILE} is not JSON`);
  }
  if (!Array.isArray(raw)) throw new ComposeRefusal("COMPOSE_INVALID_PROJECT", `${PROJECT_INTEGRATIONS_FILE} must be an array of integration manifests`);
  const manifests = raw.map((item, i) => {
    const parsed = IntegrationManifestSchema.safeParse(item);
    if (!parsed.success)
      throw new ComposeRefusal(
        "COMPOSE_INVALID_PROJECT",
        `${PROJECT_INTEGRATIONS_FILE}[${i}] is not a valid integration manifest: ${formatIssues(parsed.error).join("; ")}`,
      );
    return parsed.data;
  });
  return manifests.length > 0 ? JSON.stringify(manifests) : null;
}

/** The kit module a bare specifier maps to, through the closed map (with the 6.15 @poc/ → @tangebricks/ rename). */
function mapBare(manifest: KitManifest, specifier: string): string | undefined {
  const renamed = specifier.startsWith(PRE_RENAME_SCOPE) ? `${NEW_SCOPE}${specifier.slice(PRE_RENAME_SCOPE.length)}` : specifier;
  return Object.hasOwn(manifest.specifiers, renamed) ? manifest.specifiers[renamed] : undefined;
}

const isRuntimeModule = (specifier: string) => specifier.startsWith("node:") || specifier.startsWith("cloudflare:");

export async function compose(input: ComposeInput): Promise<ComposeResult> {
  const { files, kit } = input;
  const manifest = kit.manifest;

  // Out of scope for now (follow-ups): isolated dispatch bricks and the tail worker are separate Workers.
  const isolated = Object.keys(files).filter((p) => /^bricks\/[^/]+\/src\/index\.ts$/.test(p));
  if (isolated.length > 0)
    throw new ComposeRefusal(
      "COMPOSE_ISOLATED_BRICK_UNSUPPORTED",
      `The project runs ${isolated.map((p) => p.split("/")[1]).join(", ")} as an isolated Worker, which a hosted deploy cannot build yet.`,
      { bricks: isolated.map((p) => p.split("/")[1]) },
    );
  if (Object.keys(files).some((p) => p.startsWith("tail/")))
    throw new ComposeRefusal("COMPOSE_TAIL_WORKER_UNSUPPORTED", "The project has a tail Worker, which a hosted deploy cannot build yet.");
  if (manifest.fixtures && !input.allowFixtures)
    throw new ComposeRefusal("KIT_FIXTURES_REFUSED", "This kit carries test fixtures and is never used for a real deploy.");
  if (typeof files["src/index.ts"] !== "string") throw new ComposeRefusal("COMPOSE_NO_ENTRY", "The build has no src/index.ts to deploy.");

  const hasAssets = Object.keys(files).some((p) => p.startsWith("public/"));
  let publicMode: boolean;
  try {
    publicMode = resolvePublicMode(projectIdentity(files), input.publicMode, hasAssets);
  } catch (error) {
    throw new ComposeRefusal("COMPOSE_INVALID_PROJECT", error instanceof Error ? error.message : String(error));
  }
  const integrations = projectIntegrations(files);

  const knownKit = new Map(manifest.modules.map((m) => [m.path, m]));
  const kitRoots = new Set<string>();
  const appModules = new Map<string, string>(); // upload name → code
  let usesNode = false;

  // 1–2. The app's modules, from src/index.ts outward.
  // The deploy entry imports the declared entities too (story 14.50), also when the app itself does not.
  const hasEntities = typeof files[PROJECT_ENTITIES_FILE] === "string";
  const queue = ["src/index.ts", ...(hasEntities ? [PROJECT_ENTITIES_FILE] : [])];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = files[path]!;
    const name = appModuleName(path);
    if (path.endsWith(".json")) {
      try {
        JSON.parse(text);
      } catch {
        throw new ComposeRefusal("COMPOSE_UNREADABLE_MODULE", `${path} is not JSON`, { file: path });
      }
      appModules.set(name, `export default ${text.trim()};\n`);
      continue;
    }
    const stripped = stripTypes(path, text);
    let lexed: ReturnType<typeof lexModule>;
    try {
      lexed = lexModule(stripped);
    } catch (error) {
      throw new ComposeRefusal(
        "COMPOSE_UNREADABLE_MODULE",
        `${path} could not be read for its imports: ${error instanceof LexError ? error.message : String(error)}`,
        {
          file: path,
        },
      );
    }
    if (lexed.dynamic.length > 0)
      throw new ComposeRefusal("COMPOSE_DYNAMIC_IMPORT", `${path} loads a module at run time (import() or require()), which a deploy cannot resolve.`, {
        file: path,
      });
    const written = new Set<string>();
    const rewritten = rewriteSpecifiers(stripped, lexed.specifiers, (specifier) => {
      const to = mapSpecifier(specifier);
      written.add(to);
      return to;
    });
    // Fail closed: the rewritten module is parsed again, and every import site in it must be one this pass wrote.
    const again = lexModule(rewritten);
    const stray = again.specifiers.map((site) => site.specifier).filter((specifier) => !written.has(specifier));
    if (again.dynamic.length > 0 || stray.length > 0 || again.specifiers.length !== lexed.specifiers.length)
      throw new ComposeRefusal("COMPOSE_UNREADABLE_MODULE", `${path} has an import this deploy could not account for.`, { file: path, stray });
    appModules.set(name, rewritten);
    function mapSpecifier(specifier: string): string {
      if (isRuntimeModule(specifier)) {
        if (specifier.startsWith("node:")) usesNode = true;
        return specifier;
      }
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const target = resolveRelative(path, specifier);
        if (target === null || typeof files[target] !== "string" || !/\.(ts|json)$/.test(target) || target.endsWith(".d.ts"))
          throw new ComposeRefusal("COMPOSE_UNKNOWN_SPECIFIER", `${path} imports "${specifier}", which is not a file of the project.`, {
            file: path,
            specifier,
          });
        queue.push(target);
        return relativeSpecifier(name, appModuleName(target));
      }
      const mapped = mapBare(manifest, specifier);
      if (!mapped || !knownKit.has(mapped))
        throw new ComposeRefusal(
          "COMPOSE_UNKNOWN_SPECIFIER",
          `${path} imports "${specifier}", which is not a package of this catalog's kit (${manifest.catalogVersion.slice(0, 12)}).`,
          { file: path, specifier },
        );
      kitRoots.add(mapped);
      return relativeSpecifier(name, `${KIT_PREFIX}${mapped}`);
    }
  }

  // 3. The deploy entry, as bundleWorker writes it.
  const platform = manifest.platform;
  const fixtures = input.allowFixtures && manifest.fixtures && platform.fixtures ? platform.fixtures : null;
  const deployOptions = [
    `environment: ${JSON.stringify(input.environment)}`,
    ...(integrations ? [`projectIntegrations: ${integrations}`] : []),
    ...(hasEntities ? ["entities"] : []),
    ...(fixtures ? ["fixtures: { manifests: fixtureManifests, executors: fixtureExecutors }"] : []),
  ].join(", ");
  const kitImport = (path: string) => {
    if (!knownKit.has(path)) throw new ComposeRefusal("KIT_HASH_MISMATCH", `The kit's manifest names ${path} but does not list it.`);
    kitRoots.add(path);
    return JSON.stringify(relativeSpecifier(MAIN_MODULE, `${KIT_PREFIX}${path}`));
  };
  const entry = [
    `import app from ${JSON.stringify(relativeSpecifier(MAIN_MODULE, appModuleName("src/index.ts")))};`,
    `import { createGatedWorker } from ${kitImport(platform.gate)};`,
    `import { createGraphRunner } from ${kitImport(platform.graphWorkflow)};`,
    `import { createProofRoutes } from ${kitImport(platform.proofRoutes)};`,
    `import { createDeployBricks } from ${kitImport(platform.catalogBricks)};`,
    ...(publicMode ? [] : [`import demoHtml from ${kitImport(platform.demoHtml)};`]),
    ...(hasEntities ? [`import entities from ${JSON.stringify(relativeSpecifier(MAIN_MODULE, appModuleName(PROJECT_ENTITIES_FILE)))};`] : []),
    ...(fixtures ? [`import { fixtureExecutors, fixtureManifests } from ${kitImport(fixtures)};`] : []),
    `const bricks = createDeployBricks({ ${deployOptions} });`,
    `export class ${manifest.workflowClass} extends createGraphRunner(bricks) {}`,
    `export default createGatedWorker({ app, demoHtml: ${publicMode ? '""' : "demoHtml"}, extra: createProofRoutes({ registry: bricks.registry, executors: bricks.executors })${publicMode ? ", publicMode: true" : ""}${publicMode && offersMcpOAuth(files["src/index.ts"] ?? "") ? ", mcpOAuth: true" : ""} });`,
    "",
  ].join("\n");

  // 4. The kit modules the entry and the app reach.
  const closure = new Set<string>();
  const stack = [...kitRoots];
  while (stack.length > 0) {
    const path = stack.pop()!;
    if (closure.has(path)) continue;
    const mod = knownKit.get(path);
    if (!mod) throw new ComposeRefusal("KIT_HASH_MISMATCH", `The kit's manifest names ${path} as an import but does not list it.`);
    closure.add(path);
    if (mod.node) usesNode = true;
    stack.push(...mod.imports);
  }

  const modules: ComposedModule[] = [];
  const own = async (name: string, code: string) => {
    const content = encoder.encode(code);
    modules.push({ name, content, sha256: await sha256Hex(content) });
  };
  await own(MAIN_MODULE, entry);
  for (const [name, code] of appModules) await own(name, code);
  for (const path of closure) {
    modules.push({ name: `${KIT_PREFIX}${path}`, content: kit.moduleBytes(path), sha256: knownKit.get(path)!.sha256 });
  }
  modules.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const codeSha = await sha256Hex(modules.map((m) => `${m.name}\n${m.sha256}`).join("\n"));
  const bundleSha = input.assetsHash ? await sha256Hex(`${codeSha}\nassets:${input.assetsHash}`) : codeSha;
  return {
    mainModule: MAIN_MODULE,
    modules,
    compatibilityFlags: appCompatibilityFlags(usesNode),
    codeSha,
    bundleSha,
    kitHash: kit.kitHash,
    catalogVersion: manifest.catalogVersion,
    workflowClass: manifest.workflowClass,
    publicMode,
  };
}
