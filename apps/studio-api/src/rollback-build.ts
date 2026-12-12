// Story 11.20 review (R16): whether a rollback reused the target's cached build, worked out from what the rollback
// found and did rather than stated. A rollback deploys the bundle of the `builds` row whose build_hash is the target's;
// without that row it is refused (409 BUILD_NOT_FOUND) before anything is planned or uploaded. It reused the cached build
// when that row is the target's and no assemble() ran while the rollback was planned or uploaded. The assemble count is
// the isolate's, so an assemble by another request at the same time makes this false: it may understate, never overstate.

export function rollbackReusedCachedBuild(facts: {
  /** The deployment the rollback goes back to. */
  targetBuildHash: string;
  /** The cached build found for it (null when none was). */
  cachedBuildHash: string | null | undefined;
  /** The project's assemble() count when the rollback started, and now. */
  assemblesBefore: number;
  assemblesNow: number;
}): boolean {
  return Boolean(facts.cachedBuildHash) && facts.cachedBuildHash === facts.targetBuildHash && facts.assemblesNow === facts.assemblesBefore;
}
