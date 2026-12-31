// Story 14.44: a custom migration counts as applied by its name, so one whose name was used for other SQL would be skipped
// without a word. One without a name gets its own; a name that is taken is refused.
import { sha256Hex } from "@tangebricks/assembler";
import { migrationKey } from "../../../../packages/deploy/src/migration-key.ts";
import type { ProvisionerMigrationItem } from "../../../../packages/deploy/src/target.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";

const UNNAMED = "9900_custom_migration.sql";

type NamedMigration = ProvisionerMigrationItem & { sha256: string };

interface CustomMigrationInput {
  name?: string;
  migrationName?: string;
  sql: string;
  sha256?: string;
}

export async function customMigrations(
  input: readonly CustomMigrationInput[],
  record: Pick<PersistedDeployedState, "appliedMigrations" | "appliedMigrationSql">,
  others: readonly ProvisionerMigrationItem[],
): Promise<{ ok: true; migrations: NamedMigration[] } | { ok: false; status: 422; error: { code: string; message: string; remediation: string } }> {
  // What each name stands for: its SQL, or null when only the name is on record.
  const taken = new Map<string, string | null>();
  for (const name of record.appliedMigrations ?? []) taken.set(migrationKey(name), record.appliedMigrationSql?.[name]?.trim() ?? null);
  const ran = new Set(taken.keys());
  for (const m of others) if (!taken.has(migrationKey(m.name))) taken.set(migrationKey(m.name), m.sql.trim());

  const migrations: NamedMigration[] = [];
  for (const item of input) {
    const sql = item.sql.trim();
    let name = item.name ?? item.migrationName ?? UNNAMED;
    // The rollback review trusts this name: only Studio writes a migration under it.
    if (migrationKey(name).startsWith("widen_column__"))
      return {
        ok: false,
        status: 422,
        error: {
          code: "CUSTOM_MIGRATION_NAME_USED",
          message: `The migration name ${name} is kept for Studio's own field changes. Nothing was deployed.`,
          remediation: "Give the migration a new name, then plan again.",
        },
      };
    const isOther = () => taken.has(migrationKey(name)) && taken.get(migrationKey(name)) !== sql;
    // The first one keeps the old name, so a database that has it applied does not run it again.
    if (name === UNNAMED && taken.get(migrationKey(name)) !== null && isOther()) name = `9900_custom_migration_${(await sha256Hex(sql)).slice(0, 12)}.sql`;
    // A given name whose SQL is not on record counts as applied, as it always did.
    if (isOther() && (taken.get(migrationKey(name)) !== null || name === UNNAMED)) {
      const why = ran.has(migrationKey(name)) ? "already ran on this database with other SQL, so this one would be skipped" : "is used twice in this deploy";
      return {
        ok: false,
        status: 422,
        error: {
          code: "CUSTOM_MIGRATION_NAME_USED",
          message: `The migration name ${name} ${why}. Nothing was deployed.`,
          remediation: "Give the migration a new name, then plan again.",
        },
      };
    }
    if (!taken.has(migrationKey(name))) taken.set(migrationKey(name), sql);
    migrations.push({ name, sql: item.sql, sha256: await sha256Hex(item.sql) });
  }
  return { ok: true, migrations };
}
