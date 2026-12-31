export {
  BRICK_ID_PATTERN,
  BlueprintMetadataSchema,
  BlueprintStateSchema,
  BrickEntrySchema,
  BrickIdSchema,
  EDGE_ID_PATTERN,
  ENTITY_NAME_PATTERN,
  ENTITY_RELATION_PATTERN,
  ENUM_VALUE_PATTERN,
  EntityDefinitionSchema,
  EntityFieldSchema,
  IDENTIFIER_PATTERN,
  NODE_ID_PATTERN,
  NodePositionSchema,
  PROJECT_SLUG_PATTERN,
  ProjectSlugSchema,
  SecretRefSchema,
  SecretRefTargetKindSchema,
  SettingValueSchema,
  ViewportSchema,
  WORKFLOW_ID_PATTERN,
  WorkflowEdgeSchema,
  WorkflowNodeSchema,
  WorkflowSchema,
  WorkflowTriggerSchema,
  canonicalizeValue,
  createEmptyBlueprint,
  isValidSecretRefHandle,
  normalizeBlueprintState,
  sortRecordKeys,
  toAssemblerBlueprint,
  toSdkEntity,
} from "./schema.ts";

export type {
  BlueprintMetadata,
  BlueprintState,
  BrickEntry,
  Entity,
  EntityDefinition,
  EntityField,
  NodePosition,
  SecretRef,
  SecretRefTargetKind,
  SettingValue,
  Viewport,
  Workflow,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowTrigger,
} from "./schema.ts";

export { replayCatalog, revertOpsPastRetired } from "./replay.ts";

export {
  AddEntityOpSchema,
  AddNodeOpSchema,
  AddWorkflowOpSchema,
  BindSecretRefOpSchema,
  ConfigureBrickOpSchema,
  ConnectEdgesOpSchema,
  DisconnectEdgeOpSchema,
  EnableBrickOpSchema,
  MetadataPatchSchema,
  NodePatchSchema,
  OP_TYPES,
  OpSchema,
  RemoveBrickOpSchema,
  RemoveEntityOpSchema,
  RemoveNodeOpSchema,
  RemoveWorkflowOpSchema,
  RenameWorkflowOpSchema,
  SetWorkflowTriggerOpSchema,
  SetIdentityOpSchema,
  SetMetadataOpSchema,
  SetIntegrationOpSchema,
  UnbindSecretRefOpSchema,
  UpdateEntityOpSchema,
  UpdateNodeOpSchema,
  carriesRestore,
  collectOpTargets,
  inverseFingerprint,
  opTargets,
  primaryTargetForOp,
  targetKey,
  triggerKindOf,
} from "./ops.ts";

export type {
  AddEntityOp,
  AddNodeOp,
  AddWorkflowOp,
  BindSecretRefOp,
  ConfigureBrickOp,
  ConnectEdgesOp,
  DisconnectEdgeOp,
  EnableBrickOp,
  Op,
  OpType,
  RemoveBrickOp,
  RemoveEntityOp,
  RemoveNodeOp,
  RemoveWorkflowOp,
  RenameWorkflowOp,
  SetWorkflowTriggerOp,
  SetIdentityOp,
  SetMetadataOp,
  SetIntegrationOp,
  UnbindSecretRefOp,
  UpdateEntityOp,
  UpdateNodeOp,
} from "./ops.ts";

export { applyOp, applyOps, buildCatalogNodeRegistry } from "./apply.ts";
export { TRIGGERS_WHEN_DEPLOYED, isTriggerStepType, triggerKindOfStep } from "./trigger.ts";

export { IMPORTED_APP_PATTERN, PROJECT_INTEGRATIONS_MAX, catalogForState, projectIntegrationManifestsOf } from "./integrations.ts";
export type { ProjectIntegration, ProjectIntegrationAcknowledgement } from "./integrations.ts";
export type { ApplyOpOptions, ApplyOpResult, BlueprintValidationError } from "./apply.ts";

export { computeReadiness } from "./readiness.ts";
export type { ReadinessNeed, ReadinessResult } from "./readiness.ts";

export {
  ActionableIssueSchema,
  DOCUMENTED_ERROR_CODES,
  RemediationOpSchema,
  buildConflictActionableIssues,
  buildDeployBlockerActionableIssue,
  buildRuntimeStepActionableIssue,
  collectBlueprintActionableIssues,
  toActionableIssue,
  toJsonPointerPath,
} from "./issues.ts";
export type { ActionableIssue, DocumentedErrorCode, IssueEnrichmentContext, RemediationOp } from "./issues.ts";

export { describeProposal, evaluateProposalSelection, summarizeProposalOps, withProposalDescription } from "./proposals.ts";
export type { ProposalActor, ProposalDescription, ProposalReadContext, ProposalRecord, ProposalSelectionEvaluation, ProposalStatus } from "./proposals.ts";

export {
  DESTRUCTIVE_OP_KINDS,
  MONEY_AFFECTING_BRICKS,
  WORKFLOW_EDIT_OPS,
  classifyApplyRisk,
  classifyApprovalRisk,
  classifyOpsSafety,
  classifyProposalRisk,
  isMoneyNodeType,
} from "./risk.ts";
export type { ApplyRisk, ApplyRiskOptions, InboxRisk } from "./risk.ts";

export { genericChangeSentence, plainName, plainStepName, summarizeDiff } from "./summarize.ts";
export type { PlainSummary } from "./summarize.ts";

export {
  canonicalCodePayload,
  canonicalGraphPayload,
  canonicalSemanticJson,
  canonicalSemanticPayload,
  computeBlueprintBuildHash,
  computeBlueprintCodeHash,
  computeBlueprintGraphHash,
  semanticHash,
  sha256HexSync,
} from "./hash.ts";

export { ofWorkflow } from "./key-slot.ts";
export { keysKeptByImport, stepsPutBackBy, withEndedStepKeys, withKeysOfAddedSteps } from "./step-keys.ts";
export { boundStepConnection, isSharedStepId, stepBinding, stepConnectionName, stepKey } from "./step-connection.ts";
export { computeSemanticDiff } from "./diff.ts";
export type {
  AssetsDiff,
  IntegrationDiffSummary,
  IntegrationsDiff,
  BrickDiffUpdate,
  EntityDiffUpdate,
  EntityFieldDiffUpdate,
  SecretRefDiffUpdate,
  SemanticDiff,
  WorkflowDiffUpdate,
  WorkflowNodeDiffUpdate,
} from "./diff.ts";

export {
  BlueprintExportError,
  buildImportOps,
  exportBlueprintBundle,
  parseBlueprintBundle,
  serializeBlueprintBundle,
  validateBundleNoRawSecrets,
} from "./export.ts";
export type { BlueprintBundle, ExportedRevisionMeta, ParseBlueprintBundleResult } from "./export.ts";
