// Issue #218: a project's own data stores (its preview sandbox's database and its test store) and the schema they are given,
// moved from index.ts.
import { entityDdl, parseEntities, tableName as entityTableName } from "@tangebricks/sdk";
import type { D1Like, Entity as SdkEntity } from "@tangebricks/sdk";
import { assemble, sha256Hex } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { EntityDefinitionSchema, catalogForState, toAssemblerBlueprint, toSdkEntity } from "@tangebricks/blueprint";
import { missingFields } from "./deploy/entity-migrations.ts";
import { getBlueprintStub } from "./blueprint-stub.ts";
import { studioSandboxPlatformFor } from "./studio-sandbox-platform.ts";
import { DurableSandboxPlatform, TEST_STORE_SANDBOX_ID } from "./sandbox-do.ts";
import type { ProjectDataStoreKind, SandboxDoNamespace, TestStoreStatus } from "./sandbox-do.ts";
import { projectGone } from "./held-project.ts";
import type { HeldProject } from "./held-project.ts";
import { ProjectDataSchemaError, ProjectDataStoreError, applyCreateOnlySchema } from "./project-data-schema.ts";
import { migrationKey } from "../../../packages/deploy/src/migration-key.ts";
import type { ProjectStatePayload, StudioApiEnv } from "./blueprint-do.ts";
import { SandboxGuardrailError } from "../../../packages/deploy/src/target.ts";
import type { DeployEnvName } from "../../../packages/deploy/src/target.ts";
import type { SandboxPlatform } from "../../../packages/deploy/src/sandbox-dispatcher.ts";

// Story 17: a generated app's entity and brick tables never live in STUDIO_DB. Describing the project's data
// (declared entities, secret columns, entity table names, schema DDL) reads only the blueprint; applying the schema
// runs only against the project's own data store (the active sandbox D1 for preview).
export interface ProjectEnvironmentDataDescription {
  declaredEntities: string[];
  secretColumns: string[];
  entityTables: Set<string>;
  schemaSql: string[];
  /**
   * Story 11.25: the app's migrations as its build emits them (name, SQL, hash), in order; null when the blueprint does
   * not assemble. A preview store is migrated with these through the sandbox platform's own ledger, the one its deploys
   * use, so a deploy and a run never apply the same migration twice.
   */
  migrations: Array<{ name: string; sql: string; sha256: string }> | null;
  /** The entities the blueprint declares, as they are. */
  entities: Array<{ name: string; fields: Array<{ name: string; type: string }> }>;
  /** Story 11.25: false when the blueprint could not be read, so schemaSql is empty from an error, not from the app. */
  stateRead: boolean;
}

export interface AssembledSchema {
  schemaSql: string[];
  migrations: Array<{ name: string; sql: string; sha256: string }>;
}

/** What an app reads its projects' data schemas with: its brick catalog and its own cache (one of each per app, never shared). */
export interface ProjectDataSchemas {
  readonly catalog: Catalog;
  readonly assembledSchemaCache: Map<string, AssembledSchema | null>;
}

/**
 * The blueprint's app migrations in the build's order: as the deploy emits them (for a preview store, through the
 * platform's ledger), and each create made IF NOT EXISTS (for the test store); null when it does not assemble.
 */
async function assembledSchemaFor(
  project: string,
  current: ProjectStatePayload,
  { catalog, assembledSchemaCache }: ProjectDataSchemas,
): Promise<AssembledSchema | null> {
  const key = `${project}:${current.revision}:${current.semanticHash}`;
  const cached = assembledSchemaCache.get(key);
  if (cached !== undefined) return cached;
  let schema: AssembledSchema | null = null;
  try {
    const assembled = assemble(toAssemblerBlueprint(current.state), catalogForState(catalog, current.state));
    if (assembled.ok) {
      const files = Object.entries(assembled.files)
        .filter(([path]) => path.startsWith("migrations/") && path.endsWith(".sql"))
        .sort(([a], [b]) => a.localeCompare(b));
      schema = { schemaSql: [], migrations: [] };
      for (const [path, sqlText] of files) {
        schema.migrations.push({ name: path.replace(/^migrations\//, ""), sql: sqlText, sha256: await sha256Hex(sqlText) });
        schema.schemaSql.push(
          sqlText
            .replace(/CREATE TABLE\s+(?!IF\s+NOT\s+EXISTS)/gi, "CREATE TABLE IF NOT EXISTS ")
            .replace(/CREATE INDEX\s+(?!IF\s+NOT\s+EXISTS)/gi, "CREATE INDEX IF NOT EXISTS ")
            .replace(/CREATE UNIQUE INDEX\s+(?!IF\s+NOT\s+EXISTS)/gi, "CREATE UNIQUE INDEX IF NOT EXISTS "),
        );
      }
    }
  } catch {
    schema = null;
  }
  if (assembledSchemaCache.size >= 200) assembledSchemaCache.delete(assembledSchemaCache.keys().next().value!);
  assembledSchemaCache.set(key, schema);
  return schema;
}

export async function describeProjectEnvironmentData(
  env: StudioApiEnv,
  project: string,
  dataSchemas: ProjectDataSchemas,
): Promise<ProjectEnvironmentDataDescription> {
  const { catalog } = dataSchemas;
  const declaredEntities: string[] = [];
  const entityTables = new Set<string>();
  const schemaSql: string[] = [];
  let migrations: ProjectEnvironmentDataDescription["migrations"] = null;
  let stateRead = false;
  let entities: ProjectEnvironmentDataDescription["entities"] = [];
  const secretColumns = new Set<string>([
    "password",
    "password_hash",
    "hashed_password",
    "secret",
    "secret_token",
    "access_token",
    "refresh_token",
    "api_key",
    "signing_secret",
    "webhook_secret",
    "ciphertext",
    "wrapped_dek",
  ]);

  try {
    const stub = getBlueprintStub(env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    if (stateRes.ok) {
      const current = (await stateRes.json()) as ProjectStatePayload;
      stateRead = true;
      const bpEntities = current.state?.entities ?? [];
      entities = bpEntities;
      for (const ent of bpEntities) {
        if (ent?.name) {
          declaredEntities.push(ent.name);
        }
      }

      const reserved = new Set(Object.values(catalog.bricks).flatMap((b) => b.manifest.routePrefixes));
      // The blueprint's declarations go through toSdkEntity first, so blueprint-only types (string, integer, json,
      // datetime) and relations are read the way the assembler reads them. One that does not parse is left out on
      // its own instead of taking every other entity's table with it.
      const sdkEntities: SdkEntity[] = [];
      for (const ent of bpEntities) {
        const declared = EntityDefinitionSchema.safeParse(ent);
        if (!declared.success) continue;
        try {
          sdkEntities.push(toSdkEntity(declared.data));
        } catch {
          // Not representable as an SDK entity; its table is not shown.
        }
      }
      // Only the DDL is needed here, so a relation whose target is missing or was skipped above hides nothing.
      const parsedEnts = parseEntities(sdkEntities, reserved, "free", { skipRelationTargets: true });
      if (parsedEnts.ok) {
        for (const ent of parsedEnts.entities) {
          entityTables.add(entityTableName(ent));
          schemaSql.push(entityDdl(ent).replace(/CREATE TABLE\s+(?!IF\s+NOT\s+EXISTS)/gi, "CREATE TABLE IF NOT EXISTS "));
        }
      }

      for (const brickCfg of current.state?.bricks ?? []) {
        const brickEntry = catalog.bricks[brickCfg.id];
        if (!brickEntry) continue;
        const manifestConfig = (
          brickEntry.manifest as {
            config?: Record<string, { secret?: boolean }>;
          }
        ).config;
        for (const [cfgKey, cfgDef] of Object.entries(manifestConfig ?? {})) {
          if (cfgDef && typeof cfgDef === "object" && cfgDef.secret) {
            secretColumns.add(cfgKey);
          }
        }
        for (const node of brickEntry.manifest.nodes ?? []) {
          const maybeSecretFields = (node as { secretFields?: string[] }).secretFields;
          for (const secField of maybeSecretFields ?? []) {
            secretColumns.add(secField);
          }
        }
        for (const migPath of brickEntry.manifest.migrations ?? []) {
          const sqlText = brickEntry.files[migPath];
          if (sqlText) {
            schemaSql.push(
              sqlText
                .replace(/CREATE TABLE\s+(?!IF\s+NOT\s+EXISTS)/gi, "CREATE TABLE IF NOT EXISTS ")
                .replace(/CREATE INDEX\s+(?!IF\s+NOT\s+EXISTS)/gi, "CREATE INDEX IF NOT EXISTS ")
                .replace(/CREATE UNIQUE INDEX\s+(?!IF\s+NOT\s+EXISTS)/gi, "CREATE UNIQUE INDEX IF NOT EXISTS "),
            );
          }
        }
      }

      // Story 11.25: the app's migrations as its build has them (the assembler's order, with the shell's own tables), so
      // a test store and a deployed preview store of one blueprint end with the same schema. A blueprint that does not
      // assemble keeps the list above.
      const assembledSchema = await assembledSchemaFor(project, current, dataSchemas);
      if (assembledSchema) {
        schemaSql.splice(0, schemaSql.length, ...assembledSchema.schemaSql);
        migrations = assembledSchema.migrations;
      }
    }
  } catch {
    // Ignore blueprint state lookup errors when project has no DO state yet
  }

  return {
    declaredEntities,
    secretColumns: [...secretColumns],
    entityTables,
    schemaSql,
    migrations,
    entities,
    stateRead,
  };
}

/**
 * Story 11.25: brings a preview sandbox's database up to the app's migrations. A preview store has one schema ledger,
 * the sandbox platform's (keyed by migrationKey), which its deploys write: Studio applies only what that ledger lacks,
 * through the platform's own applyMigration, which records it there. So a deploy after a run, or a run after a deploy,
 * finds the other's work recorded and never runs a migration twice. A blueprint that does not assemble has no
 * migrations a deploy could run either, so only its create-only entries are applied (see below). A failure is
 * DATA_SCHEMA_APPLY_FAILED. Never STUDIO_DB.
 */
export async function applyPreviewDataSchema(
  env: StudioApiEnv,
  project: string,
  sandboxId: string,
  description: ProjectEnvironmentDataDescription,
  platform: SandboxPlatform = studioSandboxPlatformFor(env, project),
): Promise<number> {
  if (!description.migrations) {
    // No build, so its deploy ran no app migrations: only the create-only entries (entity tables, bricks' first
    // tables) are applied. They keep no ledger because running them again changes nothing, and every CREATE a later
    // build's migrations run is IF NOT EXISTS too. Anything else (an ALTER) waits for a blueprint that assembles.
    console.log(JSON.stringify({ event: "data_schema.preview_not_assembled", project, sandboxId }));
    const bindings = await platform.getDatabaseBindings(sandboxId);
    if (!bindings) return 0;
    return applyCreateOnlySchema(bindings.rawD1, description.schemaSql);
  }
  const record = await platform.getDatabase(sandboxId);
  const applied = new Set((record?.appliedMigrations ?? []).map((m) => migrationKey(m.name)));
  let count = 0;
  for (const migration of description.migrations) {
    if (applied.has(migrationKey(migration.name))) continue;
    try {
      await platform.applyMigration(sandboxId, migration);
    } catch (error) {
      if (error instanceof SandboxGuardrailError) throw error;
      throw new ProjectDataSchemaError(`Migration ${migration.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    count += 1;
  }
  // Story 14.44: an entity's own migration only creates its table, so a field added since is added here. Nothing is removed.
  const bindings = await platform.getDatabaseBindings(sandboxId);
  if (!bindings) return count;
  const migrations = [...applied].concat(description.migrations.map((m) => migrationKey(m.name)));
  const missing = await missingFields(bindings.rawD1, { migrations, assembled: description.migrations, next: description.entities });
  for (const migration of missing) {
    try {
      await platform.applyMigration(sandboxId, migration);
    } catch (error) {
      if (error instanceof SandboxGuardrailError) throw error;
      throw new ProjectDataSchemaError(`Migration ${migration.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    count += 1;
  }
  return count;
}

/**
 * Story 11.25: the project's test store (`<project>/test`, a test kind of the SandboxDO), created on the first test run
 * and rebuilt when the schema changed. It always lives in the SANDBOX_DO binding (also when preview sandboxes run in
 * memory): it has no Worker to fake. Without the binding it is a server configuration gap.
 */
async function ensureProjectTestStore(
  env: StudioApiEnv,
  project: string,
  dataSchemas: ProjectDataSchemas,
  uniqueId?: string,
): Promise<{ sandboxId: string; d1: D1Like; rawD1: D1Like; created: boolean } | null> {
  const namespace = env.SANDBOX_DO as unknown as SandboxDoNamespace | undefined;
  if (!namespace) return null;
  const description = await describeProjectEnvironmentData(env, project, dataSchemas);
  let store: Awaited<ReturnType<DurableSandboxPlatform["ensureTestStore"]>>;
  try {
    // A blueprint that could not be read gives no schema (null), never an empty one: the store is used as it is, not
    // rebuilt empty.
    store = await new DurableSandboxPlatform(namespace, project).ensureTestStore(description.stateRead ? description.schemaSql : null, uniqueId);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "PROJECT_GONE") throw projectGone(project);
    if (code === "DATA_SCHEMA_APPLY_FAILED") throw new ProjectDataSchemaError((error as Error).message);
    if (code === "TEST_STORE_ID_TAKEN") throw new ProjectDataStoreError(code, 409, (error as Error).message);
    if (code === "PROJECT_STATE_UNAVAILABLE") throw new ProjectDataStoreError(code, 503, (error as Error).message);
    throw error;
  }
  return { sandboxId: TEST_STORE_SANDBOX_ID, d1: store.bindings.d1Binding, rawD1: store.bindings.rawD1, created: store.created };
}

/** The project's blueprint or its preview could not be looked up just now: nothing was read from its data or written to it. */
export const projectStateUnavailable = () =>
  new ProjectDataStoreError("PROJECT_STATE_UNAVAILABLE", 503, "Studio could not read the project just now. Nothing was changed. Try again in a moment.");

/** Story 11.25: whether the project's test store is there (null when the server has no SANDBOX_DO binding). */
export async function projectTestStoreStatus(env: StudioApiEnv, project: string): Promise<TestStoreStatus | null> {
  const namespace = env.SANDBOX_DO as unknown as SandboxDoNamespace | undefined;
  return namespace ? new DurableSandboxPlatform(namespace, project).testStoreStatus() : null;
}

/**
 * The project's own data store of one kind (story 11.25): `test` is the project's test store, where test runs write
 * (created on demand); `preview` is the active sandbox's database. Production, or a preview with no active sandbox, has
 * no data store Studio can reach, so callers answer 503 (projectDataStoreNotConfigured). With `uniqueId` a test store is
 * created or rebuilt for that project only.
 */
export async function resolveProjectDataStore(
  env: StudioApiEnv,
  db: D1Like,
  project: string,
  orgId: string,
  kind: ProjectDataStoreKind | DeployEnvName,
  dataSchemas: ProjectDataSchemas,
  uniqueId?: string,
): Promise<{ kind: ProjectDataStoreKind; sandboxId: string; d1: D1Like; rawD1: D1Like; platform?: SandboxPlatform } | null> {
  if (kind === "test") {
    const store = await ensureProjectTestStore(env, project, dataSchemas, uniqueId);
    return store ? { kind: "test", sandboxId: store.sandboxId, d1: store.d1, rawD1: store.rawD1 } : null;
  }
  if (kind !== "preview") return null;
  const activeSbx = await db
    .prepare(
      "SELECT sandbox_id FROM studio_sandboxes WHERE project_id = ? AND org_id = ? AND status = 'active' ORDER BY created_at DESC, expires_at DESC LIMIT 1",
    )
    .bind(project, orgId)
    .first<{ sandbox_id: string }>()
    .catch((error: unknown) => {
      // Not the same as no preview: deploying one would not help.
      console.error("the project's preview could not be looked up:", error instanceof Error ? error.message : error);
      throw projectStateUnavailable();
    });
  if (!activeSbx) return null;
  // Only the database's bindings: no Worker record, code or secrets cross from the sandbox's DO (review 8.15).
  const sbxDb = await studioSandboxPlatformFor(env, project).getDatabaseBindings(activeSbx.sandbox_id);
  if (!sbxDb) return null;
  return {
    kind: "preview",
    sandboxId: activeSbx.sandbox_id,
    d1: sbxDb.d1Binding,
    rawD1: sbxDb.rawD1,
    platform: sbxDb.platform,
  };
}

/**
 * The database a workflow run's brick executors write to: always the project's own data store of that kind, with its
 * schema applied (the test store applies its own when it is created). Never STUDIO_DB and never a shared database
 * (story 11.25: the `env.DB` shortcut is gone); null means answer 503 (projectDataStoreNotConfigured).
 *
 * A store is found by the project's name, but the database answered here is this one store and no other (DurableSandboxPlatform):
 * the check after it was found says that it is the held project's, and then it stays so for the whole run (story 14.42).
 */
export async function resolveRunDataDb(
  env: StudioApiEnv,
  db: D1Like,
  held: HeldProject,
  kind: ProjectDataStoreKind | DeployEnvName,
  dataSchemas: ProjectDataSchemas,
): Promise<{ kind: ProjectDataStoreKind; d1: D1Like } | null> {
  const { project } = held;
  try {
    const store = await resolveProjectDataStore(env, db, project, held.orgId, kind, dataSchemas, held.uniqueId);
    await held.check();
    if (!store) return null;
    if (store.kind === "preview") {
      const description = await describeProjectEnvironmentData(env, project, dataSchemas);
      if (!description.stateRead) throw projectStateUnavailable(); // not an app without tables
      await applyPreviewDataSchema(env, project, store.sandboxId, description, store.platform);
    }
    return { kind: store.kind, d1: store.d1 };
  } catch (error) {
    await held.check(); // a store that went with its project is no fault of the server
    throw error;
  }
}

/**
 * No data store for that kind. A preview with no sandbox is the user's next step (deploy a preview), so it has its own
 * code (story 11.25); NOT_CONFIGURED is kept for gaps in the server's own configuration.
 */
export function projectDataStoreNotConfigured(project: string, kind: ProjectDataStoreKind | DeployEnvName): Response {
  if (kind === "preview") {
    return Response.json(
      {
        error: {
          code: "PREVIEW_NOT_DEPLOYED",
          message: `Project "${project}" has no preview yet; deploy a preview to run against preview data.`,
        },
      },
      { status: 503 },
    );
  }
  return Response.json(
    {
      error: {
        code: "NOT_CONFIGURED",
        message:
          kind === "test"
            ? "This server has no SANDBOX_DO binding, so test runs have no test store."
            : `Project "${project}" has no data store Studio can reach for ${kind}.`,
      },
    },
    { status: 503 },
  );
}
