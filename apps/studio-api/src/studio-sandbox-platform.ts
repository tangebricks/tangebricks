// Issue #218: the sandbox platform a project's previews run on, and the in-memory state tests reset, moved from index.ts.
import type { D1Like } from "@tangebricks/sdk";
import { selectSandboxPlatform } from "./sandbox-do.ts";
import type { SandboxPlatform } from "../../../packages/deploy/src/sandbox-dispatcher.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { SandboxDispatchPlatform } from "../../../packages/deploy/src/target.ts";
import { resetStudioFakeControlPlanes } from "./deploy-client.ts";

export const studioProjectAssembleCounts = new Map<string, number>();
/** The in-memory hosted sandbox platform: tests and local harnesses only (PX_SANDBOX_PLATFORM=memory), see below. */
export let studioMemorySandboxPlatform = new SandboxDispatchPlatform();

/** Test-only: the in-memory platform the suite runs on (PX_SANDBOX_PLATFORM=memory in vitest.workers.config.ts). */
export function getStudioSandboxPlatform(): SandboxDispatchPlatform {
  return studioMemorySandboxPlatform;
}

/**
 * Story 8.15: the hosted sandbox platform for a project. In a deployed Studio each project sandbox is its own Durable
 * Object (SANDBOX_DO), so every isolate reaches the same sandbox; the in-memory platform is for tests only.
 */
export function studioSandboxPlatformFor(env: Pick<StudioApiEnv, "SANDBOX_DO" | "PX_SANDBOX_PLATFORM" | "PX_ENVIRONMENT">, project: string): SandboxPlatform {
  return selectSandboxPlatform(env, project, () => studioMemorySandboxPlatform);
}

export function getProjectAssembleCount(project: string, revision?: number): number {
  if (revision !== undefined) {
    return studioProjectAssembleCounts.get(`${project}:r${revision}`) ?? 0;
  }
  return studioProjectAssembleCounts.get(project) ?? 0;
}

/**
 * Test-only reset. `createSandboxD1` lets a test stand a real D1 binding in for each sandbox database (the default is
 * the platform's lightweight in-memory D1).
 */
export function resetStudioDeployTestState(options?: { createSandboxD1?: (sandboxId: string, dbName: string) => D1Like }): void {
  resetStudioFakeControlPlanes();
  studioProjectAssembleCounts.clear();
  studioMemorySandboxPlatform = new SandboxDispatchPlatform(options?.createSandboxD1 ? { createD1: options.createSandboxD1 } : undefined);
}
