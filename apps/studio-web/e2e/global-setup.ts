import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { BUILT_APP, STUDIO_WEB_ROOT, studioVite } from "./built-app.ts";

/** Marks each file that holds React Flow's code, so phone-workflows.spec.ts can tell from the requests when it loads. */
const chunkName = (chunk: { moduleIds: string[] }): string =>
  chunk.moduleIds.some((id) => /@xyflow.*\.m?js$/.test(id)) ? "assets/xyflow-[name]-[hash].js" : "assets/[name]-[hash].js";

/**
 * Builds the Studio page once for the whole run (story 15.6); each worker then serves it from its own Studio
 * (studio-server.ts), instead of every worker compiling the source again. It is a development build: React's checks,
 * the gallery and the test hooks behind `import.meta.env.DEV` are in it, as they were with Vite's dev server.
 */
export default async function globalSetup(): Promise<void> {
  // Story 7.1: a live run (`STUDIO_LIVE_URL=<url> npx playwright test apps/studio-web/e2e-live`) talks to a deployed
  // Studio only, so nothing is built here.
  if (process.env.STUDIO_LIVE_URL) return;

  // Gone before the build starts, so a failed build can never leave an older page to be tested.
  rmSync(BUILT_APP, { recursive: true, force: true });
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  try {
    const vite = await studioVite();
    await vite.build({
      root: STUDIO_WEB_ROOT,
      configFile: resolve(STUDIO_WEB_ROOT, "vite.config.ts"),
      mode: "development",
      logLevel: "error",
      build: {
        outDir: BUILT_APP,
        emptyOutDir: true,
        minify: false,
        reportCompressedSize: false,
        rolldownOptions: { output: { entryFileNames: chunkName, chunkFileNames: chunkName, assetFileNames: "assets/[hash]/[name][extname]" } },
      },
    });
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }
  if (!existsSync(resolve(BUILT_APP, "index.html"))) throw new Error(`the e2e build wrote no page to ${BUILT_APP}`);
}
