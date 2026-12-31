// Issue #218: deploying a project to its hosted sandbox, moved from index.ts.
import { Hono } from "hono";
import { z } from "zod";
import { DEFAULT_CATALOG_VERSION, assemble, computeArtifactHashes, sha256Hex } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { catalogForState, PROJECT_SLUG_PATTERN, computeBlueprintCodeHash, computeBlueprintGraphHash, toAssemblerBlueprint } from "@tangebricks/blueprint";
import { openVaultValue } from "../root-keys.ts";
import { sandboxNotSaved } from "../unrecorded-deployment.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { gateDestructiveAction, keepApprovalSpent } from "../approval-gate.ts";
import { getProjectAssembleCount, studioProjectAssembleCounts, studioSandboxPlatformFor } from "../studio-sandbox-platform.ts";
import { loadProjectSandboxSummary } from "../sandbox-summary.ts";
import { isTestOrDevelopmentEnvironment } from "../test-environment.ts";
import { recordedAfter } from "../recorded-after.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { TEST_STORE_SANDBOX_ID } from "../sandbox-do.ts";
import { applyPreviewDataSchema, describeProjectEnvironmentData } from "../project-data-store.ts";
import type { ProjectDataSchemas } from "../project-data-store.ts";
import { defaultSandboxIdFor } from "../project-purge.ts";
import { moveSandboxEnd } from "../sandbox-end.ts";
import { claimSandboxDeploy, guardSandboxUpload, sandboxDeployStarted } from "../sandbox-deploy-guard.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { usableBuild } from "../deploy/outdated-build.ts";
import { readDeployBody } from "../deploy/request-schemas.ts";
import { secretServes } from "../secret-scope.ts";
import { saveBuild } from "../studio-builds.ts";
import { generateUuidV7, recordStudioOnboardingEvent } from "../security/token-vault.ts";
import { descendsFromRevision, loadProjectTemplate, seedSandboxSampleData } from "../template-sample-data.ts";
import type { RevisionLink } from "../template-sample-data.ts";
import {
  HostedSandboxTarget,
  SANDBOX_D1_MAX_BYTES,
  SANDBOX_D1_MAX_ROWS,
  SANDBOX_DAILY_REQUEST_LIMIT,
  SANDBOX_TTL_DAYS,
  SANDBOX_TTL_MS,
  isLivePaymentCredential,
} from "../../../../packages/deploy/src/target.ts";
import type { PlatformSandboxDeployTarget, ProvisionerMigrationItem } from "../../../../packages/deploy/src/target.ts";
import { SandboxDeployReporter } from "../sandbox-deploy-steps.ts";

export interface SandboxDeployRoutesOptions {
  readonly catalog: Catalog;
  readonly appOptions: {
    /** The clock (ms) a deploy's step and deploy times are read from. Default: Date.now. */
    readonly clock?: () => number;
  };
  /** The app's catalog and its cache of assembled schemas: one per app, never module state. */
  readonly dataSchemas: ProjectDataSchemas;
}

/**
 * Story 8.12 review: whether the blueprint at `currentRevision` still descends from the revision a template's import
 * made, read from the Blueprint DO's revision log (a revert below it, such as the template's Undo, ends that). A record
 * with no revision, a current revision below it or a log that cannot be read all mean no.
 */
async function blueprintStillFromTemplate(
  stub: { fetch: (input: string, init?: RequestInit) => Promise<Response> },
  project: string,
  currentRevision: number,
  templateRevision: number | null,
): Promise<boolean> {
  if (templateRevision === null || currentRevision < templateRevision) return false;
  const links = new Map<number, RevisionLink>();
  let before: number | null = null;
  for (let page = 0; page < 50; page += 1) {
    const query = new URLSearchParams({ project, limit: "100", ...(before !== null ? { beforeRevision: String(before) } : {}) });
    const res = await stub.fetch(`http://blueprint-do/revisions?${query}`, { method: "GET" }).catch(() => null);
    if (!res?.ok) return false;
    const body = (await res.json().catch(() => null)) as {
      revisions?: Array<{ revision: number; parentRevision: number; summary: string }>;
      hasMore?: boolean;
    } | null;
    const revisions = body?.revisions ?? [];
    for (const r of revisions) links.set(r.revision, { revision: r.revision, parentRevision: r.parentRevision, summary: r.summary ?? "" });
    const lowest = revisions.length > 0 ? Math.min(...revisions.map((r) => r.revision)) : null;
    if (lowest === null || lowest <= templateRevision || !body?.hasMore) break;
    before = lowest;
  }
  return descendsFromRevision(links, currentRevision, templateRevision);
}

const DeploySandboxBodySchema = z
  .object({
    orgId: z.string().min(1).max(128).optional(),
    sandboxId: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-_]{2,62}$/)
      .optional(),
    dispatchNamespace: z.string().min(1).max(64).optional(),
    expiresAt: z.string().datetime({ offset: true }).optional(),
    now: z.union([z.string(), z.number()]).optional(),
    secrets: z.record(z.string(), z.string()).optional(),
    approvalId: z.string().min(1).max(128).optional(),
  })
  .optional();

/** Deploys a project to its hosted sandbox. */
export function createSandboxDeployRoutes({ catalog, appOptions, dataSchemas }: SandboxDeployRoutesOptions) {
  const clock: () => number = appOptions.clock ?? Date.now;
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/sandbox/deploy", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const { data: bodyData, orgId: namedOrg, refused } = await readDeployBody(c.req, DeploySandboxBodySchema);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", namedOrg ?? c.req.query("orgId") ?? c.req.header("x-org-id"), "deploy");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    if (refused) return c.json(refused, 400);

    // Review 8.15 (finding 1): a caller's clock and expiry are test hooks, honoured only in test or development. Elsewhere
    // the sandbox's day and its 7-day expiry come from the real clock, so no caller can keep a sandbox alive for ever.
    const callerClockAllowed = isTestOrDevelopmentEnvironment(c.env.PX_ENVIRONMENT);
    const callerNow = callerClockAllowed ? bodyData?.now : undefined;
    const callerExpiresAt = callerClockAllowed ? bodyData?.expiresAt : undefined;
    const nowMs =
      typeof callerNow === "number" ? callerNow : typeof callerNow === "string" && Number.isFinite(Date.parse(callerNow)) ? Date.parse(callerNow) : Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Story 8.11, 11.18: one sandbox deploy at a time per project, recorded as running in the statement that checks
    // (sandbox-deploy-guard.ts) before any secret is read, so a project delete is refused from here on.
    const deployId = `sbxdep_${generateUuidV7(nowMs)}`;
    const claimed = { project, orgId: authz.orgId, userId: resolved.caller.userId, deployId, asked: bodyData, nowMs: clock() };
    const claim = await claimSandboxDeploy(c.env, c.req.raw, claimed);
    if (!claim.ok) return c.json({ error: claim.error }, claim.status);

    // Check existing secrets in studio_secret_vault for live payment credentials
    const vaultRows = await db
      .prepare(
        `SELECT ref, label, app_or_brick, env_scope, ciphertext_b64, iv_b64
         FROM studio_secret_vault
         WHERE project_id = ? AND status = 'valid'`,
      )
      .bind(project)
      .all<{
        ref: string;
        label: string;
        app_or_brick: string;
        env_scope: string;
        ciphertext_b64: string;
        iv_b64: string;
      }>();

    const configuredSecretValues: Record<string, string> = {
      ...bodyData?.secrets,
    };

    for (const [secName, secVal] of Object.entries(configuredSecretValues)) {
      const check = isLivePaymentCredential(secName, secVal);
      if (check.blocked) {
        return c.json(
          {
            error: {
              code: "SANDBOX_LIVE_PAYMENTS_BLOCKED",
              message: check.reason ?? "Live payment credentials (sk_live_*, Cashfree production keys) are blocked in hosted sandboxes.",
            },
          },
          403,
        );
      }
    }

    const secretsLeftOut: Array<{ ref: string; savedFor: string }> = []; // story 14.27: saved for another environment
    for (const row of vaultRows.results ?? []) {
      try {
        const plain = await openVaultValue(c.env, row.ciphertext_b64, row.iv_b64);
        const check = isLivePaymentCredential(`${row.ref}:${row.label}:${row.app_or_brick}`, plain);
        if (check.blocked) {
          return c.json(
            {
              error: {
                code: "SANDBOX_LIVE_PAYMENTS_BLOCKED",
                message: check.reason ?? "Live payment credentials (sk_live_*, Cashfree production keys) are blocked in hosted sandboxes.",
              },
            },
            403,
          );
        }
        if (secretServes(row.env_scope, "sandbox")) configuredSecretValues[row.ref] = `sealed:${row.ref}`;
        else secretsLeftOut.push({ ref: row.ref, savedFor: row.env_scope });
      } catch {
        // Ignore unseal errors
      }
    }

    const stub = getBlueprintStub(c.env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const current = (await stateRes.json()) as ProjectStatePayload;

    // Story 8.10: the build is the deploy's first step. It runs before the approval gate (the gate binds its hashes), so
    // its times are measured here and it is reported once the deploy is allowed to start.
    const buildStartedMs = clock();
    let buildOutcome: { action: "create" | "unchanged"; status: "succeeded" | "skipped"; summary: string };
    // Check content-addressed builds cache first
    const cachedRow = usableBuild(
      await db
        .prepare(
          `SELECT build_hash, code_hash, graph_hash, bundle_code, files_json, assemble_count
           FROM builds
           WHERE project_id = ? AND revision = ? AND semantic_hash = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .bind(project, current.revision, current.semanticHash)
        .first<{
          build_hash: string;
          code_hash: string;
          graph_hash: string;
          bundle_code: string;
          files_json: string;
          assemble_count: number;
        }>(),
    );

    let buildHash: string;
    let codeHash: string;
    let graphHash: string;
    let bundleCode: string;
    let reusedCachedBuild = false;
    let assembleCount = getProjectAssembleCount(project, current.revision);
    const allMigrations: ProvisionerMigrationItem[] = [];

    if (cachedRow) {
      reusedCachedBuild = true;
      buildOutcome = { action: "unchanged", status: "skipped", summary: `Reused the build of revision ${current.revision}` };
      buildHash = cachedRow.build_hash;
      codeHash = cachedRow.code_hash;
      graphHash = cachedRow.graph_hash;
      bundleCode = cachedRow.bundle_code;
      assembleCount = Math.max(assembleCount, Number(cachedRow.assemble_count || 1));
      const cachedFiles = JSON.parse(cachedRow.files_json) as Record<string, string>;
      for (const [filePath, sqlText] of Object.entries(cachedFiles)) {
        if (filePath.startsWith("migrations/") && filePath.endsWith(".sql")) {
          const shortName = filePath.replace(/^migrations\//, "");
          allMigrations.push({
            name: shortName,
            sql: sqlText,
            sha256: await sha256Hex(sqlText),
          });
        }
      }
    } else {
      const assembled = assemble(toAssemblerBlueprint(current.state), catalogForState(catalog, current.state));
      if (assembled.ok) {
        const revKey = `${project}:r${current.revision}`;
        const nextRevCount = (studioProjectAssembleCounts.get(revKey) ?? 0) + 1;
        studioProjectAssembleCounts.set(revKey, nextRevCount);
        studioProjectAssembleCounts.set(project, (studioProjectAssembleCounts.get(project) ?? 0) + 1);
        assembleCount = nextRevCount;

        const catalogVersion = current.state.metadata?.catalogVersion ?? DEFAULT_CATALOG_VERSION;
        const hashes = await computeArtifactHashes(assembled.files, {
          catalogVersion,
        });
        buildHash = hashes.buildHash;
        codeHash = hashes.codeHash;
        graphHash = hashes.graphHash;
        bundleCode = assembled.files["src/index.ts"] ?? "export default { fetch() { return new Response('ok'); } };";

        const deployable = { codeHash, graphHash, catalogVersion, bundleCode, assembleCount };
        const { fileCount } = await saveBuild(db, {
          project,
          orgId: authz.orgId,
          revision: current.revision,
          semanticHash: current.semanticHash,
          buildHash,
          files: assembled.files,
          deployable,
        });
        buildOutcome = { action: "create", status: "succeeded", summary: `Built revision ${current.revision} (${fileCount} files)` };

        for (const [filePath, sqlText] of Object.entries(assembled.files)) {
          if (filePath.startsWith("migrations/") && filePath.endsWith(".sql")) {
            const shortName = filePath.replace(/^migrations\//, "");
            allMigrations.push({
              name: shortName,
              sql: sqlText,
              sha256: await sha256Hex(sqlText),
            });
          }
        }
      } else {
        // A project with nothing to build yet still gets a sandbox, which only answers "ok". Story 14.56: it never takes the
        // place of an app that runs. Only a real build has a row in `builds`.
        const runningApp = await db
          .prepare(
            `SELECT 1 AS hit FROM studio_sandboxes s JOIN builds b ON b.build_hash = s.build_hash AND b.project_id = s.project_id
             WHERE s.project_id = ? AND s.status = 'active' AND s.expires_at > ? LIMIT 1`,
          )
          .bind(project, nowIso)
          .first();
        if (runningApp) {
          const message = `Revision ${current.revision} could not be built, so nothing was deployed and the sandbox still runs what it ran: ${assembled.errors.join("; ")}`;
          const issues = assembled.errors.map((err) => ({ code: "ASSEMBLE_ERROR", path: "project", message: err }));
          return c.json({ error: { code: "ASSEMBLE_FAILED", message, issues } }, 422);
        }
        buildHash = current.semanticHash || `sha256_rev_${current.revision}`;
        codeHash = computeBlueprintCodeHash(current.state);
        graphHash = computeBlueprintGraphHash(current.state);
        bundleCode = "export default { fetch() { return new Response('ok'); } };";
        buildOutcome = {
          action: "create",
          status: "succeeded",
          summary: `Revision ${current.revision} could not be assembled; a placeholder Worker is used`,
        };
      }
    }
    const buildFinishedMs = clock();
    if (secretsLeftOut.length > 0) {
      buildOutcome.summary += `. Not given to the sandbox: ${secretsLeftOut.map((s) => `${s.ref} (saved for ${s.savedFor} only)`).join(", ")}`;
    }

    const existingActiveSandbox = await db
      .prepare(
        `SELECT sandbox_id, dispatch_namespace, created_at, expires_at
         FROM studio_sandboxes
         WHERE project_id = ? AND status = 'active'
         ORDER BY created_at DESC, expires_at DESC
         LIMIT 1`,
      )
      .bind(project)
      .first<{
        sandbox_id: string;
        dispatch_namespace: string;
        created_at: string;
        expires_at: string;
      }>();

    const sandboxId = claim.sandboxId ?? bodyData?.sandboxId ?? existingActiveSandbox?.sandbox_id ?? defaultSandboxIdFor(project);
    // Story 11.25: `test` names the project's test store (`<project>/test`); a preview sandbox never takes it.
    // A sandbox the project already holds under that name (deployed before the name was reserved) still redeploys.
    if (sandboxId === TEST_STORE_SANDBOX_ID && existingActiveSandbox?.sandbox_id !== TEST_STORE_SANDBOX_ID) {
      return c.json(
        {
          error: {
            code: "SANDBOX_ID_RESERVED",
            message: `Sandbox id "${TEST_STORE_SANDBOX_ID}" is reserved for the project's test data; choose another sandbox id`,
          },
        },
        400,
      );
    }
    // Story 16: a sandbox id held by another project is never reused (or overwritten) for this one.
    const sandboxOwner = await db
      .prepare("SELECT project_id, status, created_at FROM studio_sandboxes WHERE sandbox_id = ? LIMIT 1")
      .bind(sandboxId)
      .first<{ project_id: string; status: string; created_at: string }>();
    if (sandboxOwner && sandboxOwner.project_id !== project) {
      return c.json(
        {
          error: {
            code: "SANDBOX_ID_IN_USE",
            message: `Sandbox "${sandboxId}" belongs to another project; choose a different sandbox id`,
          },
        },
        409,
      );
    }
    const dispatchNamespace = claim.dispatchNamespace ?? bodyData?.dispatchNamespace ?? existingActiveSandbox?.dispatch_namespace ?? "px-sandboxes";
    // Story 14.56: this sandbox's own day, never another one's: the project's newest sandbox is the one it shows and deploys to.
    const createdAt = sandboxOwner?.status === "active" ? sandboxOwner.created_at : nowIso;
    const expiresAt = callerExpiresAt ?? new Date(nowMs + SANDBOX_TTL_MS).toISOString();

    const workflows: Array<{ name: string; className: string }> = [];
    const graphs: Record<string, string> = {};
    const cronTriggers: string[] = []; // Cloudflare runs no Cron Trigger in a sandbox
    for (const wf of current.state.workflows ?? []) {
      workflows.push({ name: wf.id, className: "GraphRunner" });
      graphs[wf.id] = JSON.stringify(wf);
    }

    const sandboxTarget: PlatformSandboxDeployTarget = {
      type: "platform-sandbox",
      sandboxId,
      dispatchNamespace,
      expiresAt,
    };

    const sandboxPlatform = studioSandboxPlatformFor(c.env, project);
    const sandboxDriver = new HostedSandboxTarget({
      platform: sandboxPlatform,
      now: () => nowMs,
      clock,
    });

    // AD-V8: an MCP token's sandbox deploy needs a Studio approval bound to the revision and the build it would
    // deploy. It runs after every validation, right before the deploy, so a request that fails validation spends nothing.
    const sandboxSecretsDigest = await sha256Hex(
      JSON.stringify(
        await Promise.all(
          Object.entries(bodyData?.secrets ?? {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(async ([name, value]) => [name, await sha256Hex(value)]),
        ),
      ),
    );
    const sandboxGate = await gateDestructiveAction(
      c,
      resolved.caller,
      {
        orgId: authz.orgId,
        projectId: project,
        action: "sandbox_deploy",
        env: "preview",
        target: sandboxId,
        blueprintRev: current.revision,
        // The body's secrets (by name and value hash, never the value), expiry and clock are part of what is approved.
        planFingerprint: await sha256Hex(
          JSON.stringify({
            buildHash,
            codeHash,
            graphHash,
            sandboxId,
            dispatchNamespace,
            secrets: sandboxSecretsDigest,
            // The caller's own expiry and clock (a default expiry is derived from the time of each request, so only an
            // explicit one is bound).
            expiresAt: callerExpiresAt ?? null,
            now: callerNow ?? null,
          }),
        ),
        summary: {
          revision: current.revision,
          buildHash,
          sandboxId,
          secretNames: Object.keys(bodyData?.secrets ?? {}).sort(),
          expiresAt: callerExpiresAt ?? `default (${Math.round(SANDBOX_TTL_MS / 3_600_000)} h after the deploy)`,
          ...(callerNow !== undefined ? { clock: String(callerNow) } : {}),
        },
      },
      bodyData?.approvalId,
    );
    if (sandboxGate) return sandboxGate;
    // Recorded after the approval gate, so a refused agent deploy is not a start.
    await recordStudioOnboardingEvent(db, {
      orgId: authz.orgId,
      projectId: project,
      actorId: resolved.caller.author.id,
      step: "first_preview_deploy_started",
      metadata: {
        envName: "preview",
        targetType: "platform-sandbox",
      },
      createdAt: nowIso,
      onlyOncePerProject: true,
    });

    // Story 8.10: from here every step is reported on the project socket and recorded with its times. Reporting is
    // queued (in order, best effort) and drained before deploy_finished or deploy_failed is sent.
    const reporter = new SandboxDeployReporter({
      db,
      project,
      deployId,
      context: { sandboxId, revision: current.revision, buildHash, codeHash, graphHash },
      broadcast: (body) =>
        stub.fetch(`http://blueprint-do/deploy-broadcast?project=${encodeURIComponent(project)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
    });
    reporter.deployStarted(buildStartedMs);
    sandboxDeployStarted(c.req.raw);
    // Story 8.11: the deploy runs under waitUntil, so it finishes (and reports every step) even when the person reloads
    // or leaves and the request's connection closes; this request still waits for it and answers as before.
    const deployWork = (async (): Promise<Record<string, unknown>> => {
      let response: Record<string, unknown>;
      try {
        reporter.completed("build", "build", buildHash, buildOutcome, buildStartedMs, buildFinishedMs);
        const applyResult = await sandboxDriver.apply(
          {
            project,
            actor: resolved.caller.author.id,
            deployId,
            buildHash,
            codeHash,
            graphHash,
            bundle: {
              code: bundleCode,
              sha256: codeHash,
            },
            migrations: allMigrations,
            cronTriggers,
            workflows,
            graphs,
            schedules: cronTriggers,
            secrets: configuredSecretValues,
            // Story 11.18: nothing is uploaded for a project deleted meanwhile (sandbox-deploy-guard.ts).
            onStepStart: guardSandboxUpload(
              { env: c.env, project, orgId: authz.orgId, userId: resolved.caller.userId, target: sandboxTarget, platform: sandboxPlatform },
              (step) => reporter.provisionerStepStarted(step),
            ),
            onStep: (step) => {
              // Changed from here on, also when a later step fails. After the Worker's step, new secrets are set without one.
              if (step.status === "succeeded" || step.stepName === "worker_bundle") keepApprovalSpent(c.req.raw);
              return reporter.provisionerStepFinished(step, clock());
            },
          },
          sandboxTarget,
        );

        keepApprovalSpent(c.req.raw); // the sandbox was changed, whatever happens from here on
        // Story 17: the project's schema is applied to the sandbox D1 only, never to STUDIO_DB.
        const liveProvisionedSandbox = await sandboxPlatform.getDatabaseBindings(sandboxId);
        if (liveProvisionedSandbox) {
          const schemaStep = reporter.begin("data_schema", "data_schema", applyResult.databaseName);
          schemaStep.start(clock());
          // Story 11.25: the deploy above ran the build's migrations through the platform's ledger; this only finds what that
          // ledger still lacks (nothing, after a deploy of the same build), so it never runs a migration twice.
          const dataDescription = await describeProjectEnvironmentData(c.env, project, dataSchemas);
          await applyPreviewDataSchema(c.env, project, sandboxId, dataDescription);
          const statements = dataDescription.schemaSql.length;
          reporter.finish(
            schemaStep.stepOrder,
            statements > 0
              ? { action: "update", status: "succeeded", summary: `Applied the app's data tables to the sandbox database (${statements} statements)` }
              : { action: "unchanged", status: "skipped", summary: "The app declares no data tables" },
            clock(),
          );

          // Story 8.12: a template project's sandbox gets the template's sample rows, once per table in the life of its
          // database (template-sample-data.ts). Seeding never fails the deploy; a refusal is this step's own summary.
          const sampleTemplate = await loadProjectTemplate(db, project, authz.orgId);
          const sampleTemplateId =
            sampleTemplate && (await blueprintStillFromTemplate(stub, project, current.revision, sampleTemplate.revision)) ? sampleTemplate.templateId : null;
          if (sampleTemplateId) {
            const sampleStep = reporter.begin("sample_data", "sample_data", sampleTemplateId);
            sampleStep.start(clock());
            const seeded = await seedSandboxSampleData({
              templateId: sampleTemplateId,
              entities: current.state.entities ?? [],
              readDb: liveProvisionedSandbox.rawD1,
              writeDb: liveProvisionedSandbox.d1Binding,
              nowIso: new Date(clock()).toISOString(),
            });
            reporter.finish(sampleStep.stepOrder, { action: seeded.action, status: seeded.status, summary: seeded.summary }, clock());
          }
        }

        await moveSandboxEnd(sandboxPlatform, sandboxId, expiresAt);
        await db
          .prepare(
            `INSERT INTO studio_sandboxes (
           sandbox_id, project_id, org_id, dispatch_namespace, build_hash, code_hash, graph_hash,
           deployed_rev, preview_url, status, daily_requests_used, d1_rows_used, d1_bytes_used,
           created_at, expires_at, destroyed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, 0, 0, ?, ?, NULL)
         ON CONFLICT(sandbox_id) DO UPDATE SET
           org_id = excluded.org_id,
           dispatch_namespace = excluded.dispatch_namespace,
           build_hash = excluded.build_hash,
           code_hash = excluded.code_hash,
           graph_hash = excluded.graph_hash,
           deployed_rev = excluded.deployed_rev,
           preview_url = excluded.preview_url,
           status = 'active',
           created_at = excluded.created_at,
           expires_at = excluded.expires_at,
           destroyed_at = NULL
         WHERE studio_sandboxes.project_id = excluded.project_id`,
          )
          .bind(sandboxId, project, authz.orgId, dispatchNamespace, buildHash, codeHash, graphHash, current.revision, applyResult.url, createdAt, expiresAt)
          .run()
          .catch((cause: unknown) => {
            throw sandboxNotSaved(cause, { deployId, sandboxId, workerUrl: applyResult.url });
          });

        const event = {
          orgId: authz.orgId,
          projectId: project,
          actorId: resolved.caller.author.id,
          step: "first_preview_deploy_succeeded" as const,
          metadata: {
            deployId,
            sandboxId,
            revision: current.revision,
            buildHash,
            workerUrl: applyResult.url,
            targetType: "platform-sandbox",
          },
          createdAt: nowIso,
          onlyOncePerProject: true,
        };
        const row = {
          orgId: authz.orgId,
          projectId: project,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "sandbox.deploy",
          status: "succeeded",
          targetRef: sandboxId,
          details: {
            deployId,
            sandboxId,
            dispatchNamespace,
            revision: current.revision,
            buildHash,
            codeHash,
            graphHash,
            previewUrl: applyResult.url,
            expiresAt,
            reusedCachedBuild,
          },
          request: c.req.raw,
        };
        const logged = await recordedAfter(
          () => recordStudioOnboardingEvent(db, event),
          () => recordStudioAuditLog(db, row),
        );

        const summary = await loadProjectSandboxSummary(db, project, () => studioSandboxPlatformFor(c.env, project), nowMs).catch((cause: unknown) => {
          console.error("a deployed sandbox could not be read back:", deployId, cause instanceof Error ? cause.message : cause);
          return null;
        });

        response = {
          ok: true,
          ...logged,
          deployId,
          project,
          orgId: authz.orgId,
          sandboxId,
          dispatchNamespace,
          target: sandboxTarget,
          revision: current.revision,
          buildHash,
          codeHash,
          graphHash,
          reusedCachedBuild,
          assembleCount,
          previewUrl: applyResult.url,
          url: applyResult.url,
          versionId: applyResult.versionId,
          databaseId: applyResult.databaseId,
          createdAt,
          expiresAt,
          remainingDays: summary?.remainingDays ?? SANDBOX_TTL_DAYS,
          quotas: summary?.quotas ?? {
            dailyRequestLimit: SANDBOX_DAILY_REQUEST_LIMIT,
            dailyRequestsUsed: 0,
            d1MaxRows: SANDBOX_D1_MAX_ROWS,
            d1RowsUsed: 0,
            d1MaxBytes: SANDBOX_D1_MAX_BYTES,
            d1BytesUsed: 0,
          },
          // Story 8.10: each step also carries its number in the frames and lastDeploy (the build is step 1 there).
          steps: applyResult.steps.map((step) => ({ ...step, reportedStepOrder: reporter.reportedStepOrder(step.stepOrder) })),
          deployment: applyResult,
          ...(secretsLeftOut.length > 0 ? { secretsLeftOut } : {}),
          sandbox: summary,
        };
        // Everything that can fail is done: only now is the deploy finished.
        await reporter.deployFinished({ action: applyResult.action, url: applyResult.url, finishedMs: clock() });
      } catch (error) {
        // The failure frame names the step that was running (none when it failed after the last step); the request still
        // answers exactly as before.
        await reporter.deployFailed(error, clock());
        throw error;
      }
      return response;
    })();
    try {
      c.executionCtx.waitUntil(deployWork.catch(() => undefined));
    } catch {
      // No execution context (a direct app.fetch in tests): the request itself waits for the deploy below.
    }
    const response = await deployWork;

    return c.json(response, 200);
  });

  return router;
}
