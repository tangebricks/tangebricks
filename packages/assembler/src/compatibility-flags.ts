/**
 * Story 14.15: an app's own fetch() goes out over the public internet, also to an address on the app's own zone. Without the
 * flag Cloudflare answers a call to any Worker on the same zone, the app itself included, with 404 (error 1042: every
 * workers.dev app of an account is on one zone), and sends a call to another host of a custom domain's zone past its
 * firewall and Access rules straight to the server behind it.
 * https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public
 */
const PUBLIC_FETCH_FLAG = "global_fetch_strictly_public";

/** The compatibility flags of an app's Worker, the same however it is deployed: Studio, `npm create` or an ejected app. */
export const appCompatibilityFlags = (nodejsCompat: boolean): string[] => [...(nodejsCompat ? ["nodejs_compat"] : []), PUBLIC_FETCH_FLAG];
