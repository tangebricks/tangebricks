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
import { auditAddressCodes } from "./audit-address.ts";
import { createEnvironmentDeployRoutes } from "./routes/environment-deploy.ts";
import { createEnvironmentDriftRoutes } from "./routes/environment-drift.ts";
import { createEnvironmentRollbackRoutes } from "./routes/environment-rollback.ts";
import { createEnvironmentRoutes } from "./routes/environments.ts";
import { createEnvironmentRepairRoutes } from "./routes/environment-repair.ts";
import { createCloudflareTokenConnectRoutes } from "./routes/cloudflare-token-connect.ts";
import { createCloudflareSignInRoutes } from "./routes/cloudflare-sign-in.ts";
import { createApprovalReleaseMiddleware } from "./approval-gate.ts";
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
import { createMcpRoutes } from "./routes/mcp.ts";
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
import { createProjectHistoryRoutes } from "./routes/project-history.ts";
import { createProjectSettingsRoutes } from "./routes/project-settings.ts";
import { createPushRoutes } from "./routes/push.ts";
import { createRerunRoutes, createRunRoutes } from "./routes/runs.ts";
import { createSandboxDeployRoutes } from "./routes/sandbox-deploy.ts";
import { createSandboxMoveRoutes } from "./routes/sandbox-move.ts";
import { createSandboxRoutes } from "./routes/sandbox.ts";
import { createSecretRoutes } from "./routes/secrets.ts";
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
import type { StudioAuditLogInput, StudioAuthSession, StudioAuthUser, StudioCaller, StudioOrgRole, StudioOrgRoleInput } from "./auth.ts";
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

  // Studio's MCP endpoint, /mcp and /api/mcp (routes/mcp.ts).
  app.route("/", createMcpRoutes({ catalog, app }));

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
