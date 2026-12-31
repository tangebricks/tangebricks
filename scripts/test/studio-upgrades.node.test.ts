import { createHash } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import { createStudioApiApp } from "../../apps/studio-api/src/index.ts";
import type { Catalog } from "../../packages/assembler/src/index.ts";
import { diffAssembledProjects, lockOfFiles, upgradeAckKey } from "../../packages/assembler/src/index.ts";
import { catalog as shipped } from "../../packages/assembler/catalog.generated.ts";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { KEY_HEADER, MIN_KEY_LENGTH, createGatedWorker } from "../../packages/deploy/src/worker/gate.ts";
import { createStudioCall } from "../lib/live-studio.ts";
import { createNodeStudioEnv } from "../lib/studio-node-env.ts";
import { releaseBundleSources } from "../lib/upgrade-drill.ts";
import { liveProofOps } from "../live-studio-deploy.ts";

// Story 6.1: Studio's brick upgrades end to end on its real routes (in-process, Studio's real Cloudflare client against the
// fake Cloudflare). Studio is booted on catalog A, then on a catalog with a patch (B), a major (C) and an older version of
// one brick, always over the same Studio state, as a Studio release would change its catalog.

const TOKEN = "cfut_StudioUpgradesOfflineToken61aaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ROOT = "upgrade-root-secret-0123456789abcdef";
const BRICK = "credit-wallet";
const PROJECT = "tangebricks-test-6a6a6a6a";

const closers: Array<() => void> = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
});

function withVersion(base: Catalog, version: string): Catalog {
  const copy = structuredClone(base);
  copy.bricks[BRICK]!.manifest.version = version;
  // a release changes the catalog's own version too
  copy.catalogVersion = createHash("sha256").update(`${base.catalogVersion}:${BRICK}@${version}`).digest("hex");
  return copy;
}
const A = shipped.bricks[BRICK]!.manifest.version;
const [maj, min, pat] = A.split(".").map(Number) as [number, number, number];
const B = `${maj}.${min}.${pat + 1}`;
const C = `${maj + 1}.0.0`;

/** Story 4.8: a stand-in for Cloudflare's answer to one request; null passes it on to the fake. */
type CloudflareIntercept = (request: Request) => Promise<Response | null>;

async function world(options: { intercept?: CloudflareIntercept } = {}) {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
  /** The names of the Worker secrets Studio puts, in the order it puts them. */
  const secretPuts: string[] = [];
  const cloudflare = async (request: Request) => {
    if (request.method === "PUT" && /\/workers\/scripts\/[^/]+\/secrets$/.test(new URL(request.url).pathname)) {
      secretPuts.push(String(((await request.clone().json()) as { name?: unknown }).name));
    }
    return (await options.intercept?.(request)) ?? fake.fetch(request);
  };
  const studio = createNodeStudioEnv({ rootSecret: ROOT });
  closers.push(() => studio.close());
  const bundled: Array<{ envName: string; lock: string | undefined }> = [];
  // The uploaded Worker stands for its build: its text carries the build's lock, so A and B are different code.
  const bundle = async (input: { project: string; envName: string; files: Record<string, string> }) => {
    bundled.push({ envName: input.envName, lock: input.files["project.json"] });
    const digest = createHash("sha256")
      .update(input.files["project.json"] ?? "")
      .digest("hex");
    return { code: `// ${digest}\nexport class GraphRunner {}\nexport default { fetch() { return new Response("ok"); } };` };
  };
  // The deployed Worker: its keyed /healthz answers.
  const workerFetch = async (request: Request) =>
    new Response(JSON.stringify(request.headers.get(KEY_HEADER) ? { ok: true } : { error: "unauthorized" }), {
      status: request.headers.get(KEY_HEADER) ? 200 : 401,
      headers: { "content-type": "application/json" },
    });
  /** `bundleSources`: a bundler that keeps other releases' brick sources answers by the build's lock (see the rollback). */
  const studioOn = (catalog: Catalog, bundleSources?: (input: { files: Record<string, string> }) => Record<string, string> | null) =>
    createStudioCall(
      createStudioApiApp({ catalog, deploy: { fetch: cloudflare, workerFetch, bundle, ...(bundleSources ? { bundleSources } : {}), sleep: async () => {} } }),
      studio.env,
    );
  const call = studioOn(withVersion(shipped, A));
  const signup = await call("POST", "/api/auth/signup", { email: "owner@upgrades.test", password: "Password12345!", name: "Owner" });
  const session = String(signup.body.token);
  const orgId = String((await call("POST", "/api/orgs", { name: "Upgrades", slug: "upgrades-6-1" }, session)).body.id);
  await call("POST", `/api/orgs/${orgId}/projects`, { project: PROJECT }, session);
  const connect = await call("POST", `/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: TOKEN, accountId: ACCOUNT, projectId: PROJECT }, session);
  expect(connect.status).toBe(201);
  const ops = await call("POST", `/api/projects/${PROJECT}/ops`, { summary: "app", ops: liveProofOps() }, session, orgId);
  expect(ops.status, JSON.stringify(ops.body).slice(0, 600)).toBe(200);
  const lockIn = async (envName: string) => {
    const row = await studio.env.STUDIO_DB.prepare(
      "SELECT b.files_json FROM project_environments e JOIN builds b ON b.build_hash = e.build_hash AND b.project_id = e.project_id WHERE e.project_id = ? AND e.env_name = ?",
    )
      .bind(PROJECT, envName)
      .first<{ files_json: string }>();
    return row ? lockOfFiles(JSON.parse(row.files_json) as Record<string, string>) : null;
  };
  const filesIn = async (envName: string) => {
    const row = await studio.env.STUDIO_DB.prepare(
      "SELECT b.files_json FROM project_environments e JOIN builds b ON b.build_hash = e.build_hash AND b.project_id = e.project_id WHERE e.project_id = ? AND e.env_name = ?",
    )
      .bind(PROJECT, envName)
      .first<{ files_json: string }>();
    return JSON.parse(row!.files_json) as Record<string, string>;
  };
  const versionOf = async (envName: string) => (await lockIn(envName))?.bricks?.find((b) => b.id === BRICK)?.version ?? null;
  /** The reviewed change: the upgrade's own ops, proposed and accepted by the owner. */
  const acceptUpgrade = async (on: ReturnType<typeof studioOn>) => {
    const upgrades = await on("GET", `/api/projects/${PROJECT}/environments/preview/upgrades`, undefined, session, orgId);
    const apply = upgrades.body.apply as { ops: unknown[] };
    const proposal = await on("POST", `/api/projects/${PROJECT}/proposals`, { summary: "Upgrade bricks", ops: apply.ops }, session, orgId);
    expect(proposal.status, JSON.stringify(proposal.body).slice(0, 400)).toBe(200);
    const accepted = await on("POST", `/api/projects/${PROJECT}/proposals/${String(proposal.body.proposalId)}/accept`, {}, session, orgId);
    expect(accepted.status, JSON.stringify(accepted.body).slice(0, 400)).toBe(200);
    return upgrades;
  };
  return { fake, studio, studioOn, call, session, orgId, lockIn, filesIn, versionOf, acceptUpgrade, bundled, secretPuts };
}

/** Story 4.8: the deployed Worker's gate (the real one), in front of an app that always answers. */
const gate = createGatedWorker({ app: { fetch: () => new Response("ok") }, demoHtml: "" });

/** What each version answers a keyed GET /healthz with, running the real gate with that version's own secrets. */
async function gateAnswers(w: Awaited<ReturnType<typeof world>>, script: string, versions: Array<{ versionId: string }>, key: string) {
  const out: Array<{ versionId: string; status: number }> = [];
  for (const v of versions) {
    const res = await gate.fetch(new Request("https://w.test/healthz", { headers: { [KEY_HEADER]: key } }), w.fake.versionSecretEnv(script, v.versionId), {});
    out.push({ versionId: v.versionId, status: res.status });
  }
  return out;
}

/** The first deployment of an environment whose build runs this version of the brick. */
async function readDeployId(w: Awaited<ReturnType<typeof world>>, envName: string, version: string): Promise<string> {
  const rows = await w.studio.env.STUDIO_DB.prepare(
    "SELECT d.deploy_id, b.files_json FROM deployments d JOIN builds b ON b.build_hash = d.build_hash AND b.project_id = d.project_id WHERE d.project_id = ? AND d.env_name = ? ORDER BY d.created_at ASC, d.rowid ASC",
  )
    .bind(PROJECT, envName)
    .all<{ deploy_id: string; files_json: string }>();
  const hit = (rows.results ?? []).find(
    (r) => lockOfFiles(JSON.parse(r.files_json) as Record<string, string>)?.bricks?.find((b) => b.id === BRICK)?.version === version,
  );
  if (!hit) throw new Error(`no ${envName} deployment of ${BRICK}@${version}`);
  return hit.deploy_id;
}

describe("Studio brick upgrades (story 6.1)", () => {
  test(
    "upgrade available, a reviewed patch upgrade to preview then production, a major refused until acknowledged, a downgrade refused, and a rollback back to A",
    { timeout: 180_000 },
    async () => {
      const w = await world();
      const { session, orgId } = w;
      const P = `/api/projects/${PROJECT}/environments`;

      // Story 10.5: before any deploy, nothing is deployed and no brick is in a lock.
      const undeployed = await w.call("GET", `${P}/preview/upgrades`, undefined, session, orgId);
      expect(undeployed.body).toMatchObject({ deployed: null, bricks: [], deployedBricks: [] });

      // ---- A: a fresh deploy has no previous lock and behaves as before
      const first = await w.call("POST", `${P}/preview/deploy`, {}, session, orgId);
      expect(first.status, JSON.stringify(first.body).slice(0, 600)).toBe(200);
      const promotedA = await w.call("POST", `${P}/production/promote`, {}, session, orgId);
      expect(promotedA.status, JSON.stringify(promotedA.body).slice(0, 600)).toBe(200);
      expect(await w.versionOf("production")).toBe(A);
      const filesA = await w.filesIn("production");
      const none = await w.call("GET", `${P}/production/upgrades`, undefined, session, orgId);
      expect(none.body).toMatchObject({ upgradeAvailable: false, highest: null, bricks: [], apply: null });
      // Story 10.5: the bricks the deployed lock holds, so a brick turned on since the deploy is not "current".
      expect(none.body.deployedBricks).toContain(BRICK);

      // ---- Studio now serves release B (a patch of one brick)
      const onB = w.studioOn(withVersion(shipped, B));
      const available = await onB("GET", `${P}/production/upgrades`, undefined, session, orgId);
      expect(available.status).toBe(200);
      expect(available.body).toMatchObject({
        upgradeAvailable: true,
        highest: "patch",
        bricks: [{ id: BRICK, from: A, to: B, kind: "patch" }],
        requiresAcknowledgement: [],
        deployed: { revision: expect.any(Number) },
      });
      // the plan answers the same, for the agent's deploy_plan
      const plan = await onB("POST", `${P}/production/plan`, {}, session, orgId);
      expect((plan.body.upgrades as { highest?: string }).highest).toBe("patch");
      // a redeploy with no reviewed change does not upgrade anything: the build is the same revision's (A), and a Studio
      // whose bricks are B's will not bundle it (its code would not be the build): refused, nothing uploaded
      const redeploy = await onB("POST", `${P}/preview/deploy`, {}, session, orgId);
      expect((redeploy.body.error as { code?: string } | undefined)?.code, JSON.stringify(redeploy.body).slice(0, 400)).toBe("BUILD_SOURCE_MISMATCH");
      expect(await w.versionOf("preview")).toBe(A);

      // the upgrade is a reviewed change: proposed, accepted, deployed to preview, then promoted
      await w.acceptUpgrade(onB);
      const preview = await onB("POST", `${P}/preview/deploy`, {}, session, orgId);
      expect(preview.status, JSON.stringify(preview.body).slice(0, 600)).toBe(200);
      expect(await w.versionOf("preview")).toBe(B);
      const promotedB = await onB("POST", `${P}/production/promote`, {}, session, orgId);
      expect(promotedB.status, JSON.stringify(promotedB.body).slice(0, 600)).toBe(200);
      expect(await w.versionOf("production")).toBe(B);
      // 0 hand-merged files: only the lock and generated files differ between A's build and B's
      const diff = diffAssembledProjects(filesA, await w.filesIn("production"));
      expect(diff).toMatchObject({ ok: true, lockChanged: true, handMerged: [] });
      expect((await onB("GET", `${P}/production/upgrades`, undefined, session, orgId)).body.upgradeAvailable).toBe(false);

      // ---- a major (C): available, flagged, and refused by default; nothing is deployed
      const onC = w.studioOn(withVersion(shipped, C));
      const major = await onC("GET", `${P}/preview/upgrades`, undefined, session, orgId);
      expect(major.body).toMatchObject({ highest: "major", requiresAcknowledgement: [upgradeAckKey(BRICK, C)] });
      await w.acceptUpgrade(onC);
      const previewBefore = await w.lockIn("preview");
      const refusedPlan = await onC("POST", `${P}/preview/plan`, {}, session, orgId);
      expect(refusedPlan.status).toBe(422);
      const refused = await onC("POST", `${P}/preview/deploy`, {}, session, orgId);
      expect(refused.status).toBe(422);
      expect(refused.body.error).toMatchObject({ code: "UPGRADE_MAJOR_REQUIRES_ACK", requiresAcknowledgement: [upgradeAckKey(BRICK, C)] });
      expect(String((refused.body.error as { message: string }).message)).toMatch(/Nothing was deployed/);
      expect(await w.lockIn("preview")).toEqual(previewBefore);
      // a malformed acknowledgement acknowledges nothing: the request is refused by the name of the field (story 14.55)
      const malformed = await onC("POST", `${P}/preview/deploy`, { acknowledgeUpgrades: [`${BRICK}@${maj + 1}; drop`] }, session, orgId);
      expect(malformed.status).toBe(400);
      expect(malformed.body.error).toMatchObject({ code: "INVALID_DEPLOY_BODY", fields: ["acknowledgeUpgrades.0"] });
      // an agent's deploy is refused the same way, before any approval is even asked
      const issued = await onC(
        "POST",
        `/api/orgs/${orgId}/mcp-tokens`,
        { clientName: "upgrade-agent", projectId: PROJECT, scopes: ["read", "edit", "deploy"] },
        session,
      );
      expect(issued.status).toBe(201);
      const agent = await onC(
        "POST",
        "/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "deploy_apply", arguments: { project: PROJECT, env: "preview" } } },
        String(issued.body.token),
      );
      const agentResult = agent.body.result as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(agentResult.isError).toBe(true);
      expect(agentResult.content?.[0]?.text).toContain("UPGRADE_MAJOR_REQUIRES_ACK");
      const agentPlan = await onC(
        "POST",
        "/mcp",
        // Story 11.4: Production's plan is of Preview's deployed build (still B here), so the refused move is Preview's.
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "deploy_plan", arguments: { project: PROJECT, env: "preview" } } },
        String(issued.body.token),
      );
      expect((agentPlan.body.result as { content?: Array<{ text?: string }> }).content?.[0]?.text).toContain("UPGRADE_MAJOR_REQUIRES_ACK");
      expect(await w.lockIn("preview")).toEqual(previewBefore);
      // acknowledged through the API parameter, it deploys
      const acked = await onC("POST", `${P}/preview/deploy`, { acknowledgeUpgrades: [upgradeAckKey(BRICK, C)] }, session, orgId);
      expect(acked.status, JSON.stringify(acked.body).slice(0, 600)).toBe(200);
      expect(await w.versionOf("preview")).toBe(C);
      // promoting that build to production checks the reused build too, and so does Production's plan (story 11.4: of
      // Preview's build, which now runs C)
      const prodPlanRefused = await onC("POST", `${P}/production/plan`, {}, session, orgId);
      expect(prodPlanRefused.status).toBe(422);
      expect((prodPlanRefused.body.error as { code?: string }).code).toBe("UPGRADE_MAJOR_REQUIRES_ACK");
      const promoteRefused = await onC("POST", `${P}/production/promote`, {}, session, orgId);
      expect((promoteRefused.body.error as { code?: string }).code).toBe("UPGRADE_MAJOR_REQUIRES_ACK");
      expect(await w.versionOf("production")).toBe(B);

      // ---- a downgrade (Studio back on B while preview runs C) is refused, acknowledged or not
      await w.acceptUpgrade(onB).catch(() => undefined);
      const bump = await onB(
        "POST",
        `/api/projects/${PROJECT}/ops`,
        { summary: "touch", ops: [{ opId: "touch-1", type: "set_metadata", metadata: { description: "a new revision" } }] },
        session,
        orgId,
      );
      expect(bump.status).toBe(200);
      const down = await onB("POST", `${P}/preview/deploy`, { acknowledgeUpgrades: [`${BRICK}@${maj}`] }, session, orgId);
      expect(down.status).toBe(422);
      expect((down.body.error as { code?: string }).code).toBe("BRICK_DOWNGRADE_REFUSED");
      expect(await w.versionOf("preview")).toBe(C);

      // ---- rollback of production to A's deployment: the lock is A again, and the upgrade shows as available again
      const history = await onB("GET", `${P}/production/deployments`, undefined, session, orgId);
      const deployments = (history.body.deployments as Array<{ deployId?: string; deploymentId?: string; buildHash?: string }>) ?? [];
      const target = deployments.find((d) => d.buildHash === (promotedA.body.buildHash ?? (promotedA.body.environment as { buildHash?: string })?.buildHash));
      const targetId = target?.deployId ?? target?.deploymentId ?? String(promotedA.body.deployId);
      // a Studio whose bricks are B's would re-bundle A's build with B's code: refused before anything is uploaded
      const wrongCode = await onB("POST", `${P}/production/rollback`, { targetDeploymentId: targetId }, session, orgId);
      expect((wrongCode.body.error as { code?: string } | undefined)?.code, JSON.stringify(wrongCode.body).slice(0, 400)).toBe("BUILD_SOURCE_MISMATCH");
      expect(await w.versionOf("production")).toBe(B);
      // a rollback is tied to its environment: a preview deployment is not production's to return to
      const previewDeployId = await readDeployId(w, "preview", A);
      const otherEnv = await onB("POST", `${P}/production/rollback`, { targetDeploymentId: previewDeployId }, session, orgId);
      expect((otherEnv.body.error as { code?: string } | undefined)?.code).toBe("ROLLBACK_TARGET_OTHER_ENVIRONMENT");
      // the Studio that keeps every release's bricks (as the live drill's bundler does) bundles A's build with A's code
      const releases = releaseBundleSources([{ catalog: withVersion(shipped, A) }, { catalog: withVersion(shipped, B) }, { catalog: withVersion(shipped, C) }]);
      const onAll = w.studioOn(withVersion(shipped, B), releases);
      const rollback = await onAll("POST", `${P}/production/rollback`, { targetDeploymentId: targetId }, session, orgId);
      expect(rollback.status, JSON.stringify(rollback.body).slice(0, 600)).toBe(200);
      expect(await w.versionOf("production")).toBe(A);
      expect((await onB("GET", `${P}/production/upgrades`, undefined, session, orgId)).body).toMatchObject({ highest: "patch" });
      // what was uploaded each time is the build's own lock (A, B, C, then A again on rollback)
      const uploaded = w.bundled.map((b) => lockOfFiles({ "project.json": b.lock ?? "" })?.bricks?.find((x) => x.id === BRICK)?.version);
      expect(uploaded.at(-1)).toBe(A);

      // ---- preview runs C; rolled back to A, then "back" to C's deployment: moving forward across a major needs the ack
      const previewC = await readDeployId(w, "preview", C);
      const previewA = await onAll("POST", `${P}/preview/rollback`, { targetDeploymentId: await readDeployId(w, "preview", A) }, session, orgId);
      expect(previewA.status, JSON.stringify(previewA.body).slice(0, 400)).toBe(200);
      expect(await w.versionOf("preview")).toBe(A);
      const forward = await onAll("POST", `${P}/preview/rollback`, { targetDeploymentId: previewC }, session, orgId);
      expect(forward.status).toBe(422);
      expect(forward.body.error).toMatchObject({ code: "UPGRADE_MAJOR_REQUIRES_ACK", requiresAcknowledgement: [upgradeAckKey(BRICK, C)] });
      expect(await w.versionOf("preview")).toBe(A);
      const forwardAcked = await onAll(
        "POST",
        `${P}/preview/rollback`,
        { targetDeploymentId: previewC, acknowledgeUpgrades: [upgradeAckKey(BRICK, C)] },
        session,
        orgId,
      );
      expect(forwardAcked.status, JSON.stringify(forwardAcked.body).slice(0, 400)).toBe(200);
      expect(await w.versionOf("preview")).toBe(C);
    },
  );

  test(
    "story 6.2: an acknowledgement covers one brick only, an agent's acknowledgement needs the owner's approval (listed in it and bound to it), and MCP says how to acknowledge",
    { timeout: 180_000 },
    async () => {
      const w = await world();
      const { session, orgId } = w;
      const P = `/api/projects/${PROJECT}/environments`;
      expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).status).toBe(200);
      const live = (await w.lockIn("preview"))!;
      const other = live.bricks!.find((b) => b.id !== BRICK)!;
      const otherMajor = `${Number(other.version.split(".")[0]) + 1}.0.0`;
      // a Studio release with two majors: BRICK at C and another brick of the app at its next major
      const twoMajors = withVersion(shipped, C);
      twoMajors.bricks[other.id]!.manifest.version = otherMajor;
      twoMajors.catalogVersion = createHash("sha256").update(`${twoMajors.catalogVersion}:${other.id}@${otherMajor}`).digest("hex");
      const on = w.studioOn(twoMajors);
      await w.acceptUpgrade(on);
      const ackBrick = upgradeAckKey(BRICK, C);
      const ackOther = upgradeAckKey(other.id, otherMajor);

      // ---- two majors, one acknowledged: still refused, for the other only; nothing deployed
      const one = await on("POST", `${P}/preview/deploy`, { acknowledgeUpgrades: [ackBrick] }, session, orgId);
      expect(one.status).toBe(422);
      expect(one.body.error).toMatchObject({ code: "UPGRADE_MAJOR_REQUIRES_ACK", requiresAcknowledgement: [ackOther] });
      expect(await w.lockIn("preview")).toEqual(live);

      // ---- the agent: deploy_plan without acknowledgements is refused with a self-correction hint
      const issued = await on(
        "POST",
        `/api/orgs/${orgId}/mcp-tokens`,
        { clientName: "upgrade-agent-6-2", projectId: PROJECT, scopes: ["read", "edit", "deploy"] },
        session,
      );
      expect(issued.status).toBe(201);
      const agentToken = String(issued.body.token);
      let rpcId = 0;
      const tool = async (name: string, args: Record<string, unknown>) => {
        rpcId += 1;
        const res = await on("POST", "/mcp", { jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name, arguments: args } }, agentToken);
        const result = res.body.result as { isError?: boolean; content?: Array<{ text?: string }> };
        return { isError: result.isError === true, body: JSON.parse(result.content?.[0]?.text ?? "{}") as Record<string, any> };
      };
      const plan = await tool("deploy_plan", { project: PROJECT, env: "preview" });
      expect(plan.isError).toBe(true);
      expect([...(plan.body.requiresAcknowledgement as string[])].sort()).toEqual([ackBrick, ackOther].sort());
      expect(plan.body.issues[0]).toMatchObject({ code: "UPGRADE_MAJOR_REQUIRES_ACK", path: "/acknowledgeUpgrades" });
      expect(String(plan.body.issues[0].suggestedFix)).toContain("acknowledgeUpgrades");
      expect(String(plan.body.issues[0].suggestedFix)).toContain("approve");
      // acknowledged, the plan passes
      const planned = await tool("deploy_plan", { project: PROJECT, env: "preview", acknowledgeUpgrades: [ackBrick, ackOther] });
      expect(planned.isError, JSON.stringify(planned.body).slice(0, 400)).toBe(false);
      // deploy_apply without them gets the same hint
      const bare = await tool("deploy_apply", { project: PROJECT, env: "preview" });
      expect(bare.isError).toBe(true);
      expect(bare.body.error.code).toBe("UPGRADE_MAJOR_REQUIRES_ACK");
      expect(bare.body.issues[0].code).toBe("UPGRADE_MAJOR_REQUIRES_ACK");

      // ---- deploy_apply with the acknowledgements: the agent cannot acknowledge on its own, the owner approves them
      const asked = await tool("deploy_apply", { project: PROJECT, env: "preview", acknowledgeUpgrades: [ackBrick, ackOther] });
      expect(asked.isError).toBe(true);
      expect(asked.body.error.code).toBe("APPROVAL_REQUIRED");
      expect(String(asked.body.error.message)).toContain(ackBrick);
      expect(await w.lockIn("preview")).toEqual(live);
      const approvalId = String(asked.body.error.approvalId);
      const pending = await on("GET", `/api/projects/${PROJECT}/approvals?status=pending`, undefined, session, orgId);
      const approval = (pending.body.approvals as Array<{ approvalId: string; summary: Record<string, unknown> }>).find((a) => a.approvalId === approvalId)!;
      expect(approval.summary.acknowledgedMajors).toEqual(
        [
          { acknowledge: ackBrick, brick: BRICK, from: A, to: C },
          { acknowledge: ackOther, brick: other.id, from: other.version, to: otherMajor },
        ].sort((x, y) => x.acknowledge.localeCompare(y.acknowledge)),
      );
      expect((await on("POST", `/api/projects/${PROJECT}/approvals/${approvalId}/approve`, {}, session, orgId)).status).toBe(200);

      // a replay with other acknowledgements (the exact version acknowledges the same major, but is not what was approved)
      const replay = await tool("deploy_apply", { project: PROJECT, env: "preview", approvalId, acknowledgeUpgrades: [`${BRICK}@${C}`, ackOther] });
      expect(replay.isError).toBe(true);
      expect(replay.body.error.code).toBe("APPROVAL_STALE");
      expect(await w.lockIn("preview")).toEqual(live);

      // the approved acknowledgements deploy both majors
      const applied = await tool("deploy_apply", { project: PROJECT, env: "preview", approvalId, acknowledgeUpgrades: [ackOther, ackBrick] });
      expect(applied.isError, JSON.stringify(applied.body).slice(0, 400)).toBe(false);
      expect(await w.versionOf("preview")).toBe(C);
      expect((await w.lockIn("preview"))!.bricks!.find((b) => b.id === other.id)!.version).toBe(otherMajor);
    },
  );

  test("a brick removed and added back is checked against the highest version the environment ever ran", { timeout: 180_000 }, async () => {
    const w = await world();
    const { session, orgId } = w;
    const P = `/api/projects/${PROJECT}/environments`;
    const EXTRA = "feature-flags";
    const v = shipped.bricks[EXTRA]!.manifest.version;
    const at = (version: string) => {
      const copy = withVersion(shipped, A);
      copy.bricks[EXTRA]!.manifest.version = version;
      copy.catalogVersion = createHash("sha256").update(`${copy.catalogVersion}:${EXTRA}@${version}`).digest("hex");
      return copy;
    };
    const ops = (list: unknown[]) => w.call("POST", `/api/projects/${PROJECT}/ops`, { summary: "edit", ops: list }, session, orgId);
    expect((await ops([{ opId: "ff-on", type: "enable_brick", brickId: EXTRA, config: {} }])).status).toBe(200);
    expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).status).toBe(200);
    expect((await ops([{ opId: "ff-off", type: "remove_brick", brickId: EXTRA }])).status).toBe(200);
    expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).status).toBe(200);
    expect((await w.lockIn("preview"))?.bricks?.some((b) => b.id === EXTRA)).toBe(false);

    // added back at the next major: the same refusal as a direct major
    const major = `${Number(v.split(".")[0]) + 1}.0.0`;
    const onMajor = w.studioOn(at(major));
    const back = await onMajor(
      "POST",
      `/api/projects/${PROJECT}/ops`,
      { summary: "back", ops: [{ opId: "ff-back", type: "enable_brick", brickId: EXTRA, config: {} }] },
      session,
      orgId,
    );
    expect(back.status).toBe(200);
    const refused = await onMajor("POST", `${P}/preview/deploy`, {}, session, orgId);
    expect(refused.body.error).toMatchObject({ code: "UPGRADE_MAJOR_REQUIRES_ACK", requiresAcknowledgement: [upgradeAckKey(EXTRA, major)] });
    // added back older than it ran: a downgrade
    const older = w.studioOn(at("0.1.0"));
    const down = await older("POST", `${P}/preview/deploy`, {}, session, orgId);
    expect((down.body.error as { code?: string }).code).toBe("BRICK_DOWNGRADE_REFUSED");
    // story 6.2 (after the downgrade check: asking builds and caches this revision): an agent's acknowledged deploy of it asks for approval, and the approval names the real move (from the
    // highest version the environment ran, as the gate compares it), not "no major in this plan"
    const issued = await onMajor(
      "POST",
      `/api/orgs/${orgId}/mcp-tokens`,
      { clientName: "readded-agent", projectId: PROJECT, scopes: ["read", "edit", "deploy"] },
      session,
    );
    expect(issued.status).toBe(201);
    const asked = await onMajor(
      "POST",
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "deploy_apply", arguments: { project: PROJECT, env: "preview", acknowledgeUpgrades: [upgradeAckKey(EXTRA, major)] } },
      },
      String(issued.body.token),
    );
    const askedBody = JSON.parse((asked.body.result as { content: Array<{ text: string }> }).content[0]!.text) as {
      error: { code: string; approvalId: string };
    };
    expect(askedBody.error.code).toBe("APPROVAL_REQUIRED");
    const pending = await onMajor("GET", `/api/projects/${PROJECT}/approvals?status=pending`, undefined, session, orgId);
    const approval = (pending.body.approvals as Array<{ approvalId: string; summary: Record<string, unknown> }>).find(
      (a) => a.approvalId === askedBody.error.approvalId,
    )!;
    expect(approval.summary.acknowledgedMajors).toEqual([{ acknowledge: upgradeAckKey(EXTRA, major), brick: EXTRA, from: v, to: major }]);
    // acknowledged, the major deploys
    const acked = await onMajor("POST", `${P}/preview/deploy`, { acknowledgeUpgrades: [upgradeAckKey(EXTRA, major)] }, session, orgId);
    expect(acked.status, JSON.stringify(acked.body).slice(0, 400)).toBe(200);
  });

  test("an unreadable deployed lock refuses the plan, the deploy and the upgrade check (DEPLOYED_LOCK_UNREADABLE)", { timeout: 120_000 }, async () => {
    const w = await world();
    const { session, orgId } = w;
    const P = `/api/projects/${PROJECT}/environments`;
    expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).status).toBe(200);
    const row = await w.studio.env.STUDIO_DB.prepare("SELECT build_hash FROM project_environments WHERE project_id = ? AND env_name = 'preview'")
      .bind(PROJECT)
      .first<{ build_hash: string }>();
    const files = await w.filesIn("preview");
    let n = 0;
    const touch = async () => {
      n += 1;
      const res = await w.call(
        "POST",
        `/api/projects/${PROJECT}/ops`,
        { summary: "t", ops: [{ opId: `touch-${n}`, type: "set_metadata", metadata: { description: `edit ${n}` } }] },
        session,
        orgId,
      );
      expect(res.status).toBe(200);
    };
    for (const broken of [
      JSON.stringify({ ...files, "project.json": "{not json" }),
      JSON.stringify({ ...files, "project.json": JSON.stringify({ bricks: "all of them" }) }),
      JSON.stringify({ ...files, "project.json": JSON.stringify({ bricks: [{ id: BRICK }] }) }),
      "{not json",
    ]) {
      await w.studio.env.STUDIO_DB.prepare("UPDATE builds SET files_json = ? WHERE build_hash = ?").bind(broken, row!.build_hash).run();
      await touch();
      for (const route of ["plan", "deploy"]) {
        const res = await w.call("POST", `${P}/preview/${route}`, {}, session, orgId);
        expect(res.status, route).toBe(422);
        expect((res.body.error as { code?: string }).code, route).toBe("DEPLOYED_LOCK_UNREADABLE");
      }
      const upgrades = await w.call("GET", `${P}/preview/upgrades`, undefined, session, orgId);
      expect((upgrades.body.error as { code?: string }).code).toBe("DEPLOYED_LOCK_UNREADABLE");
    }
    // the deployed build gone altogether
    await w.studio.env.STUDIO_DB.prepare("DELETE FROM builds WHERE build_hash = ?").bind(row!.build_hash).run();
    await touch();
    const gone = await w.call("POST", `${P}/preview/deploy`, {}, session, orgId);
    expect((gone.body.error as { code?: string }).code).toBe("DEPLOYED_LOCK_UNREADABLE");
  });

  test(
    "the access key is the last secret put, and is put again after any other secret: a keyed smoke check proves every secret is on the serving version",
    { timeout: 120_000 },
    async () => {
      // Story 6.1 live drill: a promotion passed its keyed smoke check while the version serving requests still lacked
      // BETTER_AUTH_SECRET (the key was put first, the brick secret last), and the sign-up straight after answered 500.
      const w = await world();
      const { session, orgId } = w;
      const P = `/api/projects/${PROJECT}/environments`;
      const store = (value: string) =>
        w.call(
          "POST",
          `/api/projects/${PROJECT}/secrets`,
          {
            ref: "sec_px_drill_secret",
            kind: "brick_secret",
            label: "PX_DRILL_SECRET",
            appOrBrick: BRICK,
            value,
            bindTarget: { targetKind: "brick", targetId: BRICK, secretName: "PX_DRILL_SECRET" },
          },
          session,
          orgId,
        );
      expect((await store("first-value-0123456789")).status).toBe(200);
      expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).status).toBe(200);
      // Story 4.8: a first deploy carries every secret on its upload, so nothing is put and every version holds them all.
      expect(w.secretPuts).toEqual([]);
      const carried = (name: string) =>
        ((w.fake.metadataOf(name)?.bindings ?? []) as Array<{ type: string; name: string }>).filter((b) => b.type === "secret_text").map((b) => b.name);
      expect(carried(`px-${PROJECT}-preview`)).toEqual(expect.arrayContaining(["POC_ACCESS_KEY", "PX_DRILL_SECRET"]));
      // the promotion of that build: production's first upload carries every secret, too
      expect((await w.call("POST", `${P}/production/promote`, {}, session, orgId)).status).toBe(200);
      expect(w.secretPuts).toEqual([]);
      expect(carried(`px-${PROJECT}-production`)).toEqual(expect.arrayContaining(["POC_ACCESS_KEY", "PX_DRILL_SECRET"]));
      // only a brick secret changes: it is put, then the (unchanged) key again, so the keyed check still proves it
      w.secretPuts.length = 0;
      expect((await store("second-value-0123456789")).status).toBe(200);
      expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).status).toBe(200);
      expect(w.secretPuts).toEqual(["PX_DRILL_SECRET", "POC_ACCESS_KEY"]);
      // nothing changes: nothing is put
      w.secretPuts.length = 0;
      expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).body.action).toBe("noop");
      expect(w.secretPuts).toEqual([]);
    },
  );

  test(
    "story 4.8 FIRST_DEPLOY_RACE: once a first deploy reports success, every version Cloudflare may still serve holds the access key, so no request gets the keyless 503",
    { timeout: 120_000 },
    async () => {
      // A secret put makes and deploys a new version (the fake gives each version its own env). Before story 4.8 the first
      // upload went out with no secrets and they were put one at a time, the key last: the smoke check passed on the last
      // version, but the upload's version (and every one before the key) had been deployed without it, and a request the
      // edge still routed there got the gate's 503 "this deployment has no access key configured".
      const w = await world();
      const P = `/api/projects/${PROJECT}/environments`;
      const deployed = await w.call("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
      expect(deployed.status, JSON.stringify(deployed.body).slice(0, 400)).toBe(200);
      const script = `px-${PROJECT}-preview`;
      const key = w.fake.secretOf(script, "POC_ACCESS_KEY")!;
      expect(key.length).toBeGreaterThanOrEqual(MIN_KEY_LENGTH);
      const served = w.fake.deployedVersionSecrets(script);
      expect(served.length).toBeGreaterThan(0);
      // Every deployed version's answer to a keyed request, from the real gate run with that version's own env.
      expect(await gateAnswers(w, script, served, key)).toEqual(served.map((v) => ({ versionId: v.versionId, status: 200 })));
      // The gate is still fail-closed: an env without the key answers the keyless 503.
      const keyless = await gate.fetch(new Request("https://w.test/healthz", { headers: { [KEY_HEADER]: key } }), {}, {});
      expect(keyless.status).toBe(503);
      expect(await keyless.json()).toEqual({ error: "this deployment has no access key configured" });

      // The Worker loses its key out of band (or a failed earlier deploy left it without one), and the code is unchanged:
      // the redeploy uploads again carrying the key, and no version it deploys lacks it.
      const lost = await w.fake.fetch(
        new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${script}/secrets/POC_ACCESS_KEY`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${TOKEN}` },
        }),
      );
      expect(lost.status).toBe(200);
      const before = w.fake.deployedVersionSecrets(script).length;
      w.secretPuts.length = 0;
      const redeployed = await w.call("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
      expect(redeployed.status, JSON.stringify(redeployed.body).slice(0, 400)).toBe(200);
      expect(w.secretPuts).toEqual([]);
      const during = w.fake.deployedVersionSecrets(script).slice(before);
      expect(during.length).toBeGreaterThan(0);
      const rekey = w.fake.secretOf(script, "POC_ACCESS_KEY")!;
      expect(await gateAnswers(w, script, during, rekey)).toEqual(during.map((v) => ({ versionId: v.versionId, status: 200 })));
    },
  );

  test(
    "story 4.8: a Cloudflare refusal of an upload that quotes its secret values never shows them in the answer or the audit log",
    { timeout: 120_000 },
    async () => {
      let quoted: string[] = [];
      const w = await world({
        // Cloudflare refuses the upload with an error that echoes its metadata, secret values included.
        intercept: async (request) => {
          const path = new URL(request.url).pathname;
          if (request.method !== "PUT" || !/\/workers\/scripts\/[^/]+$/.test(path)) return null;
          const meta = JSON.parse(await ((await request.clone().formData()).get("metadata") as Blob).text()) as {
            bindings: Array<{ type: string; text?: string }>;
          };
          quoted = meta.bindings.filter((b) => b.type === "secret_text").map((b) => String(b.text));
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10021, message: `invalid metadata: ${quoted.join(", ")}` }], messages: [], result: null }),
            {
              status: 400,
              headers: { "content-type": "application/json" },
            },
          );
        },
      });
      const P = `/api/projects/${PROJECT}/environments`;
      const failed = await w.call("POST", `${P}/preview/deploy`, {}, w.session, w.orgId);
      expect(failed.status).toBe(502);
      expect((failed.body.error as { code?: string }).code).toBe("CLOUDFLARE_ERROR");
      expect(quoted.length).toBeGreaterThan(0);
      const audit = await w.studio.env.STUDIO_DB.prepare("SELECT details_json FROM studio_audit_log WHERE project_id = ?")
        .bind(PROJECT)
        .all<{ details_json: string | null }>();
      const auditText = (audit.results ?? []).map((r) => r.details_json ?? "").join("\n");
      expect(auditText).toContain("CLOUDFLARE_ERROR");
      const answer = JSON.stringify(failed.body);
      expect(answer).toContain("invalid metadata");
      for (const value of quoted) {
        expect(answer).not.toContain(value);
        expect(auditText).not.toContain(value);
      }
    },
  );

  test(
    "story 6.3: the upgrade review of the reference app on GET upgrades, the plan and MCP's deploy_plan: version changes, notes, migrations and settings",
    { timeout: 180_000 },
    async () => {
      const w = await world();
      const { session, orgId } = w;
      const P = `/api/projects/${PROJECT}/environments`;
      expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).status).toBe(200);
      const live = (await w.lockIn("preview"))!;
      const other = live.bricks!.find((b) => b.id !== BRICK)!;
      const otherMajor = `${Number(other.version.split(".")[0]) + 1}.0.0`;
      const minor = `${maj}.${min + 1}.0`;
      const notes = '<script>alert("review")</script> adds a review column & <b>a scratch table drop</b>';

      // a Studio release: BRICK at its next minor (notes with markup, an additive and a destructive migration, a new
      // setting), and another brick of the app at its next major (no notes for that version)
      const release = withVersion(shipped, minor);
      const entry = release.bricks[BRICK]!;
      entry.changelog = { [minor]: notes, ...entry.changelog };
      entry.manifest.migrations = [...entry.manifest.migrations, "migrations/0098_review_column.sql", "migrations/0099_review_scratch_drop.sql"];
      entry.files["migrations/0098_review_column.sql"] = "ALTER TABLE cw_wallets ADD COLUMN review_note TEXT;\n";
      entry.files["migrations/0099_review_scratch_drop.sql"] = "DROP TABLE IF EXISTS cw_review_scratch;\n";
      entry.manifest.settings = { ...entry.manifest.settings, reviewLimit: { type: "integer", min: 0, max: 10, default: 3, since: minor } };
      release.bricks[other.id]!.manifest.version = otherMajor;
      const on = w.studioOn(release);

      type ReviewBrick = {
        id: string;
        from: string;
        to: string;
        kind: string;
        acknowledgement: { key: string; acknowledged: boolean } | null;
        changelog: Array<{ version: string; notes: string | null }>;
        migrations: Array<{ name: string; destructive?: string }> | null;
        settings: Array<Record<string, unknown>>;
      };
      const reviewOf = (body: Record<string, unknown>) => (body.review as { bricks: ReviewBrick[] }).bricks;

      // ---- GET upgrades: all four parts, per brick
      const upgrades = await on("GET", `${P}/preview/upgrades`, undefined, session, orgId);
      expect(upgrades.status).toBe(200);
      const review = reviewOf(upgrades.body);
      const brick = review.find((b) => b.id === BRICK)!;
      expect(brick).toMatchObject({ from: A, to: minor, kind: "minor", acknowledgement: null });
      // the notes as written (Studio renders them as text)
      expect(brick.changelog).toEqual([{ version: minor, notes }]);
      expect(brick.migrations!.map((m) => m.name)).toEqual([`${BRICK}__0098_review_column.sql`, `${BRICK}__0099_review_scratch_drop.sql`]);
      expect(brick.migrations![0]!.destructive).toBeUndefined();
      expect(String(brick.migrations![1]!.destructive)).toContain("cw_review_scratch");
      expect(brick.settings).toEqual([{ setting: "reviewLimit", change: "added", to: 3 }]);
      const major = review.find((b) => b.id === other.id)!;
      expect(major).toMatchObject({
        from: other.version,
        to: otherMajor,
        kind: "major",
        acknowledgement: { key: upgradeAckKey(other.id, otherMajor), acknowledged: false },
        changelog: [{ version: otherMajor, notes: null }],
        migrations: [],
      });

      // the agent's acknowledgements, passed to GET upgrades (as MCP does on a refusal), show as given
      const withAck = await on(
        "GET",
        `${P}/preview/upgrades?acknowledgeUpgrades=${encodeURIComponent(upgradeAckKey(other.id, otherMajor))}`,
        undefined,
        session,
        orgId,
      );
      expect(reviewOf(withAck.body).find((b) => b.id === other.id)!.acknowledgement).toEqual({ key: upgradeAckKey(other.id, otherMajor), acknowledged: true });

      // ---- the plan of the reviewed upgrade, acknowledged: the same review of exactly the build it deploys
      await w.acceptUpgrade(on);
      const ack = upgradeAckKey(other.id, otherMajor);
      const plan = await on("POST", `${P}/preview/plan`, { acknowledgeUpgrades: [ack] }, session, orgId);
      expect(plan.status, JSON.stringify(plan.body).slice(0, 400)).toBe(200);
      const planned = reviewOf(plan.body.upgrades as Record<string, unknown>);
      expect(planned.find((b) => b.id === other.id)!.acknowledgement).toEqual({ key: ack, acknowledged: true });
      const plannedMigrations = planned.find((b) => b.id === BRICK)!.migrations!;
      expect(plannedMigrations.map((m) => m.name)).toEqual([
        expect.stringMatching(new RegExp(`^\\d{4}_${BRICK}__0098_review_column\\.sql$`)),
        expect.stringMatching(new RegExp(`^\\d{4}_${BRICK}__0099_review_scratch_drop\\.sql$`)),
      ]);
      // the destructive one is what the plan's own guard blocks on
      const destructiveNames = ((plan.body.d1 as { destructiveWarnings: Array<{ migrationName: string }> }).destructiveWarnings ?? []).map(
        (d) => d.migrationName,
      );
      expect(destructiveNames).toContain(plannedMigrations[1]!.name);
      expect(plannedMigrations[1]!.destructive).toBeTruthy();

      // ---- MCP: the same review, compact; refused without the acknowledgement, with the review to read first
      const issued = await on(
        "POST",
        `/api/orgs/${orgId}/mcp-tokens`,
        { clientName: "review-agent", projectId: PROJECT, scopes: ["read", "edit", "deploy"] },
        session,
      );
      expect(issued.status).toBe(201);
      let rpcId = 0;
      const tool = async (name: string, args: Record<string, unknown>) => {
        rpcId += 1;
        const res = await on("POST", "/mcp", { jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name, arguments: args } }, String(issued.body.token));
        const result = res.body.result as { isError?: boolean; content?: Array<{ text?: string }> };
        return { isError: result.isError === true, body: JSON.parse(result.content?.[0]?.text ?? "{}") as Record<string, any> };
      };
      const refused = await tool("deploy_plan", { project: PROJECT, env: "preview" });
      expect(refused.isError).toBe(true);
      const compact = refused.body.upgradeReview as Array<Record<string, unknown>>;
      expect(compact.find((b) => b.brick === other.id)).toMatchObject({
        move: `${other.version} -> ${otherMajor} (major)`,
        acknowledgement: `${ack} needed`,
        notes: [`${otherMajor}: no notes`],
      });
      const compactBrick = compact.find((b) => b.brick === BRICK)!;
      expect(compactBrick.move).toBe(`${A} -> ${minor} (minor)`);
      expect((compactBrick.notes as string[])[0]).toContain('<script>alert("review")</script>');
      expect(compactBrick.migrations).toEqual([
        `${BRICK}__0098_review_column.sql`,
        `${BRICK}__0099_review_scratch_drop.sql (destructive, blocked until confirmed)`,
      ]);
      expect(compactBrick.settings).toEqual(["reviewLimit added (default 3)"]);
      const acked = await tool("deploy_plan", { project: PROJECT, env: "preview", acknowledgeUpgrades: [ack] });
      expect(acked.isError, JSON.stringify(acked.body).slice(0, 400)).toBe(false);
      const ackedReview = acked.body.upgrades.review as Array<Record<string, unknown>>;
      expect(ackedReview.find((b) => b.brick === other.id)!.acknowledgement).toBe(`${ack} given`);
      expect((ackedReview.find((b) => b.brick === BRICK)!.migrations as string[]).some((m) => m.includes("(destructive"))).toBe(true);
      // nothing was deployed by any of this
      expect(await w.lockIn("preview")).toEqual(live);

      // ---- a release whose new setting has no valid default: listed as needing a value
      const needs = withVersion(shipped, `${maj}.${min}.${pat + 1}`);
      needs.bricks[BRICK]!.manifest.settings = {
        ...needs.bricks[BRICK]!.manifest.settings,
        reviewContact: { type: "string", default: "", maxLength: 100, pattern: "^[a-z]+@[a-z.]+$" },
      };
      const needing = await w.studioOn(needs)("GET", `${P}/preview/upgrades`, undefined, session, orgId);
      expect(reviewOf(needing.body).find((b) => b.id === BRICK)!.settings).toEqual([
        { setting: "reviewContact", change: "added", to: "", needsValue: true, problem: expect.stringContaining("reviewContact") },
      ]);
    },
  );

  test(
    "story 6.3 review: an earlier brick's new migration renumbers the later ones; only it is pending and runs, nothing re-runs; the review is the server's own (re-added brick, cached build)",
    { timeout: 180_000 },
    async () => {
      const w = await world();
      const { session, orgId } = w;
      const P = `/api/projects/${PROJECT}/environments`;
      const EXTRA = "feature-flags";
      const ops = (on: ReturnType<typeof w.studioOn>, list: unknown[]) =>
        on("POST", `/api/projects/${PROJECT}/ops`, { summary: "edit", ops: list }, session, orgId);
      // A with the extra brick, to preview and production; then the extra brick removed (deployed to preview)
      expect((await ops(w.call, [{ opId: "ff-on", type: "enable_brick", brickId: EXTRA, config: {} }])).status).toBe(200);
      expect((await w.call("POST", `${P}/preview/deploy`, {}, session, orgId)).status).toBe(200);
      expect((await w.call("POST", `${P}/production/promote`, {}, session, orgId)).status).toBe(200);
      expect((await ops(w.call, [{ opId: "ff-off", type: "remove_brick", brickId: EXTRA }])).status).toBe(200);
      const previewA = await w.call("POST", `${P}/preview/deploy`, {}, session, orgId);
      expect(previewA.status, JSON.stringify(previewA.body).slice(0, 400)).toBe(200);
      const live = (await w.lockIn("preview"))!;
      const filesBefore = await w.filesIn("preview");
      const migrationsBefore = Object.keys(filesBefore).filter((p) => p.startsWith("migrations/"));
      // the first brick in the app's order adds a migration: every later migration file gets a new counter
      const first = live.bricks![0]!.id;
      const firstFrom = live.bricks![0]!.version;
      const [fa, fb] = firstFrom.split(".").map(Number) as [number, number, number];
      const firstTo = `${fa}.${fb + 1}.0`;
      const extraFrom = shipped.bricks[EXTRA]!.manifest.version;
      const [ea, eb, ec] = extraFrom.split(".").map(Number) as [number, number, number];
      const release = withVersion(shipped, A);
      const entry = release.bricks[first]!;
      entry.manifest.version = firstTo;
      entry.manifest.migrations = [...entry.manifest.migrations, "migrations/0097_review_extra.sql"];
      entry.files["migrations/0097_review_extra.sql"] = "CREATE TABLE IF NOT EXISTS review_extra (id TEXT PRIMARY KEY, note TEXT);\n";
      release.bricks[EXTRA]!.manifest.version = `${ea}.${eb}.${ec + 1}`;
      release.catalogVersion = createHash("sha256").update(`${release.catalogVersion}:${first}@${firstTo}`).digest("hex");
      const on = w.studioOn(release);
      // the extra brick is added back (at a patch): its migrations already ran in this environment
      expect((await ops(on, [{ opId: "ff-back", type: "enable_brick", brickId: EXTRA, config: {} }])).status).toBe(200);
      await w.acceptUpgrade(on);

      type ReviewBrick = { id: string; migrations: Array<{ name: string }> | null };
      const newKey = `${first}__0097_review_extra.sql`;
      // ---- GET upgrades: the first brick's one new migration; the re-added brick lists none
      const got = ((await on("GET", `${P}/preview/upgrades`, undefined, session, orgId)).body.review as { bricks: ReviewBrick[] }).bricks;
      expect(got.find((b) => b.id === first)!.migrations).toEqual([{ name: newKey }]);
      expect(got.find((b) => b.id === EXTRA)!.migrations).toEqual([]);

      // ---- the plan: only the genuinely new migration is pending (the renumbered ones and the re-added brick's are not)
      const plan = await on("POST", `${P}/preview/plan`, {}, session, orgId);
      expect(plan.status, JSON.stringify(plan.body).slice(0, 400)).toBe(200);
      const pending = (plan.body.d1 as { pendingMigrations: string[] }).pendingMigrations;
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatch(new RegExp(`^\\d{4}_${newKey.replace(/[.]/g, "\\.")}$`));
      const planned = (plan.body.upgrades as { review: { bricks: ReviewBrick[] } }).review.bricks;
      expect(planned.find((b) => b.id === first)!.migrations).toEqual([{ name: pending[0] }]);
      expect(planned.find((b) => b.id === EXTRA)!.migrations).toEqual([]);
      // the build did renumber: files of later bricks moved to new counters
      const filesAfterPlan = (await w.studio.env.STUDIO_DB.prepare("SELECT files_json FROM builds WHERE build_hash = ?")
        .bind(String(plan.body.buildHash ?? (plan.body.worker as { nextBuildHash: string }).nextBuildHash))
        .first<{ files_json: string }>())!;
      const renumbered = Object.keys(JSON.parse(filesAfterPlan.files_json) as Record<string, string>).filter(
        (p) => p.startsWith("migrations/") && !migrationsBefore.includes(p) && !p.endsWith(newKey),
      );
      expect(renumbered.length).toBeGreaterThan(0);

      // ---- deploy: the account's ledger gets exactly one new row, and nothing ran twice
      const ledger = () =>
        w.fake
          .rows(String((plan.body.d1 as { databaseName: string }).databaseName), "SELECT name FROM _projectx_migrations ORDER BY rowid")
          .map((r) => String(r.name));
      const before = ledger();
      const deployed = await on("POST", `${P}/preview/deploy`, {}, session, orgId);
      expect(deployed.status, JSON.stringify(deployed.body).slice(0, 600)).toBe(200);
      const after = ledger();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.slice(before.length)).toEqual([pending[0]]);
      // Studio's own record keeps the names that ran, and adds only the new one
      const state = await w.studio.env.STUDIO_DB.prepare("SELECT deployed_state_json FROM project_environments WHERE project_id = ? AND env_name = 'preview'")
        .bind(PROJECT)
        .first<{ deployed_state_json: string }>();
      const recorded = (JSON.parse(state!.deployed_state_json) as { appliedMigrations: string[] }).appliedMigrations;
      expect(recorded.filter((n) => n.endsWith(newKey))).toEqual([pending[0]]);
      expect(new Set(recorded.map((n) => n.replace(/^\d+_/, ""))).size).toBe(recorded.length);
      // a plan of the same revision again: nothing pending, no review left
      const again = await on("POST", `${P}/preview/plan`, {}, session, orgId);
      expect((again.body.d1 as { pendingMigrations: string[] }).pendingMigrations).toEqual([]);

      // ---- production's plan reuses preview's cached build: its review is of that build (the server's own)
      const prodPlan = await on("POST", `${P}/production/plan`, {}, session, orgId);
      expect(prodPlan.status, JSON.stringify(prodPlan.body).slice(0, 400)).toBe(200);
      expect(prodPlan.body.reusedCachedBuild).toBe(true);
      const prodReview = (prodPlan.body.upgrades as { review: { bricks: Array<ReviewBrick & { from: string; to: string }> } }).review.bricks;
      expect(prodReview.find((b) => b.id === first)).toMatchObject({ from: firstFrom, to: firstTo, migrations: [{ name: pending[0] }] });
      // production still runs the extra brick (never removed there): a patch, nothing new to run
      expect(prodReview.find((b) => b.id === EXTRA)!.migrations).toEqual([]);
      expect((prodPlan.body.d1 as { pendingMigrations: string[] }).pendingMigrations).toEqual([pending[0]]);
      const promoted = await on("POST", `${P}/production/promote`, {}, session, orgId);
      expect(promoted.status, JSON.stringify(promoted.body).slice(0, 600)).toBe(200);
    },
  );

  test("GET upgrades needs a caller with access to the project", async () => {
    const w = await world();
    const anonymous = await w.call("GET", `/api/projects/${PROJECT}/environments/preview/upgrades`);
    expect(anonymous.status).toBe(401);
    const stranger = String(
      (await w.call("POST", "/api/auth/signup", { email: "stranger@upgrades.test", password: "Password12345!", name: "Stranger" })).body.token,
    );
    const denied = await w.call("GET", `/api/projects/${PROJECT}/environments/preview/upgrades`, undefined, stranger, w.orgId);
    expect([403, 404]).toContain(denied.status);
    const badEnv = await w.call("GET", `/api/projects/${PROJECT}/environments/staging/upgrades`, undefined, w.session, w.orgId);
    expect(badEnv.status).toBe(400);
  });
});
