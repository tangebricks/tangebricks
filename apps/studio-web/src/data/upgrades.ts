import { useQuery } from "@tanstack/react-query";
import { StudioApiError, fetchEnvironmentUpgrades } from "../api.ts";
import type { EnvironmentBrickUpgrade, EnvironmentUpgradesPayload } from "../api.ts";

// Story 10.5 (AD-7): an environment's brick upgrades as server state: `GET /api/projects/:project/environments/:env/
// upgrades` (the deployed lock against Studio's catalog, with the review of each brick's move and its release notes),
// cached per project and environment under `['p', projectId, 'upgrades', envName]`. The brick inspector's Upgrades tab
// reads one brick out of it; applying an upgrade stays in the deploy plan.

export type UpgradeEnvironment = "preview" | "production";

/** `['p', projectId, 'upgrades', envName]`; without an environment, the prefix both share (what a deploy invalidates). */
export function environmentUpgradesKey(projectId: string, envName?: UpgradeEnvironment) {
  return envName === undefined ? (["p", projectId, "upgrades"] as const) : (["p", projectId, "upgrades", envName] as const);
}

/** Loads the upgrades; a failure without a code becomes REQUEST_FAILED, so the copy module words it (AD-10). */
async function loadUpgrades(
  projectId: string,
  envName: UpgradeEnvironment,
  orgId: string | undefined,
  signal: AbortSignal,
): Promise<EnvironmentUpgradesPayload> {
  try {
    return await fetchEnvironmentUpgrades(projectId, envName, orgId, signal);
  } catch (error) {
    if (error instanceof StudioApiError || signal.aborted) throw error;
    throw new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "Failed to load the upgrades");
  }
}

/** One environment's upgrades; the request is aborted when nothing reads it any more. */
export function useEnvironmentUpgrades(projectId: string | null, envName: UpgradeEnvironment, options: { orgId?: string | null; enabled?: boolean } = {}) {
  return useQuery({
    queryKey: environmentUpgradesKey(projectId ?? "", envName),
    queryFn: ({ signal }) => loadUpgrades(projectId ?? "", envName, options.orgId ?? undefined, signal),
    enabled: Boolean(projectId) && options.enabled !== false,
  });
}

/** What an environment holds for one brick. */
export type BrickUpgrade =
  /** Nothing is deployed there yet. */
  | { state: "not-deployed" }
  /** The environment is deployed, but without this brick (turned on since): the next deploy adds it. */
  | { state: "brick-not-deployed" }
  /** The environment runs this brick, and Studio's catalog no longer has it. */
  | { state: "retired" }
  /** Deployed, and the brick's version does not move. */
  | { state: "current" }
  /** The environment runs a newer version than Studio's catalog. */
  | { state: "downgrade"; from: string; to: string }
  /** The next deploy moves the brick: the class, the versions and each version's release notes (null: none written). */
  | {
      state: "upgrade";
      kind: "patch" | "minor" | "major";
      from: string;
      to: string;
      notes: Array<{ version: string; notes: string | null }>;
      /** A major needs an acknowledgement in the deploy plan. */
      needsAcknowledgement: boolean;
    };

/** The brick's move in one environment's upgrades. */
export function brickUpgrade(payload: EnvironmentUpgradesPayload, brickId: string): BrickUpgrade {
  if (!payload.deployed) return { state: "not-deployed" };
  const move: EnvironmentBrickUpgrade | undefined = payload.bricks.find((b) => b.id === brickId);
  if (!move) {
    if (payload.missing?.includes(brickId)) return { state: "retired" };
    // The moves list only bricks of the deployed lock: one it lacks is not current there. An older Studio does not say
    // which bricks the lock holds; then a brick with no move counts as current, as before.
    if (payload.deployedBricks && !payload.deployedBricks.includes(brickId)) return { state: "brick-not-deployed" };
    return { state: "current" };
  }
  if (move.kind === "downgrade") return { state: "downgrade", from: move.from, to: move.to };
  const review = payload.review?.bricks.find((b) => b.id === brickId);
  return {
    state: "upgrade",
    kind: move.kind,
    from: move.from,
    to: move.to,
    notes: review?.changelog ?? [],
    needsAcknowledgement: move.kind === "major" && (review?.acknowledgement ? !review.acknowledgement.acknowledged : true),
  };
}
