// Issue #218: what Studio records about an environment's live deployment, moved from index.ts.
import type { DeployPlanAction } from "../../../../packages/deploy/src/target.ts";

export interface PersistedDeployedState {
  /** Real client: HMAC (keyed by the root secret) of each secret value bound to the Worker. Never the value. */
  secretHashes?: Record<string, string>;
  /** Story 14.45: the Cloudflare account this state is of. An environment keeps its state when it is connected to another one. */
  accountId?: string;
  /** Names of the secrets the app was left with in each account the environment was connected to before (never a value). */
  secretsElsewhere?: Record<string, string[]>;
  /** Real client: sha256 of the Worker bundle actually uploaded (the drift check compares the account against this). */
  liveCodeHash?: string;
  /** Real client: the Worker version ids Studio made itself (its uploads and secret puts), newest first, at most 50. */
  studioVersionIds?: string[];
  /** Real client: each brick secret's name and the vault ref the deploy resolved it from (ref ids only, never a value). */
  secretRefs?: Record<string, string>;
  appliedMigrations?: string[];
  appliedMigrationSql?: Record<string, string>;
  /** The SQL of field changes and custom migrations that deploys began to run since this was recorded, by name: one of those deploys may have failed. */
  fieldChangesTried?: Record<string, string>;
  /** Story 14.44: the entity tables as the database had them when Studio last had to read them, and what had run by then. */
  tablesRead?: { migrations: string[]; tables: Record<string, string> };
  queues?: string[];
  cronTriggers?: string[];
  /** Story 14.54: the timed jobs that run here, by id. Absent: none ever ran, or nobody confirmed them, so the next deploy with jobs asks. */
  timedJobs?: string[];
  workflows?: Array<{ name: string; className: string }>;
  graphs?: Record<string, string>;
  entities?: Array<{
    name: string;
    fields: Array<{ name: string; type: string; required?: boolean }>;
  }>;
  pendingCustomMigrations?: Array<{
    name: string;
    sql: string;
    sha256: string;
  }>;
  workerUrl?: string;
  versionId?: string;
  databaseId?: string;
  deployedAt?: string;
  deployedBy?: string;
  rollbackFromDeploymentId?: string | null;
  lastAction?: DeployPlanAction | "rollback";
  /** Story 11.2: the kit the Worker was composed from (a rollback to this deployment replays exactly it). */
  kitHash?: string;
  kitCatalogVersion?: string;
  liveWithoutRedeploy?: boolean;
  noChanges?: boolean;
  reusedCachedBuild?: boolean;
  /** The D1 Time Travel bookmark taken just before this deployment applied its first pending migration on an existing database. */
  preMigrationBookmark?: string;
  /**
   * Story 6.4 review: a data restore whose outcome could not be verified (its answer was lost and the database could not
   * be read back, or does not show it). Deploys and promotions are refused until a rollback review reads the database again and reconciles.
   */
  dataStateUnknown?: { since: string; reason: string };
  lastDataRestore?: { deployId: string; at: string; bookmark: string; previousBookmark: string | null; /** Absent: restored. */ outcome?: "unknown" };
}
