import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { fetchTestData } from "../api.ts";

// Story 11.25 (AD-7): the project's test data, where test runs write (a store of its own, apart from the preview, made on
// the first test run and cleared after 3 days without one), as server state under `['p', projectId, 'test-data']`. The
// Test popover reads it to say "Preparing a test space" while the first test run makes it; a finished test run
// invalidates it. No polling.

/** `['p', projectId, 'test-data']`. */
function testDataKey(projectId: string) {
  return ["p", projectId, "test-data"] as const;
}

/** Pages rendered without a query client (some unit tests) observe no query on this client: no request, no data. */
const IDLE_CLIENT = new QueryClient();

/**
 * Whether the project's test data is there yet (`{ exists: false }` before the first test run), when `enabled`, and
 * `refresh`, which reads it again after a test run.
 */
export function useTestData(projectId: string | null, orgId?: string | null, enabled = true) {
  const client = useContext(QueryClientContext);
  const query = useQuery(
    {
      queryKey: testDataKey(projectId ?? ""),
      queryFn: () => fetchTestData(projectId ?? "", orgId ?? undefined),
      enabled: Boolean(projectId) && enabled && Boolean(client),
    },
    client ?? IDLE_CLIENT,
  );
  const refresh = () => {
    if (client && projectId) void client.invalidateQueries({ queryKey: testDataKey(projectId) });
  };
  return { data: query.data, refresh };
}
