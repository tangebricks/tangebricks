import type { WorkerUploadModule } from "../provisioner/cloudflare.ts";

// Story 11.2: what a composed (multi-module) Worker adds to an upload: its modules and the one that is the entry. Without
// them the upload's `code` is the one module, as before.

export interface ComposedWorkerParts {
  modules?: readonly WorkerUploadModule[];
  mainModule?: string;
}

/** The composed parts of a bundle, to spread into an upload (nothing for a one-module bundle). */
export function composedParts(bundle: ComposedWorkerParts): ComposedWorkerParts {
  return {
    ...(bundle.modules && bundle.modules.length > 0 ? { modules: bundle.modules } : {}),
    ...(bundle.mainModule ? { mainModule: bundle.mainModule } : {}),
  };
}
