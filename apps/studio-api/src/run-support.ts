// Issue #218: what the routes that run a step or a workflow share, moved from index.ts.
import { isProductionEnvironment } from "@tangebricks/sdk";
import type { Executors } from "@tangebricks/sdk";
import { catalog as shippedCatalog } from "@tangebricks/assembler/catalog";
import { isTelemetryPreviewTruncated, signControlPlaneRequest } from "@tangebricks/telemetry";
import { assertNoPlaceholderExecutors, buildExecutorsFromCatalog, buildRegistryFromCatalog } from "@tangebricks/runtime";

/** A signed in-process request to one of the executing /__px routes, with a fresh one-time requestId (story 1.17). */
export async function signedExecutingRequest(path: string, payload: Record<string, unknown>, controlPlaneSecret: string): Promise<Request> {
  const url = `http://preview-worker.local${path}`;
  const body = JSON.stringify({ requestId: crypto.randomUUID(), ...payload });
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(await signControlPlaneRequest(controlPlaneSecret, "POST", path, body)),
    },
    body,
  });
}

export const runtimeRegistry = buildRegistryFromCatalog(shippedCatalog);
/**
 * Story 0.9 (R-B): the default executors carry no placeholder brick executors.
 * A brick action node with no real executor fails NOT_CONFIGURED. Tests that
 * want fakes pass them through `createStudioApiApp({ executors })`.
 */
export const defaultStudioRuntimeExecutors: Executors = buildExecutorsFromCatalog(shippedCatalog);
const productionStudioRuntimeExecutors: Executors = buildExecutorsFromCatalog(shippedCatalog, { environment: "production" });

/**
 * The executors for one request. The default map is built with the request's `PX_ENVIRONMENT`, and any map
 * (including one passed to `createStudioApiApp`) is refused when it holds a placeholder in production.
 */
export function studioExecutorsFor(injected: Executors | undefined, env: { PX_ENVIRONMENT?: string }): Executors {
  const environment = env.PX_ENVIRONMENT;
  const executors = injected ?? (isProductionEnvironment(environment) ? productionStudioRuntimeExecutors : defaultStudioRuntimeExecutors);
  assertNoPlaceholderExecutors(executors, environment);
  return executors;
}

/** Whether a value is what telemetry keeps of a large output: its beginning only, never real data for a step. */
export const isShortened = (value: unknown): boolean => isTelemetryPreviewTruncated(JSON.stringify(value) ?? "").truncated;

/** 422: a step would get a shortened output of `nodeId` as its input. Nothing ran. */
export const shortenedOutput = (nodeId: string) =>
  Response.json(
    {
      error: {
        code: "UPSTREAM_OUTPUT_UNAVAILABLE",
        nodeId,
        reason: "output_truncated_16kb",
        message: `The output kept of step "${nodeId}" is only its beginning, because it is large, so it can't be used as input. Nothing was run. Send the input, or pin a whole output on that step.`,
      },
    },
    { status: 422 },
  );

export function executorsNotConfiguredBody(error: unknown) {
  return { error: { code: "NOT_CONFIGURED", message: error instanceof Error ? error.message : String(error) } };
}
