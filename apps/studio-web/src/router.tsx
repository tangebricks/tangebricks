import { createRouter } from "@tanstack/react-router";
import { registerStudioHistory, registerStudioNavigator } from "./navigation.ts";
import { NotFoundPage } from "./pages/not-found/index.tsx";
import { routeTree } from "./routeTree.gen.ts";

/**
 * Search params stay plain strings (AD-2: `?tab=records&env=preview`). TanStack's default JSON parsing would turn
 * `?project=123` into a number and quote it again on the way out. With plain strings, params keep their names, values
 * and order when the router normalises the URL on first mount. What it does not keep: a repeated key collapses to its
 * last value, a space encoded as `%20` comes back as `+`, and a bare flag (`?debug`) comes back as `?debug=`.
 */
function parseSearch(search: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(search.startsWith("?") ? search.slice(1) : search));
}

function stringifySearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * The router, registered as the store's navigation bridge (story 7.8): a store action that changes the page, the
 * selection or the view asks for the matching URL here, and the route then mirrors it back into the store.
 */
export function createStudioRouter() {
  const router = createRouter({ routeTree, parseSearch, stringifySearch, defaultNotFoundComponent: () => <NotFoundPage /> });
  registerStudioNavigator((href, { replace }) => {
    void router.navigate({ href, replace: Boolean(replace) });
  });
  registerStudioHistory({
    index: () => {
      const index: unknown = router.history.location.state.__TSR_index;
      return typeof index === "number" ? index : null;
    },
    back: () => router.history.back(),
  });
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createStudioRouter>;
  }
}
