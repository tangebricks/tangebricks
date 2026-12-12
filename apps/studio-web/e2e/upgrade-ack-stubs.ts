// Story 6.2: a Studio whose next deploy moves two bricks across a major. The e2e backend serves one catalog, so the
// environment routes of acme-saas are answered here (as story 6.1's refusal shape): the plan, deploy, promote and
// rollback of acme-saas are refused with UPGRADE_MAJOR_REQUIRES_ACK until both majors are acknowledged. Nothing reaches
// the backend's deploy target. Every refused or accepted request body is recorded, so a test waits on what was sent.
import type { Page, Route } from "@playwright/test";

const PROJECT = "acme-saas";

export const MAJORS = [
  { brick: "brick-alpha", from: "1.4.0", to: "2.0.0", acknowledge: "brick-alpha@2" },
  { brick: "brick-beta", from: "3.1.2", to: "4.0.0", acknowledge: "brick-beta@4" },
] as const;

export interface SentRequest {
  route: "plan" | "deploy" | "promote" | "rollback";
  envName: "preview" | "production";
  body: Record<string, unknown>;
  refused: boolean;
  /** Set once the answer has been sent to the page. */
  answered: boolean;
}

export interface MajorUpgradeStudioOptions {
  /** The plan passes without acknowledgements (only deploy, promote and rollback refuse), as when the build is reused. */
  planAccepts?: boolean;
  /** The first plan request (or the `holdPlanAt`th) is answered only once this settles (an answer that arrives late). */
  holdFirstPlan?: Promise<void>;
  /** Story 11.3: which plan request `holdFirstPlan` holds (1 by default; 2 when the deploy plan sheet plans first). */
  holdPlanAt?: number;
}

const hash = (c: string) => c.repeat(64);

function refusal(acks: readonly string[]) {
  const open = MAJORS.filter((m) => !acks.includes(m.acknowledge));
  if (open.length === 0) return null;
  return {
    ok: false,
    error: {
      code: "UPGRADE_MAJOR_REQUIRES_ACK",
      message: `${open.map((m) => `brick "${m.brick}" major upgrade from ${m.from} to ${m.to} requires explicit acknowledgement ("${m.acknowledge}")`).join("; ")}. Nothing was deployed.`,
      remediation: `Read the brick's changelog for the breaking changes, then plan and deploy again with acknowledgeUpgrades: ${JSON.stringify(open.map((m) => m.acknowledge))}.`,
      refusals: open.map((m) => ({
        code: "UPGRADE_MAJOR_REQUIRES_ACK",
        brick: m.brick,
        from: m.from,
        to: m.to,
        acknowledge: m.acknowledge,
        message: `brick "${m.brick}" major upgrade from ${m.from} to ${m.to} requires explicit acknowledgement ("${m.acknowledge}")`,
      })),
      requiresAcknowledgement: open.map((m) => m.acknowledge),
    },
  };
}

function plan(envName: "preview" | "production") {
  return {
    project: PROJECT,
    envName,
    revision: 9,
    action: "update",
    worker: { scriptName: `px-${PROJECT}-${envName}`, currentBuildHash: hash("a"), nextBuildHash: hash("b"), changed: true },
    d1: { databaseName: `px-${PROJECT}-${envName}-db`, createDatabase: false, pendingMigrations: [], pendingMigrationSql: {}, destructiveWarnings: [] },
    queues: [],
    cronTriggers: { currentCrons: [], nextCrons: [], schedulesCount: 0, changed: false },
    workflows: [],
    secrets: [],
    blockers: [],
  };
}

function deployment(envName: "preview" | "production", deployId: string, revision: number, build: string, createdAt: string) {
  return {
    deployId,
    versionNumber: revision,
    versionLabel: `v${revision}`,
    projectId: PROJECT,
    orgId: "org_e2e",
    envName,
    revision,
    buildHash: hash(build),
    codeHash: hash(build),
    graphHash: hash(build),
    action: "update",
    status: "succeeded",
    reusedCachedBuild: false,
    liveWithoutRedeploy: false,
    noChanges: false,
    rollbackFromDeploymentId: null,
    workerUrl: `https://px-${PROJECT}-${envName}.example.dev`,
    versionId: `ver_${deployId}`,
    databaseId: "db_e2e",
    actorId: "alice",
    createdAt,
  };
}

/** Preview's history: the live deployment (r8) and an older one (r6) whose build runs both bricks at their next major. */
export const ROLL_FORWARD_TARGET = "dep_e2e_6_2_r6";

function environments() {
  const target = { type: "byoc", accountId: "0".repeat(32), tokenRef: "cft_e2e_6_2", envName: "preview" };
  const preview = {
    projectId: PROJECT,
    orgId: "org_e2e",
    envName: "preview",
    target,
    accountName: "E2E account",
    deployedRev: 8,
    buildHash: hash("a"),
    codeHash: hash("a"),
    graphHash: hash("a"),
    status: "deployed",
    updatedAt: "2026-11-30T10:00:00.000Z",
    deployments: [
      deployment("preview", "dep_e2e_6_2_r8", 8, "a", "2026-11-30T10:00:00.000Z"),
      deployment("preview", ROLL_FORWARD_TARGET, 6, "c", "2026-11-29T10:00:00.000Z"),
    ],
  };
  return {
    project: PROJECT,
    orgId: "org_e2e",
    activeToken: {
      tokenRef: "cft_e2e_6_2",
      orgId: "org_e2e",
      accountId: "0".repeat(32),
      accountName: "E2E account",
      tokenLast4: "6262",
      scopes: [],
      status: "active",
      createdAt: "2026-11-29T00:00:00.000Z",
      lastVerifiedAt: "2026-11-30T00:00:00.000Z",
    },
    environments: [preview],
    sandbox: null,
  };
}

/** Answers acme-saas's environment routes as a Studio with two unacknowledged majors; returns what was sent. */
export async function stubMajorUpgradeStudio(page: Page, options: MajorUpgradeStudioOptions = {}): Promise<SentRequest[]> {
  const sent: SentRequest[] = [];
  let plans = 0;
  await page.route(/\/api\/projects\/acme-saas\/environments(\?.*)?$/, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: environments() }) : route.continue(),
  );
  await page.route(/\/api\/projects\/acme-saas\/environments\/(preview|production)\/upgrades(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        project: PROJECT,
        envName: "preview",
        catalogVersion: hash("f"),
        deployed: { buildHash: hash("a"), revision: 8 },
        upgradeAvailable: true,
        highest: "major",
        bricks: MAJORS.map((m) => ({ id: m.brick, from: m.from, to: m.to, kind: "major" })),
        requiresAcknowledgement: MAJORS.map((m) => m.acknowledge),
      },
    }),
  );
  await page.route(/\/api\/projects\/acme-saas\/environments\/(preview|production)\/(plan|deploy|promote|rollback)(\?.*)?$/, async (route) => {
    const m = /\/environments\/(preview|production)\/(plan|deploy|promote|rollback)/.exec(route.request().url())!;
    const envName = m[1] as SentRequest["envName"];
    const kind = m[2] as SentRequest["route"];
    const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    const acks = Array.isArray(body.acknowledgeUpgrades) ? (body.acknowledgeUpgrades as string[]) : [];
    const refused = kind === "plan" && options.planAccepts ? null : refusal(acks);
    const record: SentRequest = { route: kind, envName, body, refused: refused !== null, answered: false };
    sent.push(record);
    if (kind === "plan" && (plans += 1) === (options.holdPlanAt ?? 1) && options.holdFirstPlan) await options.holdFirstPlan;
    await answer(route, refused, kind, envName, body);
    record.answered = true;
  });
  return sent;
}

async function answer(
  route: Route,
  refused: ReturnType<typeof refusal>,
  kind: SentRequest["route"],
  envName: SentRequest["envName"],
  body: Record<string, unknown>,
): Promise<void> {
  if (refused) return route.fulfill({ status: 422, json: refused });
  if (kind === "plan") return route.fulfill({ json: plan(envName) });
  if (kind === "rollback") {
    return route.fulfill({
      json: {
        ok: true,
        ...(body.dryRun === true ? { dryRun: true } : { deployId: "dep_e2e_6_2_r10", statusMessage: "Rolled back to r6", revision: 6, buildHash: hash("c") }),
        rollbackFromDeploymentId: "dep_e2e_6_2_r8",
        targetDeploymentId: ROLL_FORWARD_TARGET,
        project: PROJECT,
        orgId: "org_e2e",
        envName,
        reusedCachedBuild: true,
        assembleCount: 0,
        plan: plan(envName),
      },
    });
  }
  return route.fulfill({
    json: {
      ok: true,
      deployId: "dep_e2e_6_2_r9",
      project: PROJECT,
      envName,
      revision: 9,
      buildHash: hash("b"),
      codeHash: hash("b"),
      graphHash: hash("b"),
      action: "update",
      statusMessage: "deployed",
      reusedCachedBuild: false,
      assembleCount: 1,
      liveWithoutRedeploy: false,
      noChanges: false,
      steps: [],
      deployment: { url: `https://px-${PROJECT}-${envName}.example.dev`, buildHash: hash("b") },
      plan: plan(envName),
      ...(kind === "promote" ? { promotedFromEnv: "preview" } : {}),
    },
  });
}

/** A pending approval of an agent's deploy that acknowledges both majors (answers the approvals list of acme-saas). */
export async function stubAcknowledgingApproval(page: Page): Promise<void> {
  const approval = {
    approvalId: "apr_e2e_6_2",
    orgId: "org_e2e",
    projectId: PROJECT,
    action: "deploy",
    env: "preview",
    target: null,
    blueprintRev: 9,
    planFingerprint: hash("9"),
    status: "pending",
    requestedBy: { tokenId: "mcp_e2e_6_2", clientName: "upgrade-agent", userId: null },
    decidedBy: null,
    summary: {
      planAction: "update",
      revision: 9,
      deployedRev: 8,
      buildHash: hash("b"),
      acknowledgeUpgrades: MAJORS.map((m) => m.acknowledge),
      acknowledgedMajors: MAJORS.map((m) => ({ acknowledge: m.acknowledge, brick: m.brick, from: m.from, to: m.to })),
    },
    createdAt: new Date().toISOString(),
    decidedAt: null,
    consumedAt: null,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  };
  await page.route(/\/api\/projects\/acme-saas\/approvals(\?.*)?$/, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { approvals: [approval] } }) : route.continue(),
  );
}

/** Story 6.4: acme-saas's environments as above (preview live at r8, the older r6 deployment), for the rollback stubs. */
export const acmeEnvironments = environments;
