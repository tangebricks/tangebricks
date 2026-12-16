// The hosted sandbox's address: each sandbox app answers at https://<sandboxId>.sandbox.tangebricks.com. The dispatcher
// routes on this suffix and the preview URL is built from it, so both read this one constant.
export const SANDBOX_HOST_SUFFIX = ".sandbox.tangebricks.com";

/** The preview origin of one hosted sandbox app. */
export const sandboxOrigin = (sandboxId: string): string => `https://${sandboxId}${SANDBOX_HOST_SUFFIX}`;
