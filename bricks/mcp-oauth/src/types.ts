import type { AppMcpAuditRecorder, D1Like, RequestContext } from "@tangebricks/sdk";

export type { AppMcpAuditRecorder, D1Like };

/** The request variables an API-key type of caller has; the identity step sets the same ones as public-api-keys does. */
export interface ApiKeyRequestVariables {
  user?: { uid: string; email?: string };
  workspace?: { id: string; role?: string; suspended?: boolean };
  ctx?: RequestContext;
  authenticatedBy?: string;
  apiKeyCreator?: string;
}
