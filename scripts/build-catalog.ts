// Usage: node scripts/build-catalog.ts
// Reads every bricks/*/brick.manifest.json and packages/*/core-nodes.manifest.json, checks them against the
// assembler's manifest schemas, reads migration files and each brick's CHANGELOG.md (by version, story 6.3), and writes packages/assembler/catalog.generated.ts and catalog.json.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  IntegrationManifestSchema,
  ManifestSchema,
  NodePackManifestSchema,
  extractAuthConnectionFields,
  formatIssues,
  projectIntegrationToNodes,
} from "../packages/assembler/src/schemas.ts";
import { parseChangelog } from "../packages/assembler/src/upgrade-review.ts";
import type { Catalog, IntegrationManifestFile, ManifestNodeDefinition, NodePackManifestFile } from "../packages/assembler/src/schemas.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CATALOG_PATH = join(root, "packages", "assembler", "catalog.generated.ts");
export const CATALOG_JSON_PATH = join(root, "catalog.json");
/**
 * Story 6.3: the bricks' release notes, in their own module (only Studio's API imports it). They are prose: kept out of
 * catalog.generated.ts, which the MCP server's Worker bundles, so that bundle holds no brick's text (a changelog quotes
 * route factories such as `createXRoutes(`, which the bundle check rightly refuses).
 */
export const CHANGELOGS_PATH = join(root, "packages", "assembler", "changelogs.generated.ts");
export const STUDIO_WEB_CATALOG_JSON_PATH = join(root, "apps", "studio-web", "src", "catalog-data.json");

export interface BuildCatalogOptions {
  readonly integrationsDir?: string;
}

export function buildCatalog(repoRoot = root, options: BuildCatalogOptions = {}): Catalog {
  const catalog: Catalog = { bricks: {}, nodePacks: {}, integrations: {} };
  const retiredPath = join(repoRoot, "bricks", "retired-bricks.json");
  const retired = existsSync(retiredPath) ? (JSON.parse(readFileSync(retiredPath, "utf8")) as NonNullable<Catalog["retired"]>) : {};
  const sourceDirs = [join(repoRoot, "bricks"), join(repoRoot, "packages")];
  for (const base of sourceDirs) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      const dirPath = join(base, name);
      const manifestPath = join(dirPath, "brick.manifest.json");
      if (existsSync(manifestPath)) {
        const parsed = ManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, "utf8")));
        if (!parsed.success) throw new Error(`${manifestPath}:\n  ${formatIssues(parsed.error).join("\n  ")}`);
        const manifest = parsed.data;
        if (!catalog.bricks[manifest.id]) {
          const files: Record<string, string> = {};
          for (const file of manifest.migrations) {
            // Line endings are normalised so the catalog (and every project assembled from it) is the same on every machine.
            files[file] = readFileSync(join(base, name, file), "utf8").replace(/\r\n/g, "\n");
          }
          // Story 6.3: the brick's release notes by version (bounded, plain text), for Studio's upgrade review.
          const changelogPath = join(base, name, "CHANGELOG.md");
          const changelog = existsSync(changelogPath) ? parseChangelog(readFileSync(changelogPath, "utf8")) : {};
          catalog.bricks[manifest.id] = { manifest, files, ...(Object.keys(changelog).length > 0 ? { changelog } : {}) };
        }
      }

      const nodePackPath = join(dirPath, `${name}.manifest.json`);
      if (existsSync(nodePackPath)) {
        const rawJson = JSON.parse(readFileSync(nodePackPath, "utf8")) as Record<string, unknown>;
        if (rawJson.kind === "node-pack") {
          const parsedPack = NodePackManifestSchema.safeParse(rawJson);
          if (!parsedPack.success) throw new Error(`${nodePackPath}:\n  ${formatIssues(parsedPack.error).join("\n  ")}`);
          const packManifest: NodePackManifestFile = parsedPack.data;
          if (catalog.nodePacks && !catalog.nodePacks[packManifest.id]) {
            catalog.nodePacks[packManifest.id] = { manifest: packManifest };
          }
        }
      }
    }
  }

  const integrationsBase = options.integrationsDir ?? join(repoRoot, "integrations");
  if (existsSync(integrationsBase)) {
    for (const name of readdirSync(integrationsBase).sort()) {
      const dirPath = join(integrationsBase, name);
      const manifestPath = join(dirPath, "integration.json");
      if (!existsSync(manifestPath)) continue;
      const parsed = IntegrationManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, "utf8")));
      if (!parsed.success) {
        throw new Error(`${manifestPath}:\n  ${formatIssues(parsed.error).join("\n  ")}`);
      }
      const manifest: IntegrationManifestFile = parsed.data;
      if ((manifest.ui.maturity === "production" || manifest.ui.maturity === "beta") && !manifest.ui.behaviourTest?.trim()) {
        throw new Error(`${manifestPath}:\n  ui.behaviourTest: ui.behaviourTest is required when ui.maturity is "${manifest.ui.maturity}"`);
      }
      const nodes: ManifestNodeDefinition[] = projectIntegrationToNodes(manifest);
      if (!manifest.auth.connectionFields) {
        manifest.auth.connectionFields = extractAuthConnectionFields(manifest.auth);
      }
      if (catalog.integrations && !catalog.integrations[manifest.app]) {
        catalog.integrations[manifest.app] = { manifest, nodes };
      }
    }
  }

  const sortedBricks = Object.fromEntries(
    Object.entries(catalog.bricks)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, brick]) => [
        id,
        {
          manifest: brick.manifest,
          files: Object.fromEntries(Object.entries(brick.files).sort(([a], [b]) => (a < b ? -1 : 1))),
          ...(brick.changelog ? { changelog: brick.changelog } : {}),
        },
      ]),
  );
  const sortedNodePacks = Object.fromEntries(
    Object.entries(catalog.nodePacks ?? {})
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, pack]) => [id, { manifest: pack.manifest }]),
  );
  const sortedIntegrations = Object.fromEntries(
    Object.entries(catalog.integrations ?? {})
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([app, entry]) => [
        app,
        {
          manifest: entry.manifest,
          nodes: entry.nodes,
        },
      ]),
  );
  const canonicalPayload =
    Object.keys(sortedIntegrations).length > 0
      ? JSON.stringify({
          bricks: versionedBricks(sortedBricks),
          nodePacks: sortedNodePacks,
          integrations: sortedIntegrations,
        })
      : JSON.stringify({ bricks: versionedBricks(sortedBricks), nodePacks: sortedNodePacks });
  const catalogVersion = createHash("sha256").update(canonicalPayload).digest("hex");

  return {
    catalogVersion,
    bricks: sortedBricks,
    nodePacks: sortedNodePacks,
    integrations: sortedIntegrations,
    // Not part of catalogVersion: nothing that runs comes from a retired brick.
    ...(Object.keys(retired).length > 0 ? { retired } : {}),
  };
}

/**
 * Story 6.3: what the catalogVersion is a hash of: every brick's manifest and files, without its release notes. A fixed
 * typo in a changelog is not a new catalog (it would offer an "upgrade" that changes nothing that runs).
 */
function versionedBricks(bricks: Catalog["bricks"]): Record<string, { manifest: unknown; files: Record<string, string> }> {
  return Object.fromEntries(Object.entries(bricks).map(([id, b]) => [id, { manifest: b.manifest, files: b.files }]));
}

export function renderCatalogJson(catalog: Catalog): string {
  const normalized = buildSortedCatalog(catalog);
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

export function renderStudioWebCatalogJson(catalog: Catalog): string {
  const normalized = buildSortedCatalog(catalog);
  const tiersPath = join(root, "evidence", "brick-tiers.json");
  let tiersData: {
    bricks?: Array<{
      id: string;
      derivedTier?: string;
      blockers?: string[];
      evidence?: unknown;
    }>;
    integrations?: Array<{
      id: string;
      derivedTier?: string;
      blockers?: string[];
      evidence?: unknown;
    }>;
  } | null = null;

  if (existsSync(tiersPath)) {
    try {
      tiersData = JSON.parse(readFileSync(tiersPath, "utf8"));
    } catch {
      // Ignore if unparseable
    }
  }

  const brickTiersMap = new Map((tiersData?.bricks ?? []).map((b) => [b.id, b]));
  const integrationTiersMap = new Map((tiersData?.integrations ?? []).map((i) => [i.id, i]));

  const bricks = Object.fromEntries(
    Object.entries(normalized.bricks).map(([id, entry]) => {
      const manifest = JSON.parse(JSON.stringify(entry.manifest));
      // Story 15.12: every visitor downloads this file and no page reads a brick's declared routes, so they are left out.
      delete manifest.httpRoutes;
      const tierInfo = brickTiersMap.get(id);
      if (tierInfo && manifest.ui) {
        if (tierInfo.derivedTier) manifest.ui.derivedTier = tierInfo.derivedTier;
        if (tierInfo.blockers) manifest.ui.blockers = tierInfo.blockers;
        if (tierInfo.evidence) manifest.ui.evidence = tierInfo.evidence;
      }
      return [id, manifest];
    }),
  );

  const integrations = Object.fromEntries(
    Object.entries(normalized.integrations ?? {}).map(([app, entry]) => {
      const manifest = JSON.parse(JSON.stringify(entry.manifest));
      const tierInfo = integrationTiersMap.get(app);
      if (tierInfo && manifest.ui) {
        if (tierInfo.derivedTier) manifest.ui.derivedTier = tierInfo.derivedTier;
        if (tierInfo.blockers) manifest.ui.blockers = tierInfo.blockers;
        if (tierInfo.evidence) manifest.ui.evidence = tierInfo.evidence;
      }
      return [app, { ...entry, manifest }];
    }),
  );

  return `${JSON.stringify(
    {
      catalogVersion: normalized.catalogVersion,
      bricks,
      nodePacks: normalized.nodePacks ?? {},
      integrations,
      retired: normalized.retired ?? {},
    },
    null,
    2,
  )}\n`;
}

function withoutChangelogs(catalog: Catalog): Catalog {
  return { ...catalog, bricks: Object.fromEntries(Object.entries(catalog.bricks).map(([id, b]) => [id, { manifest: b.manifest, files: b.files }])) };
}

function buildSortedCatalog(catalog: Catalog): Catalog {
  const sortedBricks = Object.fromEntries(
    Object.entries(catalog.bricks)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, brick]) => [
        id,
        {
          manifest: brick.manifest,
          files: Object.fromEntries(Object.entries(brick.files).sort(([a], [b]) => (a < b ? -1 : 1))),
          ...(brick.changelog ? { changelog: brick.changelog } : {}),
        },
      ]),
  );
  const sortedNodePacks = Object.fromEntries(
    Object.entries(catalog.nodePacks ?? {})
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, pack]) => [id, { manifest: pack.manifest }]),
  );
  const sortedIntegrations = Object.fromEntries(
    Object.entries(catalog.integrations ?? {})
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([app, entry]) => [
        app,
        {
          manifest: entry.manifest,
          nodes: entry.nodes ?? projectIntegrationToNodes(entry.manifest),
        },
      ]),
  );
  const canonicalPayload =
    Object.keys(sortedIntegrations).length > 0
      ? JSON.stringify({
          bricks: versionedBricks(sortedBricks),
          nodePacks: sortedNodePacks,
          integrations: sortedIntegrations,
        })
      : JSON.stringify({ bricks: versionedBricks(sortedBricks), nodePacks: sortedNodePacks });
  const catalogVersion = catalog.catalogVersion ?? createHash("sha256").update(canonicalPayload).digest("hex");
  return {
    catalogVersion,
    bricks: sortedBricks,
    nodePacks: sortedNodePacks,
    integrations: sortedIntegrations,
    ...(catalog.retired ? { retired: catalog.retired } : {}),
  };
}

/** Story 6.3: `brickChangelogs` (brick id to its release notes by version), from a built catalog. */
export function renderChangelogsSource(catalog: Catalog): string {
  const sorted = buildSortedCatalog(catalog);
  const changelogs = Object.fromEntries(Object.entries(sorted.bricks).flatMap(([id, b]) => (b.changelog ? [[id, b.changelog]] : [])));
  return (
    "// Generated by scripts/build-catalog.ts from bricks/*/CHANGELOG.md. Do not edit; run `pnpm catalog:build`.\n" +
    "// Each brick's release notes by version (markdown, shown as text), for Studio's upgrade review (story 6.3).\n\n" +
    `export const brickChangelogs: Record<string, Record<string, string>> = ${JSON.stringify(changelogs, null, 2)};\n`
  );
}

/** The catalog module: manifests and migration files only (the release notes go to renderChangelogsSource). */
export function renderCatalogSource(catalog: Catalog): string {
  const sorted = withoutChangelogs(buildSortedCatalog(catalog));
  return (
    "// Generated by scripts/build-catalog.ts from packages/*/brick.manifest.json. Do not edit; run `pnpm catalog:build`.\n" +
    'import type { Catalog } from "./src/schemas.ts";\n\n' +
    `export const catalog: Catalog = ${JSON.stringify(sorted, null, 2)};\n`
  );
}

if (import.meta.main) {
  const built = buildCatalog(root);
  const source = renderCatalogSource(built);
  writeFileSync(CATALOG_PATH, source);
  writeFileSync(CHANGELOGS_PATH, renderChangelogsSource(built));
  writeFileSync(CATALOG_JSON_PATH, renderCatalogJson(built));
  writeFileSync(STUDIO_WEB_CATALOG_JSON_PATH, renderStudioWebCatalogJson(built));
  console.log(
    `wrote ${CATALOG_PATH}, ${CATALOG_JSON_PATH}, and ${STUDIO_WEB_CATALOG_JSON_PATH} (catalogVersion=${built.catalogVersion}, bricks=${Object.keys(built.bricks).length}, nodePacks=${Object.keys(built.nodePacks ?? {}).length}, integrations=${Object.keys(built.integrations ?? {}).length})`,
  );
}
