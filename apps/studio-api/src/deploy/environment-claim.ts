// Story 14.45: one deploy or rollback of an environment at a time, and what is known of an app after one that did not end well.
//
// A row of environment_deploy_claims says two things of an environment in one Cloudflare account:
// - lease_until: a deploy runs here until then. The lease ends by itself, so a Studio that stopped never blocks the next one.
// - changed_since: a deploy began to change the app and no later one was recorded. It is set before the first write to
//   Cloudflare and goes in the same write that records a deploy, so no failure in between can lose it. secret_names_json
//   names the secrets such a deploy may have given another value or taken away: Studio's record of those is not the app's.
import type { D1Like, D1Statement } from "@tangebricks/sdk";
import type { ProjectEnvironmentTargetRecord } from "../security/token-vault.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";
import { secretValueHashes } from "../deploy-secrets.ts";
import { sha256Hex } from "@tangebricks/assembler";
import { StudioDeployRefusal } from "./refusal.ts";
import { OWNER_DELETED, isOwnerDeleted } from "../stored-data.ts";

/** Longer than anything a deploy does between two writes: a first smoke check waits up to two minutes. */
const LEASE_MS = 5 * 60_000;
/** A write to Cloudflare extends the lease when it was last extended this long ago. */
const EXTEND_AFTER_MS = 60_000;
/** Stands for the hash of a value Studio does not know: no real hash equals it, so the secret is sent again or deleted. */
const UNKNOWN_VALUE = "unknown";

type Environment = Pick<ProjectEnvironmentTargetRecord, "projectId" | "orgId" | "envName" | "target" | "buildHash" | "deployedState">;

const KEY = "project_id = ? AND env_name = ? AND account_id = ?";
const keyOf = (e: Environment) => [e.projectId, e.envName, e.target.accountId] as const;

/** The claim is still this deploy's: asked by every statement that records its result. */
export const CLAIM_IS_OURS = `EXISTS (SELECT 1 FROM environment_deploy_claims WHERE ${KEY} AND deploy_id = ?)`;

const text = (cause: unknown) => (cause instanceof Error ? cause.message : cause);
const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString();

interface ClaimRow {
  deploy_id: string;
  changed_since: string | null;
  secret_names_json: string;
}

export class EnvironmentClaim {
  /** The refusal that stopped this deploy, when it was its claim that did. The Cloudflare client may have wrapped it. */
  stopped: StudioDeployRefusal | null = null;
  private saved = false;
  private wrote = false;
  private extendedAt = Date.now();
  private readonly db: D1Like;
  readonly environment: Environment;
  readonly deployId: string;
  /** Since when what the app runs is not known to work; null when the last deploy was recorded and this one wrote nothing. */
  private changedSince: string | null;
  private readonly names: Set<string>;

  constructor(db: D1Like, environment: Environment, deployId: string, before: { changedSince: string | null; names: string[] }) {
    this.db = db;
    this.environment = environment;
    this.deployId = deployId;
    this.changedSince = before.changedSince;
    this.names = new Set(before.names);
  }

  /** What the app runs may not be what Studio has on record. */
  get unproven(): boolean {
    return this.changedSince !== null;
  }

  /**
   * The recorded state, with the value of every secret as unknown that a failed deploy may have changed, or, when the state is of
   * another account, that the app in this one may have.
   */
  known(state: PersistedDeployedState): PersistedDeployedState {
    const here = this.environment.target.accountId;
    const names = [...this.names, ...(isOfAnother(state, here) ? [...Object.keys(state.secretHashes ?? {}), ...(state.secretsElsewhere?.[here] ?? [])] : [])];
    if (names.length === 0) return state;
    return { ...state, secretHashes: { ...state.secretHashes, ...Object.fromEntries(names.map((name) => [name, UNKNOWN_VALUE])) } };
  }

  /** What a new state says of its account, and of the secrets the app was left with in others. `before` is the recorded state. */
  account(before: PersistedDeployedState): Pick<PersistedDeployedState, "accountId" | "secretsElsewhere"> {
    const here = this.environment.target.accountId;
    const left = isOfAnother(before, here) ? { [before.accountId!]: Object.keys(before.secretHashes ?? {}) } : {};
    const { [here]: _here, ...elsewhere } = { ...before.secretsElsewhere, ...left };
    return { accountId: here, ...(Object.keys(elsewhere).length > 0 ? { secretsElsewhere: elsewhere } : {}) };
  }

  /**
   * Whether the build must be uploaded again even when the account already has it: after a deploy that did not end well, when
   * the record is of another account, and when the account has a build Studio never recorded (such a deploy by an older Studio,
   * which kept no mark).
   */
  uploadAgain(state: PersistedDeployedState, codeHash: string): boolean {
    return this.unproven || state.liveCodeHash !== codeHash || isOfAnother(state, this.environment.target.accountId);
  }

  /**
   * Names the secrets the next writes may change, before they are made: those with another value than the last recorded one,
   * and, for a deploy, those it takes away (a rollback deletes none). `state` is what `known` gave.
   */
  async willChange(rootSecret: string, secrets: Record<string, string>, state: PersistedDeployedState, deletes: boolean): Promise<void> {
    const { projectId, target } = this.environment;
    const before = state.secretHashes ?? {};
    const hashes = await secretValueHashes(rootSecret, projectId, target.envName, secrets);
    const changing = Object.keys(hashes).filter((name) => before[name] !== hashes[name]);
    const leaving = deletes ? Object.keys(before).filter((name) => !(name in hashes)) : [];
    for (const name of [...changing, ...leaving]) this.names.add(name);
    this.saved = false;
  }

  /**
   * Called before every write to Cloudflare. The first one marks the environment; later ones extend the lease. Throws when
   * another deploy took over or the mark could not be saved: nothing more is written then.
   */
  readonly beforeWrite = async (): Promise<void> => {
    if (this.stopped) throw this.stopped;
    if (this.saved && Date.now() - this.extendedAt < EXTEND_AFTER_MS) return;
    const { envName } = this.environment;
    this.changedSince ??= new Date().toISOString();
    try {
      const write = await this.db
        .prepare(`UPDATE environment_deploy_claims SET lease_until = ?, changed_since = ?, secret_names_json = ? WHERE ${KEY} AND deploy_id = ?`)
        .bind(isoIn(LEASE_MS), this.changedSince, JSON.stringify([...this.names]), ...keyOf(this.environment), this.deployId)
        .run();
      if (write.meta?.changes === 0) this.stopped = takenOver(envName);
    } catch (cause) {
      console.error("a deploy could not note that it changes the app:", this.deployId, text(cause));
      this.stopped = new StudioDeployRefusal(
        "DEPLOY_STATE_NOT_SAVED",
        `Studio couldn't save that it is changing ${envName}, so it stopped before changing anything more. Deploy again.`,
        503,
      );
    }
    if (this.stopped) throw this.stopped;
    this.saved = true;
    this.wrote = true;
    this.extendedAt = Date.now();
  };

  /**
   * Ends the claim in the write that records the result. `proven: false` keeps the mark: what runs is not what was asked for. It
   * stays too when nothing was recorded, because the environment was connected to another account meanwhile.
   */
  recorded(proven: boolean): D1Statement {
    if (!proven) return this.db.prepare(`UPDATE environment_deploy_claims SET lease_until = NULL WHERE ${KEY} AND deploy_id = ?`).bind(...this.ours());
    return this.db
      .prepare(
        `DELETE FROM environment_deploy_claims WHERE ${KEY} AND deploy_id = ? AND EXISTS (SELECT 1 FROM project_environments WHERE ${KEY} AND org_id = ?)`,
      )
      .bind(...this.ours(), ...keyOf(this.environment), this.environment.orgId);
  }

  /**
   * A rollback after a deploy that did not end well was reviewed against the database as it was then (`state`). Refuses when it has others now: such a deploy leaves no record a review could see.
   */
  refuseOtherMigrations(state: PersistedDeployedState, live: { appliedMigrations: ReadonlyArray<{ name: string }> } | null): void {
    if (!this.unproven && !isOfAnother(state, this.environment.target.accountId)) return;
    const names = (live?.appliedMigrations ?? []).map((m) => m.name).sort();
    if (JSON.stringify(names) !== JSON.stringify([...(state.appliedMigrations ?? [])].sort())) throw outdated(this.environment.envName);
  }

  /** A rollback goes back from the record it read: refuses when a deploy ended between that reading and the claim. */
  async refuseNewerRecord(): Promise<void> {
    if (!(await asPlanned(this.db, this.environment))) throw outdated(this.environment.envName);
  }

  /** The binds of CLAIM_IS_OURS. */
  ours(): string[] {
    return [...keyOf(this.environment), this.deployId];
  }

  /** The deploy ended, however it did. A failure only leaves the lease to end by itself. */
  async release(): Promise<void> {
    try {
      await this.db.batch([
        this.db.prepare(`DELETE FROM environment_deploy_claims WHERE ${KEY} AND deploy_id = ? AND changed_since IS NULL`).bind(...this.ours()),
        this.recorded(false),
      ]);
      // Another deploy took over and may have ended before this one's last write: the next deploy checks the app again.
      if (this.stopped?.code === "DEPLOY_TAKEN_OVER" && this.wrote) await this.markAgain();
    } catch (cause) {
      console.error("the claim of a deploy was not given back; it ends by itself:", this.deployId, text(cause));
    }
  }

  private async markAgain(): Promise<void> {
    const { projectId, orgId, envName, target } = this.environment;
    await this.db
      .prepare(
        `INSERT INTO environment_deploy_claims (project_id, env_name, account_id, org_id, deploy_id, lease_until, changed_since, secret_names_json)
         SELECT ?, ?, ?, ?, ?, NULL, ?, ? WHERE EXISTS (SELECT 1 FROM project_environments WHERE ${KEY})
         ON CONFLICT(project_id, env_name, account_id) DO NOTHING`,
      )
      .bind(projectId, envName, target.accountId, orgId, this.deployId, this.changedSince, JSON.stringify([...this.names]), ...keyOf(this.environment))
      .run();
  }

  /** This deploy's result was not recorded, because another one had taken over by then. */
  lost(): StudioDeployRefusal {
    this.stopped ??= takenOver(this.environment.envName);
    return this.stopped;
  }
}

function outdated(envName: string): StudioDeployRefusal {
  return new StudioDeployRefusal(
    "ENVIRONMENT_PLAN_OUTDATED",
    `${envName} was deployed, rolled back, connected to another account or removed after this was planned. Nothing was changed. Look at it again, then retry.`,
    409,
  );
}

export const isOfAnother = (state: PersistedDeployedState, accountId: string) => state.accountId !== undefined && state.accountId !== accountId;

function takenOver(envName: string): StudioDeployRefusal {
  return new StudioDeployRefusal(
    "DEPLOY_TAKEN_OVER",
    `This deploy of ${envName} took too long, and another one started meanwhile. It stopped and was not recorded. Look at ${envName}, then deploy again if its app is not the one you want.`,
    409,
  );
}

/**
 * Takes the environment for one deploy or rollback; a 409 refusal, with nothing changed, while another one runs. With
 * `planned`, also when the environment is not the one the plan was made on any more: a deploy ended after it.
 */
export async function claimEnvironment(db: D1Like, environment: Environment, deployId: string, planned: boolean): Promise<EnvironmentClaim> {
  try {
    return await take(db, environment, deployId, planned);
  } catch (error) {
    // Also when only an answer of the database was lost: nobody else would give the environment back.
    await db
      .prepare(`UPDATE environment_deploy_claims SET lease_until = NULL WHERE ${KEY} AND deploy_id = ?`)
      .bind(...keyOf(environment), deployId)
      .run()
      .catch((cause: unknown) => console.error("the claim of a deploy was not given back; it ends by itself:", deployId, text(cause)));
    // Story 16.8: the project went between the plan and this. Nothing of the app was touched yet.
    if (isOwnerDeleted(error)) throw new StudioDeployRefusal(OWNER_DELETED.code, OWNER_DELETED.message, 410);
    throw error;
  }
}

async function take(db: D1Like, environment: Environment, deployId: string, planned: boolean): Promise<EnvironmentClaim> {
  const { projectId, orgId, envName, target } = environment;
  const key = keyOf(environment);
  await db
    .prepare(
      `INSERT INTO environment_deploy_claims (project_id, env_name, account_id, org_id, deploy_id, lease_until) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, env_name, account_id) DO UPDATE SET org_id = excluded.org_id, deploy_id = excluded.deploy_id, lease_until = excluded.lease_until
       WHERE lease_until IS NULL OR lease_until < ?`,
    )
    .bind(projectId, envName, target.accountId, orgId, deployId, isoIn(LEASE_MS), isoIn(0))
    .run();
  const row = await db
    .prepare(`SELECT deploy_id, changed_since, secret_names_json FROM environment_deploy_claims WHERE ${KEY}`)
    .bind(...key)
    .first<ClaimRow>();
  if (row?.deploy_id !== deployId)
    throw new StudioDeployRefusal(
      "ENVIRONMENT_DEPLOY_RUNNING",
      `Another deploy or rollback of ${envName} is running, so this one did not start and nothing was changed. Wait for it to end, then try again. One that was cut off stops counting after five minutes.`,
      409,
    );
  const claim = new EnvironmentClaim(db, environment, deployId, {
    changedSince: row.changed_since,
    names: JSON.parse(row.secret_names_json) as string[],
  });
  if (planned && !(await asPlanned(db, environment))) {
    await claim.release();
    throw outdated(envName);
  }
  return claim;
}

async function asPlanned(db: D1Like, environment: Environment): Promise<boolean> {
  const row = await db
    .prepare(`SELECT build_hash, deployed_state_json FROM project_environments WHERE ${KEY} AND org_id = ?`)
    .bind(...keyOf(environment), environment.orgId)
    .first<{ build_hash: string | null; deployed_state_json: string | null }>();
  if (!row) return false;
  const now = JSON.parse(row.deployed_state_json ?? "null") as PersistedDeployedState | null;
  const then = environment.deployedState as PersistedDeployedState | null;
  return (row.build_hash ?? null) === (environment.buildHash ?? null) && now?.deployedAt === then?.deployedAt && now?.versionId === then?.versionId;
}

/**
 * For the plan's answer. `deployRunning`: a deploy or rollback runs, or was cut off less than five minutes ago. Otherwise
 * `lastDeployDidNotPass`: the last one changed the app and was not recorded, so deploying again has something to do. Or
 * `accountChanged`: what is recorded was deployed to the account the environment was connected to before.
 */
export async function lastDeployOf(
  db: D1Like,
  environment: Environment,
): Promise<{ deployRunning?: true; lastDeployDidNotPass?: { since: string }; accountChanged?: true }> {
  const row = await readMark(db, environment);
  if (row?.lease_until && row.lease_until >= isoIn(0)) return { deployRunning: true };
  if (row?.changed_since) return { lastDeployDidNotPass: { since: row.changed_since } };
  return isOfAnother((environment.deployedState ?? {}) as PersistedDeployedState, environment.target.accountId) ? { accountChanged: true } : {};
}

const readMark = (db: D1Like, environment: Environment) =>
  db
    .prepare(`SELECT changed_since, lease_until FROM environment_deploy_claims WHERE ${KEY}`)
    .bind(...keyOf(environment))
    .first<{ changed_since: string | null; lease_until: string | null }>();

/**
 * For a rollback's review: `state` with the migrations the database itself has, after a deploy that did not end well and may
 * have run some, and when the state is of another account. Null when they can't be read. `sql` is the text of the ones known otherwise.
 * A text counts only when it is what the database says ran: the same name can stand for other SQL in another account.
 */
export async function withLiveMigrations(
  db: D1Like,
  environment: Environment,
  state: PersistedDeployedState,
  sql: Record<string, string> | undefined,
  read: () => Promise<ReadonlyArray<{ name: string; sha256: string }> | null>,
): Promise<PersistedDeployedState | null> {
  if (!isOfAnother(state, environment.target.accountId) && !(await readMark(db, environment))?.changed_since) return state;
  const live = await read();
  if (!live) return null;
  // That deploy recorded nothing, but it noted its field changes and custom migrations, and the build it shipped has the text of its bricks' migrations.
  const ran: Record<string, string> = {};
  for (const { name, sha256 } of live) {
    for (const text of [state.appliedMigrationSql?.[name], sql?.[name], state.fieldChangesTried?.[name]])
      if (text !== undefined && (await sha256Hex(text)) === sha256) ran[name] = text;
    if (ran[name] !== undefined || name.includes('"')) continue;
    const at = `$."migrations/${name}"`;
    const row = await db
      .prepare(
        "SELECT json_extract(files_json, ?) AS text FROM builds WHERE project_id = ? AND json_extract(files_json, ?) IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      )
      .bind(at, environment.projectId, at)
      .first<{ text: string }>();
    if (row && (await sha256Hex(row.text)) === sha256) ran[name] = row.text;
  }
  return { ...state, appliedMigrations: live.map((m) => m.name), appliedMigrationSql: ran };
}

export function withMigrations(state: PersistedDeployedState, names: string[], sql: Record<string, string> | undefined): PersistedDeployedState {
  const known = { ...sql, ...state.appliedMigrationSql };
  const appliedMigrationSql = Object.fromEntries(names.filter((n) => known[n] !== undefined).map((n) => [n, known[n]!]));
  return { ...state, appliedMigrations: names, appliedMigrationSql };
}

const claims = new WeakMap<Request, EnvironmentClaim>();

/** Keeps the claim of a route's work until its handler has answered (releaseEnvironmentClaim). */
export function heldBy(request: Request, claim: EnvironmentClaim): EnvironmentClaim {
  claims.set(request, claim);
  return claim;
}

/** Middleware on the rollback route: the claim is given back when the handler returns, whatever it answered. */
export async function releaseEnvironmentClaim(c: { req: { raw: Request } }, next: () => Promise<void>): Promise<void> {
  try {
    await next();
  } finally {
    await claims.get(c.req.raw)?.release();
    claims.delete(c.req.raw);
  }
}
