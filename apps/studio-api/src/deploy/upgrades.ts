// Issue #218: brick upgrades of a deploy (refusals, acknowledgements, review, summary), moved from index.ts.
import { availableUpgrades, buildUpgradeReview, isUpgradeAcknowledged, lockUpgrades, sha256Sync } from "@tangebricks/assembler";
import type { ProjectLock, UpgradeRefusal, UpgradeReview } from "@tangebricks/assembler";
// Story 6.3: the bricks' release notes for the upgrade review (kept out of the catalog module the MCP Worker bundles)
import { brickChangelogs } from "@tangebricks/assembler/changelogs";
import { analyzeSqlMigrations } from "../../../../packages/deploy/src/target.ts";
import type { DeployContext } from "./context.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";

/**
 * Story 6.1: why a deploy is refused by the upgrade checks: a major nobody acknowledged (UPGRADE_MAJOR_REQUIRES_ACK), a
 * downgrade (BRICK_DOWNGRADE_REFUSED), or a saved setting the new brick version no longer accepts (UPGRADE_REFUSED).
 */
export function upgradeRefusalError(refusals: UpgradeRefusal[], assemblerErrors: readonly string[] = []) {
  const majors = refusals.filter((r) => r.code === "UPGRADE_MAJOR_REQUIRES_ACK");
  const code = refusals.some((r) => r.code === "BRICK_DOWNGRADE_REFUSED")
    ? "BRICK_DOWNGRADE_REFUSED"
    : majors.length > 0
      ? "UPGRADE_MAJOR_REQUIRES_ACK"
      : "UPGRADE_REFUSED";
  const requiresAcknowledgement = majors.map((r) => r.acknowledge ?? `${r.brick}@${r.to}`);
  return {
    code,
    message: `${(refusals.length > 0 ? refusals.map((r) => r.message) : [...assemblerErrors]).join("; ")}. Nothing was deployed.`,
    remediation:
      code === "UPGRADE_MAJOR_REQUIRES_ACK"
        ? `Read the brick's changelog for the breaking changes, then plan and deploy again with acknowledgeUpgrades: ${JSON.stringify(requiresAcknowledgement)}.`
        : code === "BRICK_DOWNGRADE_REFUSED"
          ? "A deploy never moves a brick back to an older version: roll the environment back to an earlier deployment instead."
          : "Fix the saved setting named in the message (the new brick version no longer accepts it), then deploy again.",
    refusals,
    ...(requiresAcknowledgement.length > 0 ? { requiresAcknowledgement } : {}),
  };
}

/**
 * Story 6.2: the major brick upgrades a deploy, promotion or rollback acknowledges, as its approval shows them to the
 * owner: each acknowledgement with the move it allows (brick, from, to), or alone when no major of this plan needs it.
 * The acknowledgements themselves are bound into the approval's fingerprint.
 */
export function acknowledgedMajors(previous: ProjectLock | null, next: ProjectLock | null, acknowledgeUpgrades: readonly string[] | undefined) {
  const acks = [...new Set(acknowledgeUpgrades ?? [])].sort();
  if (acks.length === 0) return undefined;
  const majors = previous && next ? lockUpgrades(previous, next).bricks.filter((b) => b.kind === "major") : [];
  return acks.map((acknowledge) => {
    const move = majors.find((b) => isUpgradeAcknowledged(b, [acknowledge]));
    return move ? { acknowledge, brick: move.id, from: move.from, to: move.to } : { acknowledge };
  });
}

/**
 * Story 6.3: the upgrade review of an environment: per brick moving from the upgrade baseline (the deployed lock plus
 * high-water marks) to `next`, its version change and acknowledgement, changelog excerpt, new migrations (flagged when
 * destructive, by the same analysis the deploy plan blocks on) and settings changes.
 */
export function upgradeReviewFor(
  params: {
    baseline: ProjectLock | null;
    next: ReadonlyMap<string, string>;
    previousFiles: Record<string, string> | null;
    nextFiles: Record<string, string> | null;
    /** The environment's ledger: what has run (names as recorded, compared without the counter) and its SQL. */
    deployedState: PersistedDeployedState | null;
    /** The build being deployed: its lock's resolved settings (the plan); else the blueprint's config is used. */
    nextLock?: ProjectLock | null;
    blueprintBricks: ReadonlyArray<string | { id: string; config?: Record<string, unknown> }>;
    acknowledgeUpgrades?: readonly string[];
  },
  deployContext: DeployContext,
): UpgradeReview {
  const { catalog } = deployContext;
  const ledger = params.deployedState?.appliedMigrations;
  const appliedSql = params.deployedState?.appliedMigrationSql ? Object.values(params.deployedState.appliedMigrationSql) : null;
  return buildUpgradeReview({
    baseline: params.baseline,
    next: params.next,
    catalog,
    changelogs: brickChangelogs,
    previousFiles: params.previousFiles,
    nextFiles: params.nextFiles,
    // the planner's own rules: a migration is new when its key has not run here (re-added bricks, renumbering)
    ...(ledger && ledger.length > 0 ? { appliedMigrations: ledger } : {}),
    ...(appliedSql && appliedSql.length > 0 ? { appliedSql } : {}),
    ...(params.nextLock?.bricks
      ? { nextSettings: new Map(params.nextLock.bricks.filter((b) => b.settings).map((b) => [b.id, b.settings as Record<string, unknown>])) }
      : {}),
    blueprintConfig: Object.fromEntries(
      params.blueprintBricks.map((b) => (typeof b === "string" ? [b, {}] : [b.id, (b.config ?? {}) as Record<string, number | string | boolean>])),
    ),
    acknowledgeUpgrades: params.acknowledgeUpgrades ?? [],
    destructive: (name, sql, priorSql) => {
      const warnings = analyzeSqlMigrations([{ name, sql }], { previousSql: [...priorSql] });
      return warnings.length > 0 ? warnings.map((w) => w.message).join("; ") : null;
    },
  });
}

/** Story 6.1: the "upgrade available" answer for an environment: its deployed lock against this Studio's catalog. */
export function upgradeSummary(
  params: {
    lock: ProjectLock | null;
    buildHash: string | null;
    deployedRev: number | null;
    blueprintCatalogVersion: string | null;
    /** Story 6.3: what the next deploy would change, brick by brick. */
    review: UpgradeReview;
  },
  deployContext: DeployContext,
) {
  const { catalog } = deployContext;
  const report = availableUpgrades(params.lock, catalog);
  const catalogVersion = catalog.catalogVersion ?? null;
  // Studio assembles every new revision with the catalog it serves: any new revision deploys these versions (a major only
  // with its acknowledgement). The op below only records this catalog in the blueprint, as a reviewed change, so the
  // upgrade has its own revision and proposal; the pin itself selects nothing. Already recorded, only a deploy is left.
  const pinned = catalogVersion !== null && params.blueprintCatalogVersion === catalogVersion;
  return {
    catalogVersion,
    blueprintCatalogVersion: params.blueprintCatalogVersion,
    deployed: params.lock ? { buildHash: params.buildHash, revision: params.deployedRev } : null,
    upgradeAvailable: report.upgradeAvailable,
    highest: report.highest,
    bricks: report.bricks,
    requiresAcknowledgement: report.requiresAcknowledgement,
    downgrades: report.downgrades,
    missing: report.missing,
    // Story 10.5: the bricks the deployed lock holds (none without a deploy), so a client can tell a brick that is
    // current there from one turned on since the last deploy. Additive: older clients ignore it.
    deployedBricks: (params.lock?.bricks ?? []).map((b) => b.id),
    review: params.review,
    apply:
      report.upgradeAvailable && catalogVersion !== null
        ? {
            summary: `Record catalog ${catalogVersion.slice(0, 12)} in the blueprint; the next deploy of a new revision moves: ${report.bricks
              .filter((b) => b.kind !== "downgrade")
              .map((b) => `${b.id} ${b.from} -> ${b.to} (${b.kind})`)
              .join(", ")}`,
            // the opId names this catalog (an op id is applied once): another release's upgrade is another op
            ops: pinned ? [] : [{ opId: `upgrade-catalog-${sha256Sync(catalogVersion).slice(0, 16)}`, type: "set_metadata", metadata: { catalogVersion } }],
            next: "deploy to preview, then promote",
          }
        : null,
  };
}
