// How the drill and its Studio reach the deployed app. It can answer 500 for Studio's check of a deploy, which is how the drill
// makes a deploy fail after its migrations ran and its code was uploaded. It also counts the answers that mean the account's
// plan stopped the app for its CPU time: Workers Free gives a request 10 ms, which is a limit of the plan and not a bug.

/** Cloudflare's error for a Worker that used more than its plan allows. */
const OVER_LIMIT = /error code:?\s*1102|exceeded resource limits/i;

export interface AppFetch {
  fetch: (request: Request) => Promise<Response>;
  /** While true, /healthz answers 500 without asking the app. */
  failHealth: boolean;
  /** How often /healthz was asked. */
  healthChecks: number;
  /** Paths of the requests that the plan's CPU limit stopped. */
  overCpuLimit: string[];
}

export function createAppFetch(send: (request: Request) => Promise<Response>): AppFetch {
  const app: AppFetch = {
    failHealth: false,
    healthChecks: 0,
    overCpuLimit: [],
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/healthz") {
        app.healthChecks += 1;
        if (app.failHealth) return new Response("the drill answers 500 here", { status: 500 });
      }
      const response = await send(request);
      if (response.status >= 500 && OVER_LIMIT.test(await response.clone().text())) app.overCpuLimit.push(`${request.method} ${pathname}`);
      return response;
    },
  };
  return app;
}
