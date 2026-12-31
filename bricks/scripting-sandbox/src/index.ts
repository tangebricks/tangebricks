import { NotConfiguredError } from "@tangebricks/sdk";
export * from "./sandbox.ts";
export * from "./middleware.ts";
export * from "./routes.ts";
export * from "./isolate.ts";

/**
 * The `run_script` workflow step. The isolate runs a script only through the routes, for a signed-in caller; nothing
 * here runs one for a workflow, so the step fails instead of handing its input back as the script's output.
 */
export async function executeRunSandboxScript(ctx: { readonly nodeId: string }): Promise<Record<string, unknown>> {
  throw new NotConfiguredError(`scripting-sandbox.run_script (${ctx.nodeId}): no script runner is configured for workflows; no script was run.`);
}
