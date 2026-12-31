// The Studio API's Worker entry (wrangler.jsonc `main`). workerd treats every export of the entry module as a handler or a
// Durable Object class and refuses to start when one is neither (a constant such as CLOUDFLARE_API_TOKENS_DASHBOARD_URL
// fails with "Incorrect type for map entry"). index.ts keeps its many named exports for the tests and scripts that import
// it in Node; this file exports only the handlers and the Durable Object classes wrangler.jsonc binds.
import { app } from "./index.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { runDailyCleanUp } from "./daily-clean-up.ts";
import { isClosed } from "./closed.ts";

export default {
  fetch: app.fetch,
  /**
   * Runs only with a cron trigger, which an operator sets (docs/running-a-studio.md). Not while Studio is closed: right after a
   * restore it would delete by what the database said back then.
   */
  scheduled: async (_event: unknown, env: StudioApiEnv): Promise<void> => {
    if (isClosed(env)) console.log("daily clean-up left out: Studio is closed");
    else await runDailyCleanUp(env);
  },
};
export { BlueprintDO } from "./blueprint-do.ts";
export { SandboxDO } from "./sandbox-do.ts";
