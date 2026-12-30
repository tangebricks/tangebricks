// Issue #218: what the deploy helpers share within one Studio app, made once per createStudioApiApp call.
import type { Catalog, ProjectLock } from "@tangebricks/assembler";
import type { StudioDeployOptions } from "../deploy-client.ts";

export interface DeployContext {
  readonly catalog: Catalog;
  readonly appOptions: { readonly deploy?: StudioDeployOptions };
  /** Story 6.3: the lock of each build (by project and build hash), read once. One per app, never per request or per module. */
  readonly buildLockCache: Map<string, ProjectLock | null>;
}
