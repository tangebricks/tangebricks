import { Hono } from "hono";
import { createHttpGuard } from "@tangebricks/sdk";
import type { Executors } from "@tangebricks/sdk";
import { DEFAULT_CATALOG_VERSION, computeArtifactHashes, computeBuildHash, computeCodeHash, computeGraphHash } from "@tangebricks/assembler";
import type { ArtifactHashes, Catalog, CompositeBuildHashInput, ProjectLock } from "@tangebricks/assembler";
import { catalog as shippedCatalog } from "@tangebricks/assembler/catalog";
import {
  canonicalCodePayload,
  canonicalGraphPayload,
  computeBlueprintBuildHash,
  computeBlueprintCodeHash,
  computeBlueprintGraphHash,
  evaluateProposalSelection,
  summarizeProposalOps,
} from "@tangebricks/blueprint";
import type { ProposalActor, ProposalRecord, ProposalSelectionEvaluation, ProposalStatus } from "@tangebricks/blueprint";
import {
  ALL_TOOLS,
  ProjectOutOfScopeError,
  checkArguments,
  createDurableObjectBlueprintClient,
  pinBlueprintClient,
  revertToRevisionTool,
} from "@tangebricks/mcp-server";
import { studioMcpInitializeResult, studioMcpToolList } from "./mcp/connection.ts";
import { releaseApproval, requireApproval } from "./approvals.ts";
import { auditAddressCodes } from "./audit-address.ts";
import { inboxTargetOf } from "./inbox-events.ts";
import { createEnvironmentDeployRoutes } from "./routes/environment-deploy.ts";
import { createEnvironmentDriftRoutes } from "./routes/environment-drift.ts";
import { createEnvironmentRollbackRoutes } from "./routes/environment-rollback.ts";
import { createEnvironmentRoutes } from "./routes/environments.ts";
import { createEnvironmentRepairRoutes } from "./routes/environment-repair.ts";
import { createCloudflareTokenConnectRoutes } from "./routes/cloudflare-token-connect.ts";
import { createCloudflareSignInRoutes } from "./routes/cloudflare-sign-in.ts";
import { getBlueprintStub } from "./blueprint-stub.ts";
import { FIRST_WRITE_TOOLS, refusalAsIssues } from "./project-claim.ts";
import { createApprovalReleaseMiddleware, holdRevertTo, revertApprovalBinding } from "./approval-gate.ts";
import { projectHasLiveProduction } from "./live-production.ts";
import { requireTelemetrySecret } from "./project-signing.ts";
import { getProjectAssembleCount, getStudioSandboxPlatform, resetStudioDeployTestState, studioSandboxPlatformFor } from "./studio-sandbox-platform.ts";
import { studioTelemetryScope } from "./telemetry-scope.ts";
import { createConnectedProjectRoutes } from "./routes/connected-projects.ts";
import { createChangeRoutes } from "./routes/changes.ts";
import { createApprovalRoutes } from "./routes/approvals.ts";
import { createActivityRoutes } from "./routes/activity.ts";
import { createDataBrowserRoutes } from "./routes/data-browser.ts";
import { EXPORT_PATH } from "./routes/data-export.ts";
import { createBuildRoutes } from "./routes/build.ts";
import { createCloudflareTokenRoutes } from "./routes/cloudflare-tokens.ts";
import { createConnectionOAuthRoutes } from "./routes/connection-oauth.ts";
import { createConnectionRoutes } from "./routes/connections.ts";
import { createOAuthClientRoutes } from "./routes/oauth-clients.ts";
import { createOpenApiRoutes } from "./routes/openapi.ts";
import { createOnboardingRoutes } from "./routes/onboarding.ts";
import { createTelemetryRoutes } from "./routes/telemetry.ts";
import { createPinRoutes, createTestStepRoutes } from "./routes/test-step.ts";
import { createHealthzRoutes } from "./routes/healthz.ts";
import { createClosedGate } from "./closed.ts";
import { createHealthRoutes } from "./routes/health.ts";
import { createLogRoutes } from "./routes/logs.ts";
import { createProjectRoutes } from "./routes/projects.ts";
import { waitForWholeBody } from "./whole-body.ts";
import { createSignUpRoutes } from "./routes/sign-up.ts";
import { createProjectListRoutes } from "./routes/project-list.ts";
import { recordedAfter } from "./recorded-after.ts";
import { createProjectHistoryRoutes } from "./routes/project-history.ts";
import { createProjectSettingsRoutes } from "./routes/project-settings.ts";
import { createPushRoutes } from "./routes/push.ts";
import { createRerunRoutes, createRunRoutes } from "./routes/runs.ts";
import { createSandboxDeployRoutes } from "./routes/sandbox-deploy.ts";
import { createSandboxMoveRoutes } from "./routes/sandbox-move.ts";
import { createSandboxRoutes } from "./routes/sandbox.ts";
import { createSecretRoutes } from "./routes/secrets.ts";
import type { BlueprintAuthor, BlueprintClient, StudioRequestFn } from "@tangebricks/mcp-server";
import {
  authorizeProjectAccess,
  canManageOrg,
  canMutateProject,
  canReadProject,
  createStudioAuthAndOrgRoutes,
  createStudioBetterAuth,
  ensureDefaultTestAuth,
  normalizeOrgRole,
  normalizeStudioAuthHeaders,
  parseTokenScopes,
  recordStudioAuditLog,
  resolveStudioAuthSession,
  resolveStudioCaller,
} from "./auth.ts";
import type { StudioAuditLogInput, StudioAuthSession, StudioAuthUser, StudioCaller, StudioMcpScope, StudioOrgRole, StudioOrgRoleInput } from "./auth.ts";
import { BlueprintDO, STUDIO_API_MIGRATION_SQL, ensureStudioD1Schema, generateBatchSummary } from "./blueprint-do.ts";
import { oneSchemaCheckPerRequest } from "./studio-schema-check.ts";
import { SandboxDO } from "./sandbox-do.ts";
import type { AssembledSchema, ProjectDataSchemas } from "./project-data-store.ts";
import { OWNER_DELETED, isOwnerDeleted } from "./stored-data.ts";
import { releaseEnvironmentClaim } from "./deploy/environment-claim.ts";
import { releaseUnstartedSandboxDeployClaim } from "./sandbox-deploy-guard.ts";
import type {
  AcceptProposalInput,
  ApplyBatchOutcome,
  ApplyOpsInput,
  AuthorAttribution,
  ConflictDetail,
  ConflictErrorPayload,
  ImportBundleInput,
  InterveningOpRecord,
  PinnedNodeOutput,
  ProjectStatePayload,
  RejectProposalInput,
  RevertInput,
  RevisionHistoryPayload,
  RevisionSummary,
  SemanticDiffPayload,
  SnapshotRecord,
  StudioApiEnv,
} from "./blueprint-do.ts";

import { computeSecretKeyHint, decryptSecretValue, deriveAesGcmVaultKey, encryptSecretValue } from "./secrets-vault.ts";
import type { SealedSecretRecord } from "./secrets-vault.ts";
import type { DeployContext } from "./deploy/context.ts";
import { accountPlanProbeCache } from "./deploy/account-plan-cache.ts";
import { StudioDeployRefusal } from "./deploy/refusal.ts";
export { StudioDeployRefusal };
import {
  CLOUDFLARE_API_TOKENS_DASHBOARD_URL,
  DeployTokenVaultError,
  STUDIO_ONBOARDING_STEPS,
  computeOnboardingFunnelAnalytics,
  computeTokenLast4,
  createStudioTokenResolver,
  createTokenVault,
  decryptToken,
  generateTokenRef,
  generateUuidV7,
  getDeployTokenMetadata,
  listDeployTokenAuditLog,
  listOnboardingFunnelEvents,
  listOrgDeployTokens,
  listProjectDeployEnvironments,
  listStudioOnboardingEvents,
  markDeployTokenVerificationStatus,
  recordOnboardingFunnelEvent,
  recordStudioOnboardingEvent,
  revokeDeployToken,
  sealDeployToken,
  upsertProjectDeployEnvironments,
} from "./security/token-vault.ts";
import type {
  DeployTokenAuditEntry,
  DeployTokenMetadata,
  DeployTokenStatus,
  DeployTokenVaultErrorCode,
  OnboardingFunnelAnalyticsReport,
  OnboardingFunnelEvent,
  OnboardingFunnelStep,
  ProjectEnvironmentTargetRecord,
  RevokeDeployTokenOptions,
  RevokeDeployTokenResult,
  SealDeployTokenInput,
  StudioOnboardingEvent,
  StudioOnboardingStep,
  StudioTokenVault,
  TokenKekConfig,
  TokenResolutionContext,
  TokenResolver,
} from "./security/token-vault.ts";
import { STARTER_TEMPLATES, getStarterTemplate, instantiateStarterTemplateForProject, listStarterTemplates } from "./templates.ts";
import type { StarterTemplateDescriptor, StarterTemplateId } from "./templates.ts";
import {
  BETA_PARTNER_TYPES,
  BetaPartnerTypeSchema,
  CohortPartnerSeedInputSchema,
  CohortPartnerSessionTelemetrySchema,
  CohortProvisionRequestSchema,
  DEFAULT_COHORT_1_PARTNERS,
  computeCohortBetaMetrics,
  provisionBetaCohortPartners,
  validateCohort1Composition,
} from "./beta-readiness.ts";
import type {
  BetaPartnerType,
  BetaReadinessReport,
  CohortCompositionValidationResult,
  CohortPartnerSeedInput,
  CohortPartnerSessionTelemetry,
  CohortProvisionRequest,
  ProvisionedCohortPartnerRecord,
} from "./beta-readiness.ts";
import {
  ByocCloudflareTarget,
  HostedSandboxTarget,
  PlatformSandboxDeployTargetSchema,
  SANDBOX_D1_MAX_BYTES,
  SANDBOX_D1_MAX_ROWS,
  SANDBOX_DAILY_REQUEST_LIMIT,
  SANDBOX_OUTBOUND_RPM_LIMIT,
  SANDBOX_TTL_DAYS,
  SANDBOX_TTL_MS,
  SandboxDispatchPlatform,
  SandboxGuardrailError,
  analyzeSqlMigrations,
  assertNoLivePaymentCredential,
  buildCloudflareTokenTemplateUrl,
  checkEnvironmentDrift,
  computeDeployPlan,
  computeRollbackPlan,
  createHostedSandboxProvisioner,
  createSandboxDispatcher,
  createSandboxOutboundFetch,
  inspectOutboundPaymentAndSsrf,
  isLivePaymentCredential,
  verifyCloudflareToken,
  wrapSandboxD1WithStorageCap,
} from "../../../packages/deploy/src/target.ts";

import type { StatusFetchDeps } from "./connected-projects.ts";
import {
  getStudioControlPlane,
  getStudioFakeControlPlane,
  getStudioVerificationClient,
  studioDeployClientMode,
  StudioDeployClientConfigError,
} from "./deploy-client.ts";
import type { StudioDeployClientEnv, StudioDeployOptions } from "./deploy-client.ts";
export { getStudioControlPlane, getStudioFakeControlPlane, getStudioVerificationClient, studioDeployClientMode, StudioDeployClientConfigError };
export type { StudioDeployClientEnv, StudioDeployOptions };
export { requireTelemetrySecret, studioTelemetryScope };
export { accountPlanProbeCache };
export { pruneExpiredSandboxes } from "./sandbox-prune.ts";
export type { PruneExpiredSandboxesResult } from "./sandbox-prune.ts";
export type { StudioSandboxSummary } from "./sandbox-summary.ts";
export { getIntegrationOAuthConfig } from "./connection-oauth.ts";
export { defaultStudioRuntimeExecutors, studioExecutorsFor } from "./run-support.ts";
export { getProjectAssembleCount, getStudioSandboxPlatform, resetStudioDeployTestState, studioSandboxPlatformFor };
import type {
  BlueprintDriftReport,
  CloudflareTokenTemplateMetadata,
  CloudflareTokenVerificationReport,
  CurrentBlueprintHashes,
  DeployEnvName,
  DeployPlan,
  DeployPlanAction,
  DeployPlanBlocker,
  DeployPlanEnvironmentState,
  DeployPlanSecretCheck,
  DeployPlanSecretRequirement,
  DeployTarget,
  DestructiveMigrationWarning,
  DriftReport,
  ExpectedDeploymentState,
  HostedSandboxProvisioner,
  OutOfBandDriftItem,
  PlatformSandboxDeployTarget,
  ProvisionerApplyResult,
  ProvisionerMigrationItem,
  ProvisionerPlanResult,
  RollbackPlanSnapshot,
} from "../../../packages/deploy/src/target.ts";
import type { CloudflareAnalyticsSnapshot } from "@tangebricks/telemetry";
import type { SpecFetchDeps } from "./integration-import.ts";

export interface StudioApiAppOptions {
  /** Executors for workflow runs, rehearsals and reruns. Tests inject fakes here; the default has none. */
  readonly executors?: Executors;
  /**
   * How the real Cloudflare client reaches Cloudflare and bundles what it uploads (story R53). Default: global fetch and no
   * bundler. Tests pass a fake Cloudflare's fetch; the live proof script passes the real fetch and the Node bundler.
   */
  readonly deploy?: StudioDeployOptions;
  /**
   * Story 2.14: how a connected project's status endpoint is reached. Default: the global fetch through the sdk's egress
   * guard with its DNS-over-HTTPS resolver. Tests pass a stub fetch and an offline resolver. Analytics Engine queries go
   * through `deploy.fetch`, like every other Cloudflare call.
   */
  readonly connectedProjects?: StatusFetchDeps;
  /**
   * Story 6.13: how an API spec URL is fetched for an import. Default: the global fetch through the sdk's egress guard
   * with its DNS-over-HTTPS resolver. Tests pass a stub fetch and an offline resolver.
   */
  readonly integrationImport?: SpecFetchDeps;
  /**
   * Story 6.1: the brick catalog this Studio serves (its "current release"): what it assembles with and what a deployed
   * lock is compared with for upgrades. Default: the catalog shipped with Studio. The live upgrade drill boots Studio on
   * release A's catalog, then on release B's, over the same Studio state.
   */
  readonly catalog?: Catalog;
  /**
   * Story 8.10: the clock (ms) the sandbox deploy's step and deploy times are read from. Default: Date.now. Tests pass a
   * stepping clock to check the recorded durations exactly.
   */
  readonly clock?: () => number;
}

export {
  BlueprintDO,
  SandboxDO,
  CLOUDFLARE_API_TOKENS_DASHBOARD_URL,
  DeployTokenVaultError,
  STARTER_TEMPLATES,
  STUDIO_API_MIGRATION_SQL,
  STUDIO_ONBOARDING_STEPS,
  authorizeProjectAccess,
  buildCloudflareTokenTemplateUrl,
  canManageOrg,
  canMutateProject,
  canReadProject,
  computeOnboardingFunnelAnalytics,
  computeSecretKeyHint,
  computeTokenLast4,
  createStudioAuthAndOrgRoutes,
  createStudioBetterAuth,
  createStudioTokenResolver,
  createTokenVault,
  decryptSecretValue,
  decryptToken,
  deriveAesGcmVaultKey,
  encryptSecretValue,
  ensureDefaultTestAuth,
  ensureStudioD1Schema,
  generateBatchSummary,
  generateTokenRef,
  generateUuidV7,
  getDeployTokenMetadata,
  getStarterTemplate,
  instantiateStarterTemplateForProject,
  listDeployTokenAuditLog,
  listOnboardingFunnelEvents,
  listOrgDeployTokens,
  listProjectDeployEnvironments,
  listStarterTemplates,
  listStudioOnboardingEvents,
  markDeployTokenVerificationStatus,
  normalizeOrgRole,
  normalizeStudioAuthHeaders,
  parseTokenScopes,
  recordOnboardingFunnelEvent,
  recordStudioAuditLog,
  recordStudioOnboardingEvent,
  resolveStudioAuthSession,
  resolveStudioCaller,
  revokeDeployToken,
  sealDeployToken,
  upsertProjectDeployEnvironments,
  verifyCloudflareToken,
  analyzeSqlMigrations,
  checkEnvironmentDrift,
  computeDeployPlan,
  computeRollbackPlan,
  DEFAULT_CATALOG_VERSION,
  computeArtifactHashes,
  computeBuildHash,
  computeCodeHash,
  computeGraphHash,
  canonicalCodePayload,
  canonicalGraphPayload,
  computeBlueprintBuildHash,
  computeBlueprintCodeHash,
  computeBlueprintGraphHash,
  evaluateProposalSelection,
  summarizeProposalOps,
  BETA_PARTNER_TYPES,
  BetaPartnerTypeSchema,
  CohortPartnerSeedInputSchema,
  CohortPartnerSessionTelemetrySchema,
  CohortProvisionRequestSchema,
  DEFAULT_COHORT_1_PARTNERS,
  computeCohortBetaMetrics,
  provisionBetaCohortPartners,
  validateCohort1Composition,
  ByocCloudflareTarget,
  HostedSandboxTarget,
  PlatformSandboxDeployTargetSchema,
  SANDBOX_D1_MAX_BYTES,
  SANDBOX_D1_MAX_ROWS,
  SANDBOX_DAILY_REQUEST_LIMIT,
  SANDBOX_OUTBOUND_RPM_LIMIT,
  SANDBOX_TTL_DAYS,
  SANDBOX_TTL_MS,
  SandboxDispatchPlatform,
  SandboxGuardrailError,
  assertNoLivePaymentCredential,
  createHostedSandboxProvisioner,
  createSandboxDispatcher,
  createSandboxOutboundFetch,
  inspectOutboundPaymentAndSsrf,
  isLivePaymentCredential,
  wrapSandboxD1WithStorageCap,
};
export type {
  BetaPartnerType,
  BetaReadinessReport,
  CohortCompositionValidationResult,
  CohortPartnerSeedInput,
  CohortPartnerSessionTelemetry,
  CohortProvisionRequest,
  ProvisionedCohortPartnerRecord,
  HostedSandboxProvisioner,
  PlatformSandboxDeployTarget,
};
export type { ActivityFeedEventPayload, ActivityFeedPayload } from "./routes/activity.ts";
export type {
  AcceptProposalInput,
  ArtifactHashes,
  BlueprintDriftReport,
  CompositeBuildHashInput,
  CloudflareTokenTemplateMetadata,
  CloudflareTokenVerificationReport,
  CurrentBlueprintHashes,
  DeployEnvName,
  DeployPlan,
  DeployPlanAction,
  DeployPlanBlocker,
  DeployPlanEnvironmentState,
  DeployPlanSecretCheck,
  DeployPlanSecretRequirement,
  DeployTarget,
  DestructiveMigrationWarning,
  DriftReport,
  ExpectedDeploymentState,
  OutOfBandDriftItem,
  ProposalActor,
  ProposalRecord,
  ProposalSelectionEvaluation,
  ProposalStatus,
  ProvisionerApplyResult,
  ProvisionerMigrationItem,
  ProvisionerPlanResult,
  RejectProposalInput,
  RollbackPlanSnapshot,
  DeployTokenAuditEntry,
  DeployTokenMetadata,
  DeployTokenStatus,
  DeployTokenVaultErrorCode,
  OnboardingFunnelAnalyticsReport,
  OnboardingFunnelEvent,
  OnboardingFunnelStep,
  ProjectEnvironmentTargetRecord,
  RevokeDeployTokenOptions,
  RevokeDeployTokenResult,
  SealDeployTokenInput,
  SealedSecretRecord,
  StarterTemplateDescriptor,
  StarterTemplateId,
  StudioOnboardingEvent,
  StudioOnboardingStep,
  StudioTokenVault,
  TokenKekConfig,
  TokenResolutionContext,
  TokenResolver,
  ApplyBatchOutcome,
  ApplyOpsInput,
  AuthorAttribution,
  ConflictDetail,
  ConflictErrorPayload,
  ImportBundleInput,
  InterveningOpRecord,
  PinnedNodeOutput,
  ProjectStatePayload,
  RevertInput,
  RevisionHistoryPayload,
  RevisionSummary,
  SemanticDiffPayload,
  SnapshotRecord,
  StudioApiEnv,
  StudioAuditLogInput,
  StudioAuthSession,
  StudioAuthUser,
  StudioCaller,
  StudioOrgRole,
  StudioOrgRoleInput,
};

function createOrgScopedBlueprintClient(env: StudioApiEnv, orgId: string, role: StudioOrgRole, create: boolean): BlueprintClient {
  const baseClient = createDurableObjectBlueprintClient(env.BLUEPRINT_DO);
  return {
    getProject: (project, revision) => baseClient.getProject(project, revision),
    async applyOps(input) {
      const stub = getBlueprintStub(env, input.project);
      const res = await stub.fetch("http://blueprint-do/ops", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-studio-caller-role": role,
        },
        body: JSON.stringify({
          ...input,
          orgId,
          callerRole: role,
          create,
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status === 200) {
        return {
          ok: true,
          status: 200,
          data: body as unknown as Awaited<ReturnType<BlueprintClient["applyOps"]>> & {
            ok: true;
          } extends { data: infer D }
            ? D
            : never,
        };
      }
      if (res.status === 409 && (body.error as { code?: string } | undefined)?.code === "CONFLICT") {
        return {
          ok: false,
          status: 409,
          error: body.error as never,
        };
      }
      return {
        ok: false,
        status: 422,
        error: refusalAsIssues(body.error) as never,
      };
    },
    async revertToRevision(input) {
      const stub = getBlueprintStub(env, input.project);
      const res = await stub.fetch("http://blueprint-do/revert", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-studio-caller-role": role,
        },
        body: JSON.stringify({
          ...input,
          orgId,
          callerRole: role,
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status === 200) {
        return {
          ok: true,
          status: 200,
          data: body as never,
        };
      }
      if (res.status === 409 && (body.error as { code?: string } | undefined)?.code === "CONFLICT") {
        return {
          ok: false,
          status: 409,
          error: body.error as never,
        };
      }
      return {
        ok: false,
        status: 422,
        error: refusalAsIssues(body.error) as never,
      };
    },
  };
}

/** Routes authenticated by their own signature (HMAC), not by a session cookie: exempt from the CSRF Origin check. */
const STUDIO_SIGNED_INGRESS_PATHS: ReadonlyArray<string | RegExp> = [
  "/api/webhooks/in/",
  "/api/webhooks/ingress/",
  /^\/api\/projects\/[^/]+\/telemetry\/webhook$/,
];

export function createStudioApiApp(appOptions: StudioApiAppOptions = {}) {
  const app = new Hono<{ Bindings: StudioApiEnv }>();
  const catalog: Catalog = appOptions.catalog ?? shippedCatalog;
  // Story 6.3: the lock of each build (by project and build hash), read once.
  const buildLockCache = new Map<string, ProjectLock | null>();

  /** Story 11.25: assembled schemas by project and blueprint version, so a run or a read does not assemble again. */
  const assembledSchemaCache = new Map<string, AssembledSchema | null>();
  const dataSchemas: ProjectDataSchemas = { catalog, assembledSchemaCache };
  const deployContext: DeployContext = { catalog, appOptions, buildLockCache };

  // Studio keeps an HMAC of each Worker secret in its own state (secretHashes). It is bookkeeping, never part of an answer:
  // every JSON response from the API and MCP routes has the key removed, wherever it sits.
  app.use("*", async (c, next) => {
    await next();
    const path = c.req.path;
    if (!(path.startsWith("/api/") || path === "/mcp")) return;
    const type = c.res.headers.get("content-type") ?? "";
    if (!type.includes("application/json") || (c.res.ok && EXPORT_PATH.test(c.req.path))) return; // that one is written while it is read
    const text = await c.res.clone().text();
    if (!text.includes("secretHashes")) return;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return;
    }
    const strip = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(strip);
      if (value && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .filter(([k]) => k !== "secretHashes")
            .map(([k, v]) => [k, strip(v)]),
        );
      }
      // MCP answers carry tool results as JSON text
      if (typeof value === "string" && value.includes("secretHashes") && value.trimStart().startsWith("{")) {
        try {
          return JSON.stringify(strip(JSON.parse(value)));
        } catch {
          return value;
        }
      }
      return value;
    };
    const headers = new Headers(c.res.headers);
    headers.delete("content-length");
    c.res = new Response(JSON.stringify(strip(body)), { status: c.res.status, statusText: c.res.statusText, headers });
  });

  app.onError((err, c) => {
    if (typeof (err as { getResponse?: unknown }).getResponse === "function") {
      return (err as unknown as { getResponse: () => Response }).getResponse();
    }
    if (isOwnerDeleted(err)) return c.json({ error: OWNER_DELETED }, 410); // Story 16.8
    console.error(err);
    return c.text("Internal Server Error", 500);
  });

  app.route("/", createHealthzRoutes()); // before everything that needs a session or the tables

  app.use("*", waitForWholeBody(STUDIO_SIGNED_INGRESS_PATHS));
  app.use("*", oneSchemaCheckPerRequest);
  app.use("*", auditAddressCodes);

  // Story 0.14: CSRF (Origin check on cookie-authenticated writes) and the CORS allow-list (PX_ALLOWED_ORIGINS) for
  // every route. Signed webhook ingress keeps its own signature check and is not Origin-checked.
  app.use("*", createHttpGuard({ exemptPaths: STUDIO_SIGNED_INGRESS_PATHS }));

  app.route("/", createClosedGate()); // story 16.10: while Studio is closed only signing in and operators get further
  // AD-V8: a consumed approval whose action failed is given back (approval-gate.ts).
  app.route("/", createSignUpRoutes()); // in front: it may refuse any change (an unconfirmed address, stopped deploys)
  app.route("/", createApprovalReleaseMiddleware());

  // Story 11.18: a sandbox deploy's running claim that the deploy never started is given back (sandbox-deploy-guard.ts).
  app.use("/api/projects/:project/sandbox/deploy", releaseUnstartedSandboxDeployClaim);
  app.use("/api/projects/:project/environments/:envName/rollback", releaseEnvironmentClaim);

  // Mount Better Auth (/api/auth/*) and Organizations / Members / MCP Tokens (/api/orgs/*)
  app.route("/", createStudioAuthAndOrgRoutes({ sandboxPlatformFor: studioSandboxPlatformFor }));
  // Story 11.17: project routes added since index.ts stopped growing (routes/projects.ts: the rename).
  app.route("/", createProjectRoutes({ sandboxPlatformFor: studioSandboxPlatformFor }));
  // Story 12.2: push subscriptions (routes/push.ts).
  app.route("/", createPushRoutes());

  // Studio MCP endpoint (/mcp and /api/mcp) enforcing scoped MCP tokens, org isolation, RBAC, and audit log
  const handleStudioMcp = async (c: { req: { raw: Request }; env: StudioApiEnv }) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: resolved.error.message, data: resolved.error },
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": 'Bearer realm="mcp"',
          },
        },
      );
    }

    let message: Record<string, unknown>;
    try {
      message = (await c.req.raw.json()) as Record<string, unknown>;
      if (message === null) throw new Error("null is no message");
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, { status: 400 });
    }

    const id = (message.id as string | number | null) ?? null;
    const method = message.method;
    // Story R55: a notification (no id, nothing to answer) is accepted with 202 and no body, as the Streamable HTTP
    // transport requires; the MCP clients (Claude Code, the protocol SDK) send notifications/initialized after initialize.
    if (typeof method === "string" && method.startsWith("notifications/") && !("id" in message)) {
      return new Response(null, { status: 202 });
    }
    const params = typeof message.params === "object" && message.params !== null ? (message.params as Record<string, unknown>) : {};

    if (method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: studioMcpInitializeResult(resolved.caller),
      });
    }

    if (method === "ping") {
      return Response.json({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { tools: studioMcpToolList(resolved.caller) },
      });
    }

    if (method === "tools/call") {
      const caller = resolved.caller;
      const name = typeof params.name === "string" ? params.name : "";
      let rawArgs =
        typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      // Story 0.15: an MCP token's tool project defaults to the token's project, so a call without `project` still
      // runs against (and is authorised for) that one project only.
      if (caller.kind === "mcp_token" && !("project" in rawArgs)) {
        rawArgs = { ...rawArgs, project: caller.projectId };
      }
      const targetProject: string | undefined =
        typeof rawArgs.project === "string" ? rawArgs.project : caller.kind === "mcp_token" ? caller.projectId : undefined;

      if (name === "get_history") {
        if (!targetProject) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: "Invalid arguments: project is required" }],
              isError: true,
            },
          });
        }
        const authz = await authorizeProjectAccess(c.env.STUDIO_DB, caller, targetProject, "read");
        if (!authz.ok) {
          return Response.json(
            {
              jsonrpc: "2.0",
              id,
              error: authz.error,
            },
            { status: authz.status },
          );
        }
        const stub = getBlueprintStub(c.env, targetProject);
        const revRes = await stub.fetch(`http://blueprint-do/revisions?project=${encodeURIComponent(targetProject)}`, { method: "GET" });
        const revBody = await revRes.text();
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: revBody }],
          },
        });
      }
      const isRevertAlias = name === "apply_ops" && ("revertTo" in rawArgs || "targetRevision" in rawArgs) && !("ops" in rawArgs);
      const tool = isRevertAlias
        ? revertToRevisionTool
        : (ALL_TOOLS.find((t) => t.name === name) ?? (name === "revert_to_revision" ? revertToRevisionTool : undefined));

      if (!tool) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        });
      }

      const origin = (() => {
        try {
          return new URL(c.req.raw.url).origin;
        } catch {
          return "https://studio.tangebricks.local";
        }
      })();
      const studioRequest: StudioRequestFn = async (path, init) => {
        const url = new URL(path, origin);
        const headers = new Headers(c.req.raw.headers);
        if (init?.headers) {
          const extra = new Headers(init.headers);
          extra.forEach((v, k) => headers.set(k, v));
        }
        // Story 0.15: the organization comes from the verified caller and the project, never from a client header.
        headers.delete("x-org-id");
        headers.delete("content-length");
        return app.fetch(
          new Request(url.toString(), {
            method: init?.method ?? "GET",
            headers,
            ...(init?.body !== undefined ? { body: init.body } : {}),
          }),
          c.env,
        );
      };

      const mode = tool.readOnly ? "read" : isRevertAlias || !FIRST_WRITE_TOOLS.has(name) ? "mutate" : "create";
      const requiredScope: StudioMcpScope = name === "deploy_apply" ? "deploy" : name === "request_connection" ? "connect" : "edit";

      if (targetProject === undefined && mode !== "read") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "Invalid arguments: project is required" }],
            isError: true,
          },
        });
      }

      // Every call that names (or defaults to) a project is authorised for it. A session caller's read-only call with
      // no project reaches the catalog only: its blueprint client is pinned to no project.
      let authzOrgId: string | null = null;
      let authzRole: StudioOrgRole | null = null;
      let authzExists = true;
      if (targetProject !== undefined) {
        const authz = await authorizeProjectAccess(c.env.STUDIO_DB, caller, targetProject, mode, undefined, requiredScope);

        if (!authz.ok) {
          if (mode !== "read") {
            await recordStudioAuditLog(c.env.STUDIO_DB, {
              orgId: authz.orgId,
              projectId: targetProject,
              actorType: caller.author.type,
              actorId: caller.author.id,
              action: `mcp.${name}`,
              status: "forbidden",
              details: {
                code: authz.error.code,
                message: authz.error.message,
                role: authz.role,
              },
            });
          }
          return Response.json(
            {
              jsonrpc: "2.0",
              id,
              error: authz.error,
            },
            { status: authz.status },
          );
        }
        authzOrgId = authz.orgId;
        authzRole = authz.role;
        authzExists = authz.exists;
      }

      const effectiveArgs = isRevertAlias
        ? {
            project: rawArgs.project,
            targetRevision: rawArgs.revertTo ?? rawArgs.targetRevision,
            ...(rawArgs.baseRevision !== undefined ? { baseRevision: rawArgs.baseRevision } : {}),
            ...(rawArgs.approvalId !== undefined ? { approvalId: rawArgs.approvalId } : {}),
          }
        : rawArgs;

      const checked = checkArguments(tool, effectiveArgs);
      if (!checked.ok) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Invalid arguments: ${checked.message}` }],
            isError: true,
          },
        });
      }

      let mcpRevertLease: { orgId: string; projectId: string; approvalId: string; consumedAt: string } | null = null;
      let approvedRevision: number | null = null;
      // AD-V8: an MCP token's revert (revert_to_revision or the apply_ops `revertTo` alias) needs a Studio approval.
      // The tool applies the revert through the blueprint client, so the gate runs here, keyed on the verified caller.
      if (tool === revertToRevisionTool && caller.kind === "mcp_token" && targetProject !== undefined && authzOrgId !== null) {
        const revertArgs = checked.value as unknown as { targetRevision: number; approvalId?: string };
        const revertBinding = await revertApprovalBinding(c.env, targetProject, revertArgs.targetRevision);
        approvedRevision = revertBinding.blueprintRev;
        const gate = await requireApproval(
          c.env.STUDIO_DB,
          caller,
          {
            orgId: authzOrgId,
            projectId: targetProject,
            action: "revert",
            target: String(revertArgs.targetRevision),
            ...revertBinding,
          },
          revertArgs.approvalId,
          { inbox: inboxTargetOf(c) },
        );
        if (gate.ok && gate.approvalId && gate.consumedAt) {
          mcpRevertLease = { orgId: authzOrgId, projectId: targetProject, approvalId: gate.approvalId, consumedAt: gate.consumedAt };
        }
        if (!gate.ok) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ ...gate.body, project: targetProject }) }],
              isError: true,
            },
          });
        }
      }

      const blueprintClient = pinBlueprintClient(
        authzOrgId !== null && authzRole !== null
          ? createOrgScopedBlueprintClient(c.env, authzOrgId, authzRole, !authzExists)
          : createDurableObjectBlueprintClient(c.env.BLUEPRINT_DO),
        targetProject ?? null,
      );
      // The author is the verified caller only: the session user, or the MCP token on behalf of its user. Request
      // headers (`x-mcp-client-*`) and the body cannot set it.
      const author: BlueprintAuthor = {
        type: caller.author.type,
        id: caller.author.id,
        ...(caller.author.client ? { client: caller.author.client } : {}),
        ...(caller.author.onBehalfOf ? { onBehalfOf: caller.author.onBehalfOf } : {}),
      };

      const mcpDb = c.env.STUDIO_DB;
      await ensureStudioD1Schema(mcpDb);
      let toolResult: { text: string; isError: boolean };
      try {
        toolResult = await tool.run(
          {
            db: mcpDb,
            catalog,
            blueprint: holdRevertTo(blueprintClient, approvedRevision),
            author,
            studioRequest,
            ...(targetProject !== undefined ? { scopeProject: targetProject } : {}),
            baseUrl: origin,
            // AD-V8: keyed on the verified caller kind; a Studio session user is the reviewer and is not gated.
            reviewRequired: caller.kind !== "session",
            ...(authzOrgId !== null
              ? {
                  hasLiveProduction: (project: string) => projectHasLiveProduction(c.env, authzOrgId as string, project),
                }
              : {}),
          },
          checked.value,
        );
      } catch (error) {
        // AD-V8: a revert that threw after its approval was consumed gives the approval back for the same retry.
        if (mcpRevertLease) {
          await releaseApproval(c.env.STUDIO_DB, caller, { ...mcpRevertLease, reason: "the revert threw" }, { inbox: inboxTargetOf(c) });
        }
        if (error instanceof ProjectOutOfScopeError) {
          return Response.json(
            {
              jsonrpc: "2.0",
              id,
              error: { code: "FORBIDDEN_PROJECT", message: error.message },
            },
            { status: 403 },
          );
        }
        throw error;
      }

      // AD-V8: a revert that failed after its approval was consumed gives the approval back for the same retry.
      if (mcpRevertLease && toolResult.isError) {
        await releaseApproval(c.env.STUDIO_DB, caller, { ...mcpRevertLease, reason: "the revert failed" }, { inbox: inboxTargetOf(c) });
      }

      // Story 8.14 review: an agent's suggested change made here goes to the blueprint directly, not through the proposals
      // route, so the project.proposal.create row that route writes for a suggestion is written here, in the same shape.
      if (name === "apply_ops" && !toolResult.isError && authzOrgId !== null && targetProject !== undefined) {
        const proposed = (() => {
          try {
            return JSON.parse(toolResult.text) as { proposalId?: unknown; revision?: unknown };
          } catch {
            return null;
          }
        })();
        if (proposed && typeof proposed.proposalId === "string" && proposed.proposalId.length > 0) {
          await recordedAfter(() =>
            recordStudioAuditLog(c.env.STUDIO_DB, {
              orgId: authzOrgId,
              projectId: targetProject,
              actorType: author.type,
              actorId: author.id,
              action: "project.proposal.create",
              status: "succeeded",
              details: {
                httpStatus: 200,
                proposalId: proposed.proposalId,
                baseRevision: typeof proposed.revision === "number" ? proposed.revision : null,
                ...(author.client ? { client: author.client } : {}),
              },
            }),
          );
        }
      }

      if (mode !== "read" && authzOrgId !== null) {
        await recordedAfter(() =>
          recordStudioAuditLog(c.env.STUDIO_DB, {
            orgId: authzOrgId,
            projectId: targetProject ?? null,
            actorType: author.type,
            actorId: author.id,
            action: `mcp.${name}`,
            status: toolResult.isError ? "refused" : "succeeded",
            details: {
              isError: toolResult.isError,
              ...(author.client ? { client: author.client } : {}),
            },
          }),
        );
      }

      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: toolResult.text }],
          ...(toolResult.isError ? { isError: true } : {}),
        },
      });
    }

    return Response.json({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  };

  app.post("/mcp", handleStudioMcp);
  app.post("/api/mcp", handleStudioMcp);
  // Story R55: one POST endpoint with no server-to-client stream or sessions, so GET (the SSE stream) and DELETE (session
  // end) are 405, as packages/mcp-server answers them; a client then carries on over POST alone. The caller is checked
  // first, so an unauthenticated request gets the same 401 as every other control-plane route.
  const mcpMethodNotAllowed = async (c: { req: { raw: Request }; env: StudioApiEnv }) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: resolved.error.message, data: resolved.error } }), {
        status: 401,
        headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="mcp"' },
      });
    }
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  };
  app.get("/mcp", mcpMethodNotAllowed);
  app.delete("/mcp", mcpMethodNotAllowed);
  app.get("/api/mcp", mcpMethodNotAllowed);
  app.delete("/api/mcp", mcpMethodNotAllowed);

  // The catalog, the starter templates and the list of projects: routes/project-list.ts
  app.route("/", createProjectListRoutes({ catalog, app }));

  // Revisions, diff, revert, export, import, snapshots and the live socket: routes/project-history.ts
  app.route("/", createProjectHistoryRoutes({ catalog }));

  // Ops, the import of your own API, and proposals with their accept and reject: routes/changes.ts
  app.route("/", createChangeRoutes({ catalog, appOptions }));

  // Approval requests: the list, approve and reject (routes/approvals.ts).
  app.route("/", createApprovalRoutes());

  // A project's activity feed (routes/activity.ts).
  app.route("/", createActivityRoutes());

  // A project's build at its current revision, made and read (routes/build.ts).
  app.route("/", createBuildRoutes({ catalog }));

  // A project's sealed secrets: list, seal or rotate, delete (routes/secrets.ts).
  app.route("/", createSecretRoutes());

  // The OAuth sign-in of a connection: start and callback (routes/connection-oauth.ts).
  app.route("/", createConnectionOAuthRoutes({ dataSchemas }));
  app.route("/", createOAuthClientRoutes()); // the organization's OAuth clients that sign-in uses

  // A project's connections: list, save, test, sign in again, delete, and requests for one (routes/connections.ts).
  app.route("/", createConnectionRoutes({ dataSchemas }));

  // A project's telemetry: webhook, events, reconcile (routes/telemetry.ts).
  app.route("/", createTelemetryRoutes());

  // Testing one step of a workflow (routes/test-step.ts).
  app.route("/", createTestStepRoutes({ catalog, appOptions, dataSchemas }));

  // Workflow runs: start one, the history, prune, and one run (routes/runs.ts).
  app.route("/", createRunRoutes({ catalog, appOptions, dataSchemas, app }));

  // Pinned step outputs of a workflow: list, pin, unpin (routes/test-step.ts).
  app.route("/", createPinRoutes());

  // Running a workflow again from one of its steps (routes/runs.ts).
  app.route("/", createRerunRoutes({ catalog, appOptions, dataSchemas, app }));

  // An organization's stored Cloudflare tokens: save, list, audit, revoke, and the connect funnel (routes/cloudflare-tokens.ts).
  app.route("/", createCloudflareTokenRoutes());

  // Onboarding events and their funnel, the beta cohort and its metrics (routes/onboarding.ts).
  app.route("/", createOnboardingRoutes());

  // Connecting a Cloudflare token: verify and save, and Re-check (routes/cloudflare-token-connect.ts).
  app.route("/", createCloudflareTokenConnectRoutes(appOptions));
  app.route("/", createCloudflareSignInRoutes(appOptions));

  // Story 2.14: connected projects (routes/connected-projects.ts).
  app.route("/", createConnectedProjectRoutes(appOptions));

  // The environments of an organization and of a project, a deploy's plan and its upgrades (routes/environments.ts).
  app.route("/", createEnvironmentRoutes(deployContext));

  // Deploying, promoting and the past deployments (routes/environment-deploy.ts).
  app.route("/", createEnvironmentDeployRoutes(deployContext));

  // --- Epic 9 (CP9): Hosted Sandbox Target, 7-Day TTL Reaper, and Move to BYOC Promotion ---

  // Pruning expired sandboxes, a project's sandbox, its test store and its app's data (routes/sandbox.ts).
  app.route("/", createSandboxRoutes({ dataSchemas }));

  // Deploying to the hosted sandbox (routes/sandbox-deploy.ts).
  app.route("/", createSandboxDeployRoutes({ catalog, appOptions, dataSchemas }));

  // Moving a sandbox to the organization's own Cloudflare account (routes/sandbox-move.ts).
  app.route("/", createSandboxMoveRoutes(deployContext));

  // Comparing an environment with what runs in Cloudflare (routes/environment-drift.ts).
  app.route("/", createEnvironmentDriftRoutes(deployContext));

  // Rolling an environment back, with or without its data (routes/environment-rollback.ts).
  app.route("/", createEnvironmentRollbackRoutes(deployContext));

  // A project's data browser, ledger, data audit log and seed (routes/data-browser.ts).
  app.route("/", createDataBrowserRoutes({ dataSchemas }));

  // Story 6.3: an environment's structured logs (routes/logs.ts).
  app.route("/", createLogRoutes());

  const cloudflareAnalyticsSnapshotsByEnv = new Map<string, CloudflareAnalyticsSnapshot>();

  // An environment's health and metrics (routes/health.ts).
  app.route("/", createHealthRoutes({ cloudflareAnalyticsSnapshotsByEnv }));

  // A project's OpenAPI document (routes/openapi.ts).
  app.route("/", createOpenApiRoutes({ catalog }));

  // Story 8.2: a project's audit log and its retention and redaction settings (routes/project-settings.ts).
  app.route("/", createProjectSettingsRoutes());
  app.route("/", createEnvironmentRepairRoutes());

  return app;
}

export const app = createStudioApiApp();
export default app;
