/**
 * Story 4.28: request IDs, failure lines and Workers Logs, the same for every app.
 *
 * The generated entry registers the sdk's `requestIds()` first, before every other route (so `/mcp`, `/readyz`, 404s
 * and refusals all carry `x-request-id`), and replaces Hono's default error handler with `handleRequestError` (same
 * 500 body, without printing the error's message). Workers Logs are on unless the blueprint says `logs: false`.
 */

/** The names the entry imports from @tangebricks/sdk for this. */
export const REQUEST_LOG_IMPORTS: readonly string[] = ["handleRequestError", "requestIds"];

/** The entry's lines, right after `const app = new Hono();`. */
export function requestLogLines(): string[] {
  return [
    "",
    "// Story 4.28: every response carries x-request-id; a response of 400 or more (or a thrown error) writes one JSON",
    "// line (requestId, route pattern, status, errorCode), never a message, header, query or body.",
    'app.use("*", requestIds());',
    "app.onError(handleRequestError);",
  ];
}

/** The wrangler.jsonc observability setting: Workers Logs on, every request sampled, unless `logs: false`. */
export function workersLogsConfig(observability: { logs?: boolean } | undefined): { observability?: { enabled: true; head_sampling_rate: 1 } } {
  return observability?.logs === false ? {} : { observability: { enabled: true, head_sampling_rate: 1 } };
}
