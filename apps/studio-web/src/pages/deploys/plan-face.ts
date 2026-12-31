import type { CloudflareTokenMetadataSummary, DeployExecutionResponse, DeployPlanPayload, DestructiveMigrationWarningPayload } from "../../api.ts";
import type { MajorUpgrade } from "../../components/UpgradeAcknowledgement.tsx";
import { PLAN_SHEET_COPY } from "../../copy/deploys.ts";
import { errorCopy } from "../../copy/errors.ts";
import { readinessCopy, subjectFromPath, subjectOfNeed } from "../../copy/readiness.ts";
import type { NamedWorkflows } from "../../copy/readiness.ts";
import type { SidebarTarget } from "../../shell/sidebar-items.ts";
import type { BoundPlanItem, BoundPlanMigration } from "../../ui/bound-plan.tsx";
import type { Status } from "../../ui/tag.tsx";
import { relativeAge } from "../../copy/time.ts";

// Story 11.3 (EXPERIENCE.md Deploys, deploy plan sheet; AD-10, AD-11): the deploy plan sheet's logic, kept pure so it is
// unit tested. What the plan creates, changes and removes, its SQL, the "Before you deploy" checks and the Cloudflare
// token line, each read only from an API answer: the plan response, the cloudflare-tokens list, and a deploy's answer.
// Nothing here is assumed to pass: a check the answers do not carry is not shown.

const COPY = PLAN_SHEET_COPY;

// ---------------------------------------------------------------------------------------------------------------------
// What changes.

export interface PlanParts {
  creates: BoundPlanItem[];
  changes: BoundPlanItem[];
  removes: BoundPlanItem[];
  sql: BoundPlanMigration[];
}

/**
 * The plan as plain resources. Creates: the app's first build, a new database, new queues and workflows. Changes: a new
 * build of the app, pending database changes, changed queues, workflows and schedules. Removes: the schedules the next
 * build drops (the plan names no other removal).
 */
export function planParts(plan: DeployPlanPayload): PlanParts {
  const creates: BoundPlanItem[] = [];
  const changes: BoundPlanItem[] = [];
  const removes: BoundPlanItem[] = [];
  if (plan.worker.currentBuildHash === null) creates.push({ kind: COPY.kinds.appCode, name: plan.worker.scriptName, detail: COPY.details.newBuild });
  else if (plan.worker.changed) changes.push({ kind: COPY.kinds.appCode, name: plan.worker.scriptName, detail: COPY.details.newBuild });
  const pending = plan.d1.pendingMigrations;
  if (plan.d1.createDatabase) {
    creates.push({
      kind: COPY.kinds.database,
      name: plan.d1.databaseName,
      detail: pending.length > 0 ? `${COPY.details.newDatabase}, ${COPY.details.migrations(pending.length)}` : COPY.details.newDatabase,
    });
  } else if (pending.length > 0) {
    changes.push({ kind: COPY.kinds.database, name: plan.d1.databaseName, detail: COPY.details.migrations(pending.length) });
  }
  for (const queue of plan.queues) {
    if (queue.action === "create") creates.push({ kind: COPY.kinds.queue, name: queue.queueName });
    else if (queue.action === "update") changes.push({ kind: COPY.kinds.queue, name: queue.queueName });
  }
  for (const workflow of plan.workflows) {
    if (workflow.action === "create") creates.push({ kind: COPY.kinds.workflow, name: workflow.workflowName });
    else if (workflow.action === "update") changes.push({ kind: COPY.kinds.workflow, name: workflow.workflowName });
  }
  const current = new Set(plan.cronTriggers.currentCrons);
  const next = new Set(plan.cronTriggers.nextCrons);
  for (const cron of plan.cronTriggers.nextCrons) {
    // A first deploy creates its schedules; a later one changes the app's schedule list.
    if (!current.has(cron)) (plan.worker.currentBuildHash === null ? creates : changes).push({ kind: COPY.kinds.schedule, name: cron });
  }
  for (const cron of plan.cronTriggers.currentCrons) {
    if (!next.has(cron)) removes.push({ kind: COPY.kinds.schedule, name: cron });
  }
  const destructive = new Set(plan.d1.destructiveWarnings.map((w) => w.migrationName));
  const sql = pending.map((name) => ({ name, sql: plan.d1.pendingMigrationSql?.[name] ?? null, destructive: destructive.has(name) }));
  return { creates, changes, removes, sql };
}

// ---------------------------------------------------------------------------------------------------------------------
// Before you deploy.

/** Where a readiness need's fix is: the brick, workflow (and step) or data table its path names. */
export function needTarget(path: string | undefined, project: string): SidebarTarget {
  const subject = subjectFromPath(path);
  const params = { project };
  if (subject.workflow) {
    return { to: "/p/$project/workflows/$workflowId", params: { project, workflowId: subject.workflow }, search: subject.step ? { step: subject.step } : {} };
  }
  if (subject.table) return { to: "/p/$project/data/$table", params: { project, table: subject.table }, search: { tab: "fields" } };
  if (subject.brick) return { to: "/p/$project/bricks/$brickId", params: { project, brickId: subject.brick }, search: {} };
  return { to: "/p/$project/bricks", params, search: {} };
}

/** Where a validation issue's fix is (the sandbox sheet's checks come from the store's readiness, not a plan). */
export function issueTarget(issue: { workflowId?: string; nodeId?: string; entityName?: string; brickId?: string }, project: string): SidebarTarget {
  if (issue.workflowId) {
    return { to: "/p/$project/workflows/$workflowId", params: { project, workflowId: issue.workflowId }, search: issue.nodeId ? { step: issue.nodeId } : {} };
  }
  if (issue.entityName) return { to: "/p/$project/data/$table", params: { project, table: issue.entityName }, search: { tab: "fields" } };
  if (issue.brickId) return { to: "/p/$project/bricks/$brickId", params: { project, brickId: issue.brickId }, search: {} };
  return { to: "/p/$project/bricks", params: { project }, search: {} };
}

interface CheckBase {
  id: string;
  status: Status;
  word: string;
  sentence: string;
}

export type PlanCheck =
  | (CheckBase & { kind: "readiness-ok" })
  | (CheckBase & { kind: "readiness"; code: string; actionLabel: string; target: SidebarTarget })
  | (CheckBase & { kind: "secret"; name: string; brick: string; missing: boolean })
  | (CheckBase & { kind: "stub-identity"; code: string })
  | (CheckBase & { kind: "blocker"; code: string })
  | (CheckBase & { kind: "upgrades" });

/** Blocker codes the checks below already show in detail (their own lines), so they get no second line. */
const DETAILED_BLOCKERS = new Set(["READINESS_NOT_READY", "MISSING_REQUIRED_SECRETS", "PRODUCTION_IDENTITY_STUB_FORBIDDEN"]);

/** The "Before you deploy" checks the plan response answers, blocking ones first within each kind. */
export function planChecks(plan: DeployPlanPayload, project: string, named?: NamedWorkflows | null): PlanCheck[] {
  const checks: PlanCheck[] = [];
  const secretNames = new Set(plan.secrets.map((s) => s.name));

  // The stub-identity blocker (production refuses the test sign-in).
  const stub = plan.blockers.find((b) => b.code === "PRODUCTION_IDENTITY_STUB_FORBIDDEN");
  if (stub) {
    const copy = errorCopy(stub.code, { withDetails: false });
    checks.push({
      kind: "stub-identity",
      id: "stub-identity",
      status: "danger",
      word: COPY.words.blocked,
      sentence: `${copy.sentence} ${copy.fix ?? ""}`.trim(),
      code: stub.code,
    });
  }

  // Readiness needs, each with its fix; a secret need the secret list below shows is not repeated.
  const readiness = plan.preflight?.readiness;
  if (readiness) {
    const issues = readiness.issues.filter((issue) => {
      const subject = subjectFromPath(issue.path);
      return !(subject.secret && secretNames.has(subject.secret));
    });
    if (issues.length === 0 && readiness.ready) {
      checks.push({ kind: "readiness-ok", id: "readiness", status: "ok", word: COPY.words.ready, sentence: COPY.readinessOk });
    }
    issues.forEach((issue, index) => {
      const copy = readinessCopy(issue.code, subjectOfNeed(issue, named), { withDetails: false });
      checks.push({
        kind: "readiness",
        id: `readiness-${issue.code}-${index}`,
        status: "danger",
        word: COPY.words.needsFix,
        sentence: copy.fix ? `${copy.sentence} ${copy.fix}` : copy.sentence,
        code: issue.code,
        actionLabel: copy.action ?? COPY.openFix,
        target: needTarget(issue.path, project),
      });
    });
  }

  // Required secrets (and optional ones, which never block).
  const order = { missing: 0, will_generate: 1, present: 2, optional_missing: 3 } as const;
  for (const secret of [...plan.secrets].sort((a, b) => order[a.status] - order[b.status])) {
    const brick = secret.requiredByBrick;
    if (secret.status === "missing") {
      const copy = readinessCopy("UNBOUND_BRICK_SECRET", { brick, secret: secret.name }, { withDetails: false });
      checks.push({
        kind: "secret",
        id: `secret-${secret.name}`,
        status: "danger",
        word: COPY.words.missing,
        sentence: secret.savedFor ? COPY.secretSavedElsewhere(secret.name, brick, secret.savedFor) : copy.sentence,
        name: secret.name,
        brick,
        missing: true,
      });
    } else if (secret.status === "will_generate") {
      checks.push({
        kind: "secret",
        id: `secret-${secret.name}`,
        status: "ok",
        word: COPY.words.generated,
        sentence: COPY.secretGenerated(secret.name, brick),
        name: secret.name,
        brick,
        missing: false,
      });
    } else if (secret.status === "present") {
      checks.push({
        kind: "secret",
        id: `secret-${secret.name}`,
        status: "ok",
        word: COPY.words.set,
        sentence:
          plan.promotedFromEnv === "preview" && secret.savedFor === "preview"
            ? COPY.secretFromPreview(secret.name, brick)
            : COPY.secretPresent(secret.name, brick),
        name: secret.name,
        brick,
        missing: false,
      });
    } else {
      checks.push({
        kind: "secret",
        id: `secret-${secret.name}`,
        status: "neutral",
        word: COPY.words.optional,
        sentence: secret.savedFor
          ? `${COPY.secretSavedElsewhere(secret.name, brick, secret.savedFor)} ${COPY.secretOptional(secret.name, brick)}`
          : COPY.secretOptional(secret.name, brick),
        name: secret.name,
        brick,
        missing: false,
      });
    }
  }

  // Any other blocker the plan names, in plain words.
  for (const blocker of plan.blockers) {
    if (DETAILED_BLOCKERS.has(blocker.code)) continue;
    const copy = errorCopy(blocker.code, { withDetails: false });
    checks.push({
      kind: "blocker",
      id: `blocker-${blocker.code}`,
      status: "danger",
      word: COPY.words.blocked,
      sentence: copy.fix ? `${copy.sentence} ${copy.fix}` : copy.sentence,
      code: blocker.code,
    });
  }
  // A readiness or secret blocker without the detail that explains it still shows, as itself.
  for (const blocker of plan.blockers) {
    if (blocker.code === "READINESS_NOT_READY" && !checks.some((c) => c.kind === "readiness")) {
      const copy = errorCopy(blocker.code, { withDetails: false });
      checks.push({
        kind: "blocker",
        id: "blocker-READINESS_NOT_READY",
        status: "danger",
        word: COPY.words.blocked,
        sentence: `${copy.sentence} ${copy.fix ?? ""}`.trim(),
        code: blocker.code,
      });
    }
    if (blocker.code === "MISSING_REQUIRED_SECRETS" && !checks.some((c) => c.kind === "secret" && c.missing)) {
      const copy = errorCopy(blocker.code, { withDetails: false });
      checks.push({
        kind: "blocker",
        id: "blocker-MISSING_REQUIRED_SECRETS",
        status: "danger",
        word: COPY.words.blocked,
        sentence: `${copy.sentence} ${copy.fix ?? ""}`.trim(),
        code: blocker.code,
      });
    }
  }

  // Upgrades this deploy carries: reviewed in the full plan until story 11.4.
  const upgradeBricks = plan.upgrades?.review?.bricks.length ?? 0;
  if (upgradeBricks > 0) checks.push({ kind: "upgrades", id: "upgrades", status: "info", word: COPY.words.review, sentence: COPY.upgrades(upgradeBricks) });

  return checks;
}

/** Whether the plan's checks stop a deploy: any blocker the server named. */
export function planBlocked(plan: DeployPlanPayload): boolean {
  return plan.blockers.length > 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// The Cloudflare token line.

export interface TokenLine {
  status: Status;
  word: string;
  sentence: string;
  meta?: string;
  tokenRef: string | null;
}

/** The token an environment deploys with, as the plan names it. */
export function planTokenRef(plan: DeployPlanPayload): string | null {
  return plan.environment?.target.tokenRef ?? plan.preflight?.tokenPermissions.tokenRef ?? null;
}

/**
 * The token line: the token's last real check, from the cloudflare-tokens list. `lastVerifiedAt` is the last check that
 * passed; `lastCheck` is the last Re-check, passed or not. When the latest check failed (missing permissions, a Global API
 * Key), the line says so and never "works", even after the sheet is opened again. A token Studio never checked says so;
 * an expired or revoked one says what to do.
 */
export function tokenLine(tokenRef: string | null, tokens: readonly CloudflareTokenMetadataSummary[], now: number): TokenLine {
  const token = tokenRef ? tokens.find((t) => t.tokenRef === tokenRef) : undefined;
  if (!token) return { status: "warn", word: COPY.words.unknown, sentence: COPY.token.notListed, tokenRef };
  // Story 14.15: a pasted token whose last characters are not shown to this person.
  const last4 = token.tokenLast4 === "" && !token.signedIn ? null : token.tokenLast4;
  const goodAge = token.lastVerifiedAt ? relativeAge(token.lastVerifiedAt, now) : "";
  const lastGood = goodAge ? { meta: COPY.token.lastGood(goodAge) } : {};
  if (token.status === "expired") {
    return {
      status: "danger",
      word: COPY.words.expired,
      sentence: COPY.token.expired(token.accountName, last4),
      ...lastGood,
      tokenRef: token.tokenRef,
    };
  }
  if (token.status === "revoked") {
    return {
      status: "danger",
      word: COPY.words.revoked,
      sentence: COPY.token.revoked(token.accountName, last4),
      ...lastGood,
      tokenRef: token.tokenRef,
    };
  }
  const check = token.lastCheck ?? null;
  const checkIsLatest = check !== null && (!token.lastVerifiedAt || Date.parse(check.at) >= Date.parse(token.lastVerifiedAt));
  if (check && checkIsLatest && !check.ok) {
    const failedAge = relativeAge(check.at, now);
    return {
      status: "danger",
      word: COPY.words.checkFailed,
      sentence: check.isGlobalApiKey
        ? COPY.token.globalKey(token.accountName, last4)
        : COPY.token.noPermissions(token.accountName, last4, check.missingPermissions),
      meta: [COPY.token.lastChecked(failedAge), goodAge ? COPY.token.lastGood(goodAge) : null].filter(Boolean).join(". "),
      tokenRef: token.tokenRef,
    };
  }
  if (!goodAge) return { status: "warn", word: COPY.words.neverChecked, sentence: COPY.token.neverChecked(token.accountName, last4), tokenRef: token.tokenRef };
  return {
    status: "ok",
    word: COPY.words.working,
    sentence: COPY.token.line(token.accountName, last4),
    meta: COPY.token.lastChecked(goodAge),
    tokenRef: token.tokenRef,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 11.4: what the old full plan asked for, now in the sheet: the majors to acknowledge and the data to confirm.

/** A major move the plan's own review names and nobody acknowledged yet (by the review, or the sheet before). */
export function reviewMajors(plan: DeployPlanPayload | null, acknowledged: readonly string[]): MajorUpgrade[] {
  return (plan?.upgrades?.review?.bricks ?? [])
    .filter((b) => b.kind === "major" && b.acknowledgement && !b.acknowledgement.acknowledged)
    .filter((b) => !acknowledged.includes(b.acknowledgement!.key) && !acknowledged.includes(`${b.id}@${b.to}`))
    .map((b) => ({ brick: b.id, from: b.from, to: b.to, acknowledge: b.acknowledgement!.key }));
}

export interface DestructiveStep {
  /** Each migration that deletes data, once, in the plan's order: what the confirm sends. */
  migrationNames: string[];
  warnings: DestructiveMigrationWarningPayload[];
}

/**
 * The data a deploy deletes: the plan's destructive warnings, and a refusal's (DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED)
 * required migrations when it names more. Null when nothing is deleted.
 */
export function destructiveStep(
  plan: DeployPlanPayload | null,
  refusal: { code?: string; destructiveWarnings?: DestructiveMigrationWarningPayload[]; requiredMigrationNames?: string[] } | null,
): DestructiveStep | null {
  const fromRefusal = refusal?.code === "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED" ? refusal : null;
  const warnings = [...(plan?.d1.destructiveWarnings ?? []), ...(fromRefusal?.destructiveWarnings ?? [])];
  const names = [...new Set([...warnings.map((w) => w.migrationName), ...(fromRefusal?.requiredMigrationNames ?? [])])];
  if (names.length === 0) return null;
  const seen = new Set<string>();
  const unique = warnings.filter((w) => {
    const key = `${w.migrationName}|${w.kind}|${w.affectedTable}|${w.affectedColumn ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { migrationNames: names, warnings: unique };
}

// ---------------------------------------------------------------------------------------------------------------------
// Deploy progress.

export interface DeployStepView {
  id: string;
  title: string;
  sentence: string;
  state: "done";
  elapsedMs?: number;
}

/** A finished deploy's steps as the server reported them, in its order, with their measured durations. */
export function deployedSteps(result: Extract<DeployExecutionResponse, { ok: true }>): DeployStepView[] {
  return [...result.steps]
    .sort((a, b) => a.stepOrder - b.stepOrder)
    .map((step) => {
      const title = COPY.stepTitles[step.resourceKind] ?? step.stepName;
      const action = COPY.stepActions[step.action] ?? "";
      const sentence = step.status === "skipped" ? `${step.resourceName}: ${COPY.stepActions.noop}.` : `${step.resourceName}: ${action || "Done"}.`;
      return {
        id: `${step.stepOrder}-${step.stepName}`,
        title,
        sentence,
        state: "done" as const,
        ...(typeof step.durationMs === "number" ? { elapsedMs: step.durationMs } : {}),
      };
    });
}
