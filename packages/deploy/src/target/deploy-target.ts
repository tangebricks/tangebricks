import { z } from "zod";
import { DEFAULT_SANDBOX_DISPATCH_NAMESPACE } from "../sandbox-dispatcher.ts";

export const DeployEnvNameSchema = z.enum(["preview", "production"]);
export type DeployEnvName = z.infer<typeof DeployEnvNameSchema>;

export const ByocDeployTargetSchema = z.strictObject({
  type: z.literal("byoc"),
  accountId: z
    .string()
    .regex(/^[0-9a-fA-F]{32}$/, "accountId must be a 32-character hexadecimal Cloudflare account ID")
    .transform((val) => val.toLowerCase()),
  tokenRef: z.string().regex(/^tok_[A-Za-z0-9_-]{8,80}$/, "tokenRef must be an opaque tok_* handle"),
  envName: DeployEnvNameSchema,
  accountPlan: z.enum(["free", "paid"]).optional(),
});
export type ByocDeployTarget = z.infer<typeof ByocDeployTargetSchema>;

export const PlatformSandboxDeployTargetSchema = z.strictObject({
  type: z.literal("platform-sandbox"),
  sandboxId: z.string().regex(/^[a-z0-9][a-z0-9_-]{2,63}$/, "sandboxId must be 3-64 lowercase alphanumeric, underscore, or hyphen characters"),
  dispatchNamespace: z.string().min(1).default(DEFAULT_SANDBOX_DISPATCH_NAMESPACE),
  projectId: z.string().min(1).optional(),
  envName: z.literal("preview").optional(),
  expiresAt: z.string().optional(),
  accountPlan: z.enum(["free", "paid"]).optional(),
});
export type PlatformSandboxDeployTarget = z.infer<typeof PlatformSandboxDeployTargetSchema>;

export const DeployTargetSchema = z.discriminatedUnion("type", [ByocDeployTargetSchema, PlatformSandboxDeployTargetSchema]);
export type DeployTarget = z.infer<typeof DeployTargetSchema>;

export const TokenResolverContextSchema = z.strictObject({
  actor: z.string().min(1),
  deployId: z.string().min(1),
  action: z.string().min(1),
});
export type TokenResolverContext = z.infer<typeof TokenResolverContextSchema>;

export type TokenResolver = (tokenRef: string, context: TokenResolverContext) => Promise<string>;
