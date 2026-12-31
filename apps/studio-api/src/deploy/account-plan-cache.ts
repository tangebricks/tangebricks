// Issue #218: the plan route's cache of account plan probes, moved from index.ts. One per module, as before; a test empties it.
import { createAccountPlanProbeCache } from "../../../../packages/deploy/src/account-plan.ts";

/** Story 6.18 (review): each account's plan probe is kept 5 minutes, so plan views do not decrypt the token and call Cloudflare each time. */
export const accountPlanProbeCache = createAccountPlanProbeCache();
