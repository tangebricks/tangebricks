import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const STUDIO_WEB_ROOT = resolve(import.meta.dirname, "..");
/** The built Studio page the e2e run serves (gitignored; emptied and built again at the start of every run). */
export const BUILT_APP = resolve(STUDIO_WEB_ROOT, "dist-e2e");

interface Vite {
  build: (config: Record<string, unknown>) => Promise<unknown>;
  preview: (config: Record<string, unknown>) => Promise<{ close: () => Promise<void> }>;
}

/** studio-web's own Vite: it is not a dependency of the repository root, which this suite runs from. */
export async function studioVite(): Promise<Vite> {
  return (await import(pathToFileURL(resolve(STUDIO_WEB_ROOT, "node_modules/vite/dist/node/index.js")).href)) as Vite;
}
