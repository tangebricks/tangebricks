export { assemble, checkBrickConfig, checkSettingsUpgrade } from "./assemble.ts";
export type { AssembleResult, SettingUpgradeAdded, SettingsUpgradeResult } from "./assemble.ts";
export { entityApiContextOf, generateOpenApiSpec } from "./openapi.ts";
export { reservedRouteNames } from "./entity-runtime.ts";
export { withEntityReadiness } from "./readyz-entities.ts";
export { PROJECT_INTEGRATIONS_FILE, looksLikeCredentialValue, projectIntegrationManifests, withProjectIntegrations } from "./project-integrations.ts";
export { enabledSchedules, settingConditionHolds } from "./schedules.ts";
export type { ScheduleSettingCondition } from "./schedules.ts";
export type { OpenApiSpec, OrderedBrickInput } from "./openapi.ts";
export {
  BINDING_TYPES,
  BRICK_CATEGORIES,
  BRICK_MATURITIES,
  BlueprintSchema,
  FieldSchemaZod,
  IntegrationAuthSchema,
  IntegrationErrorMappingSchema,
  IntegrationErrorMappingsSchema,
  IntegrationFidelitySchema,
  IntegrationIdempotencySchema,
  IntegrationManifestSchema,
  IntegrationOperationBodyFieldSchema,
  IntegrationOperationBodySchema,
  IntegrationOperationParamSchema,
  IntegrationOperationResponseSchema,
  IntegrationOperationSchema,
  IntegrationPaginationSchema,
  IntegrationRateLimitSchema,
  IntegrationTriggerSchema,
  IntegrationUiSchema,
  IMPORTABLE_MODULES,
  ManifestSchema,
  NODE_PORT_DATA_TYPES,
  NodePackManifestSchema,
  ObservabilityAlertsSchema,
  ObservabilitySchema,
  WebhookSignatureSchemeSchema,
  WebhookVerifierPresetSchema,
  bindingType,
  brickCategory,
  brickMaturity,
  extractAuthConnectionFields,
  FOLLOW_PAGES_INPUT,
  PAGE_URL_INPUT,
  formatIssues,
  isForbiddenIntegrationHost,
  nodeDefinition,
  nodePortDataType,
  nodePortDefinition,
  PredicateSchema,
  projectIntegrationToNodes,
  providesItem,
  requiresItem,
  secretDeclaration,
  secretDeclarations,
  secretNames,
  settingDefinition,
  settingDeprecated,
} from "./schemas.ts";
export { compare as compareSemver, parse as parseSemver, satisfies as satisfiesSemver } from "./semver.ts";
export type { SemVer } from "./semver.ts";
export type {
  BindingType,
  Blueprint,
  BrickCategory,
  BrickConflictDefinition,
  BrickManifestFile,
  BrickMaturity,
  BrickTriggersDefinition,
  BrickUiDefinition,
  Catalog,
  FieldSchema,
  GlobalTableDefinition,
  IntegrationAuthDefinition,
  IntegrationErrorMapping,
  IntegrationErrorMappings,
  IntegrationFidelity,
  IntegrationIdempotency,
  IntegrationManifestFile,
  IntegrationOperation,
  IntegrationOperationBody,
  IntegrationOperationBodyField,
  IntegrationOperationParam,
  IntegrationOperationResponse,
  IntegrationPagination,
  IntegrationRateLimit,
  IntegrationTrigger,
  IntegrationUiDefinition,
  ManifestNodeDefinition,
  NodePackManifestFile,
  NodePortDataType,
  NodePortDefinition,
  ObservabilityAlertsConfig,
  ObservabilityConfig,
  Predicate,
  ProjectLock,
  NormalizedSecretDeclaration,
  SecretDeclaration,
  SettingDefinition,
  SettingDeprecated,
  WebhookSignatureScheme,
  WebhookVerifierPreset,
} from "./schemas.ts";
export {
  DEFAULT_CATALOG_VERSION,
  computeArtifactHashes,
  computeBuildHash,
  computeCodeHash,
  computeGraphHash,
  hashFiles,
  sha256Hex,
  sha256Sync,
} from "./hash.ts";
export type { ArtifactHashes, CompositeBuildHashInput } from "./hash.ts";
export { appCompatibilityFlags } from "./compatibility-flags.ts";
export { handleTail, renderTailWorker, renderTailWrangler, shouldAlert } from "./tail-worker.ts";
export type { TailTraceItem } from "./tail-worker.ts";

export { missingBrickMessage, retiredBrick } from "./retired-bricks.ts";
export type { RetiredBrick } from "./retired-bricks.ts";
export { FIDELITY_CODES } from "./integration-fidelity-codes.ts";
export type { FidelityCodeInfo, FidelityCodeName, FidelityCodeStatus } from "./integration-fidelity-codes.ts";

// Story 6.1: brick upgrades of a deployed project, and the generated-files-only check of an upgrade's diff.
export {
  GENERATED_FILE_HEADERS,
  LOCK_FILE,
  availableUpgrades,
  classifyAssembledFile,
  compareBrickVersions,
  diffAssembledProjects,
  isReadableLock,
  isUpgradeAcknowledged,
  lockOfFiles,
  lockUpgrades,
  upgradeAckKey,
  upgradeRefusals,
  versionChangeKind,
  withHighWaterMarks,
} from "./upgrades.ts";
export type { AssembledDiff, AssembledDiffEntry, BrickUpgrade, BrickUpgradeKind, UpgradeRefusal, UpgradeReport } from "./upgrades.ts";

// Story 6.3: the upgrade review (each moving brick's version change, changelog excerpt, new migrations and settings changes).
export { CHANGELOG_SECTION_MAX, buildUpgradeReview, changelogExcerpt, parseChangelog } from "./upgrade-review.ts";
export type {
  ChangelogExcerptEntry,
  UpgradeReview,
  UpgradeReviewBrick,
  UpgradeReviewInput,
  UpgradeReviewMigration,
  UpgradeReviewSetting,
} from "./upgrade-review.ts";
