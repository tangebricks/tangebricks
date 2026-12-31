// Issue #218: moving a sandbox to the organization's own Cloudflare account, moved from index.ts.
import { Hono } from "hono";
import { z } from "zod";
import { sha256Hex } from "@tangebricks/assembler";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { refuseConnectingProject } from "../project-org.ts";
import { verifyDeployTokenForRoute } from "../deploy-token-verification.ts";
import { gateDestructiveAction } from "../approval-gate.ts";
import { getProjectAssembleCount, studioSandboxPlatformFor } from "../studio-sandbox-platform.ts";
import { loadProjectSandboxSummary } from "../sandbox-summary.ts";
import { accountAsSeen, seesPrivateDetails, withoutAccountNames } from "../audit-details.ts";
import { moveApprovalOf, moveDestination, refuseChangedMove, refuseMoverNow, stoppedAtProduction } from "../move-approval.ts";
import { recordedAfter } from "../recorded-after.ts";
import { olderThanLastMove, withSandboxHeld } from "../sandbox-end.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import type { DeployContext } from "../deploy/context.ts";
import { ConfirmTimedJobsSchema, readDeployBody } from "../deploy/request-schemas.ts";
import { executeEnvironmentDeployment } from "../deploy/execute.ts";
import { planMove, readyForProduction, readyToMove } from "../deploy/move-secrets.ts";
import { refuseUnseenMove } from "../deploy/shown-plan.ts";
import {
  isUsableDeployToken,
  getDeployTokenMetadata,
  listProjectDeployEnvironments,
  sealDeployToken,
  upsertProjectDeployEnvironments,
} from "../security/token-vault.ts";
import { HostedSandboxTarget } from "../../../../packages/deploy/src/target.ts";

const PromoteSandboxToByocBodySchema = z
  .object({
    orgId: z.string().min(1).max(128).optional(),
    token: z.string().min(1).max(512).optional(),
    apiToken: z.string().min(1).max(512).optional(),
    tokenRef: z.string().min(1).max(128).optional(),
    accountId: z.string().max(128).optional(),
    accountName: z.string().max(120).optional(),
    deployProduction: z.boolean().optional(),
    confirmDestructive: z.boolean().optional(),
    confirmedMigrationNames: z.array(z.string()).optional(),
    confirmTimedJobs: ConfirmTimedJobsSchema,
    approvalId: z.string().min(1).max(128).optional(),
  })
  .optional();

/** Moves a project's sandbox to the organization's Cloudflare account. */
export function createSandboxMoveRoutes(deployContext: DeployContext) {
  const { appOptions } = deployContext;
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/sandbox/promote-to-byoc", async (c) => {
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

    const { raw: rawBody, data: bodyData, orgId: namedOrg, refused } = await readDeployBody(c.req, PromoteSandboxToByocBodySchema);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", namedOrg ?? c.req.query("orgId") ?? c.req.header("x-org-id"), "deploy");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    if (refused) return c.json(refused, 400);

    // Story 17: copying sample rows read unfiltered rows into STUDIO_DB; the option is gone, and asking for it fails
    // loudly rather than being silently ignored.
    if (rawBody !== null && typeof rawBody === "object" && Object.prototype.hasOwnProperty.call(rawBody, "copySampleData")) {
      return c.json(
        {
          error: {
            code: "COPY_SAMPLE_DATA_REMOVED",
            message: "copySampleData is no longer supported: sandbox rows are not copied when promoting to your Cloudflare account.",
          },
        },
        400,
      );
    }

    // Find the active (or latest) sandbox for this project
    const sandboxSummary = await loadProjectSandboxSummary(db, project, () => studioSandboxPlatformFor(c.env, project));
    if (!sandboxSummary) {
      return c.json(
        {
          error: {
            code: "SANDBOX_NOT_FOUND",
            message: `No hosted sandbox deployment found for project "${project}".`,
          },
        },
        404,
      );
    }

    // Story 14.56: what it ran went to the account then, and the app there may be newer by now. One that ended can still move.
    const alreadyMoved = () => {
      const message = `The sandbox of "${project}" was already moved to your Cloudflare account. Nothing was deployed. Deploy from the Deploys page, or start a new sandbox first.`;
      return c.json({ error: { code: "SANDBOX_ALREADY_MOVED", message } }, 409);
    };
    if (sandboxSummary.status === "promoted") return alreadyMoved();
    // Story 14.56: the one answer for a token that is not this organization's, whether or not there is one. Without this the
    // move would go to the account already connected.
    const namedToken = bodyData?.tokenRef ? await getDeployTokenMetadata(db, bodyData.tokenRef, authz.orgId) : null;
    if (bodyData?.tokenRef && !namedToken) {
      return c.json({ error: { code: "TOKEN_NOT_FOUND", message: "No Cloudflare token with that reference in this organization" } }, 404);
    }

    // Story 14.43: what moves is the sandbox's build, planned from the revision it was made from, not from the draft.
    const promoted = { from: "sandbox" as const, buildHash: sandboxSummary.buildHash, revision: sandboxSummary.deployedRev };
    const unseen = refuseUnseenMove(rawBody, promoted);
    if (unseen) return unseen;
    // Story 14.15: of two active sandboxes the newer one moves first. The same request again would put the older one over it.
    if (!(rawBody as { shown?: unknown } | undefined)?.shown && (await olderThanLastMove(db, project, sandboxSummary))) {
      const message = `The sandbox "${sandboxSummary.sandboxId}" was deployed before the last sandbox of "${project}" moved, so moving it would put older work over newer. Nothing was deployed. To move it anyway, send what it runs: shown.buildHash ${sandboxSummary.buildHash}.`;
      return c.json({ error: { code: "SANDBOX_OLDER_THAN_MOVED", message } }, 409);
    }

    // Step 1: If a plaintext Cloudflare API token was supplied inline, verify it (sealed after the approval gate below)
    const inlineToken = (bodyData?.token ?? bodyData?.apiToken ?? "").trim();
    let inlineVerification: Extract<Awaited<ReturnType<typeof verifyDeployTokenForRoute>>, { ok: true }>["report"] | null = null;
    if (inlineToken) {
      const inlineVerified = await verifyDeployTokenForRoute(c.env, inlineToken, bodyData?.accountId, appOptions.deploy);
      if (!inlineVerified.ok) return inlineVerified.response;
      const verification = inlineVerified.report;
      inlineVerification = verification;
      const seen = seesPrivateDetails(resolved.caller, authz.role) ? verification : withoutAccountNames(verification);
      if (!verification.ok || !verification.accountId) {
        const errorCode = verification.isGlobalApiKey
          ? "GLOBAL_API_KEY_REJECTED"
          : verification.status !== "active"
            ? "INVALID_OR_EXPIRED_TOKEN"
            : "MISSING_REQUIRED_PERMISSIONS";
        return c.json(
          {
            ok: false,
            verification: seen,
            error: {
              code: errorCode,
              message: seen.summaryMessage,
              missingPermissionIds: verification.missingPermissionIds,
              missingPermissionLabels: verification.missingPermissionLabels,
              remediationUrl: verification.remediationUrl,
            },
          },
          422,
        );
      }
    }
    const connectRefusal = await refuseConnectingProject(db, authz.orgId, project);
    if (connectRefusal) return c.json({ error: connectRefusal.error }, connectRefusal.status);
    const existingByocToken = inlineToken ? null : namedToken;
    // Story 11.11: a stored token is used only when it is active and not pending (a pending token deploys nothing).
    if (existingByocToken && !isUsableDeployToken(existingByocToken)) {
      return c.json(
        {
          error: {
            code: "TOKEN_NOT_ACTIVE",
            message: existingByocToken.pending
              ? "That Cloudflare token has not passed its permission check yet, so it cannot be used to deploy"
              : "That Cloudflare token is revoked or expired",
          },
        },
        409,
      );
    }

    // AD-V8: an MCP token's promotion to a Cloudflare account needs a Studio approval bound to the revision, the
    // destination account, the token that would be used (its ref, or a sha256 of an inline token, never the token), the
    // sandbox build and whether production is deployed too. It runs after the validations above and right before the
    // token is sealed and the deploy starts; a later failure gives the approval back.
    const mover = { env: c.env, project, orgId: authz.orgId, request: c.req.raw, role: authz.role, caller: resolved.caller, promoted };
    const planned = await planMove(
      mover,
      bodyData?.deployProduction === true,
      { destination: moveDestination(authz.orgId, inlineVerification, existingByocToken), destinationToken: inlineToken || undefined },
      deployContext,
    );
    if (planned instanceof Response) return planned;
    const move = await moveApprovalOf(resolved.caller, bodyData, planned.planOf);
    if (move instanceof Response) return move;
    const currentPreviewTarget = (await listProjectDeployEnvironments(db, { orgId: authz.orgId, projectId: project })).find(
      (e) => e.envName === "preview",
    )?.target;
    const byocDestination = inlineVerification
      ? { accountId: inlineVerification.accountId ?? "", token: `inline-sha256:${await sha256Hex(inlineToken)}` }
      : existingByocToken && isUsableDeployToken(existingByocToken)
        ? { accountId: existingByocToken.accountId, token: `ref:${existingByocToken.tokenRef}` }
        : { accountId: currentPreviewTarget?.accountId ?? "", token: `ref:${currentPreviewTarget?.tokenRef ?? ""}` };
    // Story 14.56: whatever else the request names is the same account, or nothing moves.
    const alsoNamed = [bodyData?.accountId?.trim(), namedToken?.accountId];
    if (alsoNamed.some((accountId) => accountId && accountId !== byocDestination.accountId)) {
      const message = `This move would go to the Cloudflare account ${byocDestination.accountId}, and the request names another one. Nothing was deployed. Send a token of the account it should go to.`;
      return c.json({ error: { code: "TOKEN_ACCOUNT_MISMATCH", message } }, 409);
    }
    move.accountId = byocDestination.accountId;
    const byocGate = await gateDestructiveAction(
      c,
      resolved.caller,
      {
        orgId: authz.orgId,
        projectId: project,
        action: "promote_to_byoc",
        env: bodyData?.deployProduction ? "production" : "preview",
        target: byocDestination.accountId,
        blueprintRev: sandboxSummary.deployedRev,
        planFingerprint: await sha256Hex(
          JSON.stringify({
            accountId: byocDestination.accountId,
            token: byocDestination.token,
            buildHash: sandboxSummary.buildHash,
            deployProduction: bodyData?.deployProduction === true,
            confirmDestructive: bodyData?.confirmDestructive === true,
            confirmedMigrationNames: [...(bodyData?.confirmedMigrationNames ?? [])].sort(),
            migrations: move.digests,
            ...(move.summary.timedJobs ? { timedJobs: move.summary.timedJobs } : {}),
            ...planned.secrets,
          }),
        ),
        summary: {
          accountId: byocDestination.accountId,
          accountName: inlineVerification?.accountName ?? existingByocToken?.accountName ?? null,
          token: byocDestination.token.startsWith("ref:") ? byocDestination.token : "inline token (sha256 bound)",
          buildHash: sandboxSummary.buildHash,
          deployProduction: bodyData?.deployProduction === true,
          ...move.summary,
          ...planned.secrets,
        },
      },
      bodyData?.approvalId,
    );
    if (byocGate) return byocGate;

    if (inlineToken && inlineVerification && inlineVerification.accountId) {
      const verification = inlineVerification;
      const resolvedAccountName = bodyData?.accountName?.trim() || verification.accountName || "Cloudflare Account";

      const sealedMeta = await sealDeployToken(
        db,
        {
          orgId: authz.orgId,
          accountId: inlineVerification.accountId,
          accountName: resolvedAccountName,
          plaintextToken: inlineToken,
          scopes: verification.permissions.filter((p) => p.granted).map((p) => p.label),
          createdBy: resolved.caller.author.id,
        },
        c.env,
      );

      await upsertProjectDeployEnvironments(db, {
        orgId: authz.orgId,
        projectIds: [project],
        accountId: sealedMeta.accountId,
        accountName: sealedMeta.accountName,
        tokenRef: sealedMeta.tokenRef,
      });
    } else if (bodyData?.tokenRef) {
      const existingToken = existingByocToken;
      if (existingToken && isUsableDeployToken(existingToken)) {
        await upsertProjectDeployEnvironments(db, {
          orgId: authz.orgId,
          projectIds: [project],
          accountId: existingToken.accountId,
          accountName: existingToken.accountName,
          tokenRef: existingToken.tokenRef,
        });
      }
    }

    // Step 2: Retrieve the existing content-addressed build artifact for the sandbox's deployed rev WITHOUT calling assemble() again
    const assembleCountBefore = getProjectAssembleCount(project);

    // The secrets Studio makes are stored and bound first; what ships is still the sandbox's build, at its revision.
    const ready = await readyToMove(mover, planned.secrets, deployContext);
    if (ready instanceof Response) return ready;
    const { ctx } = ready;
    const changed = await refuseChangedMove(c.req.raw, move, "preview", ctx);
    if (changed) return changed;
    // Another move of it may have ended since, and the app may be newer. A deploy from here on is stopped by the plan it was made for.
    const movedNow = await db
      .prepare("SELECT 1 AS hit FROM studio_sandboxes WHERE sandbox_id = ? AND project_id = ? AND status = 'promoted'")
      .bind(sandboxSummary.sandboxId, project)
      .first();
    if (movedNow) return alreadyMoved();

    const assembleCountAfter = getProjectAssembleCount(project);
    const assembleCalledDuringPromote = assembleCountAfter > assembleCountBefore;
    const reusedCachedBuild = ctx.reusedCachedBuild || !assembleCalledDuringPromote;

    const privateDetails = seesPrivateDetails(resolved.caller, authz.role);
    // Step 3: Deploy the exact same build artifact to ByocCloudflareTarget (preview, and optionally production)
    const byocPreviewResult = await executeEnvironmentDeployment(
      {
        env: c.env,
        project,
        orgId: authz.orgId,
        envName: "preview",
        caller: resolved.caller,
        ctx,
        privateDetails,
        move: bodyData ?? {},
        confirmTimedJobs: bodyData?.confirmTimedJobs,
        actionOverride: "apply",
        reusedCachedBuild,
      },
      deployContext,
    );

    let byocProductionResult: Awaited<ReturnType<typeof executeEnvironmentDeployment>> | null = null;
    if (bodyData?.deployProduction) {
      // Preview is deployed by now: whatever stops production is answered with that.
      const stopped = (reason: unknown) =>
        stoppedAtProduction(
          db,
          c.req.raw,
          {
            caller: resolved.caller,
            sandboxId: sandboxSummary.sandboxId,
            preview: { ...byocPreviewResult, environment: accountAsSeen(ctx.envRecord, privateDetails) },
          },
          reason,
        );
      try {
        const prodCtx = await readyForProduction(mover, planned.secrets, ready.generated, deployContext);
        if (!prodCtx.ok) return await stopped(prodCtx.error);
        const changedProduction = await refuseChangedMove(c.req.raw, move, "production", prodCtx);
        if (changedProduction) return await stopped(changedProduction);
        const refused = await refuseMoverNow(c.env, c.req.raw, project, authz.orgId);
        if (refused) return await stopped(refused);
        byocProductionResult = await executeEnvironmentDeployment(
          {
            env: c.env,
            project,
            orgId: authz.orgId,
            envName: "production",
            caller: resolved.caller,
            ctx: prodCtx,
            privateDetails,
            move: bodyData ?? {},
            confirmTimedJobs: bodyData?.confirmTimedJobs,
            actionOverride: "promote",
            promotedFromEnv: "preview",
            reusedCachedBuild: true,
          },
          deployContext,
        );
      } catch (error) {
        return await stopped(error);
      }
    }

    // Step 5: Retire and destroy the ephemeral HostedSandboxTarget resources
    const nowIso = new Date().toISOString();
    const sandboxDriver = new HostedSandboxTarget({
      platform: studioSandboxPlatformFor(c.env, project),
    });
    // The app runs in the account by now: a sandbox that cannot be removed stays until it expires, and the answer says so.
    let sandboxDestroyed = false;
    let sandboxKept: { sandboxKept?: "newer_deploy" } = {};
    const { sandboxId, dispatchNamespace, expiresAt, buildHash } = sandboxSummary;
    const cleanedUp = await recordedAfter(async () => {
      const held = await withSandboxHeld(db, { sandboxId, project, buildHash, expiresAt }, async () => {
        await sandboxDriver.destroy({ type: "platform-sandbox", sandboxId, dispatchNamespace, expiresAt });
        sandboxDestroyed = true;
        await db
          .prepare(
            `UPDATE studio_sandboxes SET status = 'promoted', destroyed_at = ?
             WHERE sandbox_id = ? AND project_id = ? AND build_hash = ? AND expires_at = ?`,
          )
          .bind(nowIso, sandboxId, project, buildHash, expiresAt)
          .run();
      });
      if (!held) sandboxKept = { sandboxKept: "newer_deploy" };
    });

    const moveRow = {
      orgId: authz.orgId,
      projectId: project,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "sandbox.promote_to_byoc",
      status: "succeeded",
      targetRef: sandboxSummary.sandboxId,
      details: {
        sandboxId: sandboxSummary.sandboxId,
        sandboxBuildHash: sandboxSummary.buildHash,
        byocBuildHash: byocPreviewResult.buildHash,
        buildHashMatched: byocPreviewResult.buildHash === sandboxSummary.buildHash,
        reusedCachedBuild,
        assembleCalledDuringPromote,
        sandboxDestroyed,
        ...sandboxKept,
      },
      request: c.req.raw,
    };
    const { notRecorded } = {
      ...byocPreviewResult,
      ...(byocProductionResult?.notRecorded ? { notRecorded: true as const } : {}),
      ...cleanedUp,
      ...(await recordedAfter(() => recordStudioAuditLog(db, moveRow))),
    };

    // The move is done and recorded: a failure to read it back is not one of the move.
    const updatedEnvironments = await listProjectDeployEnvironments(db, { orgId: authz.orgId, projectId: project }).catch((cause: unknown) => {
      console.error("a move was recorded but not read back:", byocPreviewResult.deployId, cause instanceof Error ? cause.message : cause);
      return null;
    });

    return c.json(
      {
        ok: true,
        ...(notRecorded ? { notRecorded } : {}),
        project,
        orgId: authz.orgId,
        sandboxId: sandboxSummary.sandboxId,
        sandboxBuildHash: sandboxSummary.buildHash,
        byocBuildHash: byocPreviewResult.buildHash,
        buildHash: byocPreviewResult.buildHash,
        codeHash: byocPreviewResult.codeHash,
        graphHash: byocPreviewResult.graphHash,
        buildHashMatched: byocPreviewResult.buildHash === sandboxSummary.buildHash,
        reusedCachedBuild,
        assembleCalledDuringPromote,
        sandboxDestroyed,
        oldSandboxDestroyed: sandboxDestroyed,
        ...sandboxKept,
        byocDeployment: byocPreviewResult,
        byocDeploy: byocPreviewResult.deployment,
        ...(byocProductionResult ? { byocProductionDeployment: byocProductionResult } : {}),
        previewEnvironment: byocPreviewResult.environment,
        environment: byocPreviewResult.environment,
        ...(updatedEnvironments ? { environments: updatedEnvironments.map((environment) => accountAsSeen(environment, privateDetails)) } : {}),
      },
      200,
    );
  });

  return router;
}
