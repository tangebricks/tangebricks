// Story 11.3: the deploy plan sheet's pure logic. What the plan creates, changes and removes, its SQL, the "Before you
// deploy" checks from the plan response, the Cloudflare token line from the tokens list, the majors to acknowledge and the
// data to confirm (story 11.4), and a finished deploy's steps. Nothing is assumed to pass: a check no answer carries is not made up.
import { describe, expect, it } from "vitest";
import type { CloudflareTokenMetadataSummary, DeployExecutionResponse, DeployPlanPayload } from "../src/api.ts";
import { addTokenOptions } from "../src/pages/connected/connected-face.ts";
import {
  deployedSteps,
  destructiveStep,
  issueTarget,
  needTarget,
  planBlocked,
  planChecks,
  planParts,
  planTokenRef,
  reviewMajors,
  tokenLine,
} from "../src/pages/deploys/plan-face.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");

function plan(overrides: Partial<DeployPlanPayload> = {}): DeployPlanPayload {
  return {
    envName: "preview",
    revision: 9,
    deployedRev: null,
    action: "create",
    worker: { scriptName: "px-acme-preview", currentBuildHash: null, nextBuildHash: "abcdef0123456789", changed: true },
    d1: {
      databaseName: "px-acme-preview-db",
      createDatabase: true,
      pendingMigrations: ["0001_invoices.sql"],
      pendingMigrationSql: { "0001_invoices.sql": "CREATE TABLE invoices (id TEXT PRIMARY KEY);" },
      destructiveWarnings: [],
    },
    queues: [{ queueName: "px-acme-jobs", action: "create" }],
    cronTriggers: { currentCrons: [], nextCrons: ["0 * * * *"], schedulesCount: 1, changed: true },
    workflows: [{ workflowName: "low-balance", className: "LowBalance", action: "create" }],
    secrets: [],
    blockers: [],
    preflight: {
      tokenPermissions: { ok: true, accountId: "acct", accountName: "Acme", tokenRef: "tok_pre", scopes: [] },
      readiness: { ok: true, ready: true, issues: [] },
      secrets: { ok: true, items: [] },
    },
    ...overrides,
  };
}

function token(overrides: Partial<CloudflareTokenMetadataSummary> = {}): CloudflareTokenMetadataSummary {
  return {
    tokenRef: "tok_1",
    orgId: "org_1",
    accountId: "acct",
    accountName: "Acme",
    tokenLast4: "4411",
    scopes: [],
    status: "active",
    createdAt: "2026-12-01T00:00:00Z",
    lastVerifiedAt: "2026-12-10T11:55:00Z",
    ...overrides,
  };
}

describe("planParts", () => {
  it("lists a first deploy's resources as creates, with its SQL", () => {
    const parts = planParts(plan());
    expect(parts.creates.map((i) => `${i.kind}:${i.name}`)).toEqual([
      "App code:px-acme-preview",
      "Database:px-acme-preview-db",
      "Queue:px-acme-jobs",
      "Workflow:low-balance",
      "Schedule:0 * * * *",
    ]);
    expect(parts.changes).toEqual([]);
    expect(parts.removes).toEqual([]);
    expect(parts.sql).toEqual([{ name: "0001_invoices.sql", sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY);", destructive: false }]);
  });

  it("lists a later deploy's changes, and the schedules it drops as removes", () => {
    const parts = planParts(
      plan({
        action: "update",
        worker: { scriptName: "px-acme-preview", currentBuildHash: "old", nextBuildHash: "new", changed: true },
        d1: { databaseName: "db", createDatabase: false, pendingMigrations: ["0002_x.sql"], destructiveWarnings: [] },
        queues: [{ queueName: "q", action: "unchanged" }],
        workflows: [{ workflowName: "w", className: "W", action: "update" }],
        cronTriggers: { currentCrons: ["0 * * * *"], nextCrons: ["*/5 * * * *"], schedulesCount: 1, changed: true },
      }),
    );
    expect(parts.creates).toEqual([]);
    expect(parts.changes.map((i) => `${i.kind}:${i.name}`)).toEqual(["App code:px-acme-preview", "Database:db", "Workflow:w", "Schedule:*/5 * * * *"]);
    expect(parts.removes.map((i) => i.name)).toEqual(["0 * * * *"]);
    // A migration whose SQL the plan doesn't carry says so (null), it is never made up.
    expect(parts.sql).toEqual([{ name: "0002_x.sql", sql: null, destructive: false }]);
  });

  it("marks a migration that deletes data", () => {
    const parts = planParts(
      plan({
        d1: {
          databaseName: "db",
          createDatabase: false,
          pendingMigrations: ["0003_drop.sql"],
          pendingMigrationSql: { "0003_drop.sql": "DROP TABLE x;" },
          destructiveWarnings: [{ migrationName: "0003_drop.sql", statement: "DROP TABLE x", kind: "drop_table", affectedTable: "x", message: "drops x" }],
        },
      }),
    );
    expect(parts.sql[0]!.destructive).toBe(true);
  });
});

describe("planChecks", () => {
  it("says the project is ready only when the plan's readiness says so", () => {
    expect(planChecks(plan(), "acme").map((c) => [c.kind, c.status])).toEqual([["readiness-ok", "ok"]]);
    const notAnswered = plan({ preflight: undefined });
    expect(planChecks(notAnswered, "acme")).toEqual([]);
  });

  it("says when a secret is saved for another environment, required or optional", () => {
    const checks = planChecks(
      plan({
        secrets: [
          { name: "STRIPE_SECRET_KEY", requiredByBrick: "checkout-gateway", status: "missing", savedFor: "production" },
          { name: "GITHUB_CLIENT_ID", requiredByBrick: "core-auth", status: "optional_missing", optional: true, savedFor: "production" },
        ],
      }),
      "acme",
    ).filter((c) => c.kind === "secret");
    expect(checks.map((c) => c.sentence)).toEqual([
      "The secret STRIPE_SECRET_KEY for the checkout-gateway brick is saved for production only, so this environment doesn't get it.",
      "The secret GITHUB_CLIENT_ID for the core-auth brick is saved for production only, so this environment doesn't get it. The core-auth brick can use the secret GITHUB_CLIENT_ID. It runs without it.",
    ]);
  });

  it("words a missing secret through the readiness copy, sorted before the ones that are set", () => {
    const checks = planChecks(
      plan({
        secrets: [
          { name: "BETTER_AUTH_SECRET", requiredByBrick: "core-auth", status: "present" },
          { name: "STRIPE_SECRET_KEY", requiredByBrick: "checkout-gateway", status: "missing" },
          { name: "STRIPE_WEBHOOK_SECRET", requiredByBrick: "checkout-gateway", status: "optional_missing", optional: true },
          { name: "SESSION_KEY", requiredByBrick: "core-auth", status: "will_generate" },
        ],
        blockers: [{ code: "MISSING_REQUIRED_SECRETS", message: "m", remediation: "r" }],
      }),
      "acme",
    );
    const secrets = checks.filter((c) => c.kind === "secret");
    expect(secrets.map((c) => [c.id, c.status, c.word])).toEqual([
      ["secret-STRIPE_SECRET_KEY", "danger", "Missing"],
      ["secret-SESSION_KEY", "ok", "Made for you"],
      ["secret-BETTER_AUTH_SECRET", "ok", "Set"],
      ["secret-STRIPE_WEBHOOK_SECRET", "neutral", "Optional"],
    ]);
    expect(secrets[0]!.sentence).toBe("The checkout-gateway brick needs the secret STRIPE_SECRET_KEY.");
    // The MISSING_REQUIRED_SECRETS blocker is the secret's own line, not a second one.
    expect(checks.some((c) => c.kind === "blocker")).toBe(false);
    expect(checks.every((c) => !c.sentence.includes("MISSING_REQUIRED_SECRETS"))).toBe(true);
  });

  it("shows the stub-identity blocker in plain words, never its code", () => {
    const checks = planChecks(plan({ blockers: [{ code: "PRODUCTION_IDENTITY_STUB_FORBIDDEN", message: "m", remediation: "r" }] }), "acme");
    const stub = checks.find((c) => c.kind === "stub-identity")!;
    expect(stub.status).toBe("danger");
    expect(stub.sentence).toContain("Production can't use the test sign-in.");
    expect(stub.sentence).not.toContain("PRODUCTION_IDENTITY_STUB_FORBIDDEN");
  });

  it("gives each readiness need its sentence and where its fix is", () => {
    const checks = planChecks(
      plan({
        preflight: {
          tokenPermissions: { ok: true, accountId: "a", accountName: "A", tokenRef: "t", scopes: [] },
          readiness: { ok: false, ready: false, issues: [{ code: "INVALID_BRICK_CONFIG", message: "bad", path: "bricks.credit-wallet.config" }] },
          secrets: { ok: true, items: [] },
        },
        blockers: [{ code: "READINESS_NOT_READY", message: "m", remediation: "r" }],
      }),
      "acme",
    );
    expect(checks).toHaveLength(1);
    const need = checks[0]!;
    if (need.kind !== "readiness") throw new Error("expected a readiness check");
    expect(need.sentence).toBe("The credit-wallet brick has a setting that isn't valid. Correct the setting.");
    expect(need.actionLabel).toBe("Open the settings");
    expect(need.target).toEqual({ to: "/p/$project/bricks/$brickId", params: { project: "acme", brickId: "credit-wallet" }, search: {} });
  });

  it("shows any other blocker through the error copy, and a READINESS_NOT_READY blocker without its needs as itself", () => {
    const checks = planChecks(
      plan({
        preflight: undefined,
        blockers: [
          { code: "DEPLOY_UNSIGNED_WEBHOOKS_IN_PRODUCTION", message: "m", remediation: "r" },
          { code: "READINESS_NOT_READY", message: "m", remediation: "r" },
        ],
      }),
      "acme",
    );
    expect(checks.map((c) => c.id)).toEqual(["blocker-DEPLOY_UNSIGNED_WEBHOOKS_IN_PRODUCTION", "blocker-READINESS_NOT_READY"]);
    expect(checks[0]!.sentence).toContain("A webhook in production has no signing secret.");
    expect(planBlocked(plan({ blockers: [{ code: "X", message: "m", remediation: "r" }] }))).toBe(true);
    expect(planBlocked(plan())).toBe(false);
  });

  it("points brick upgrades at the sheet's Upgrades", () => {
    const checks = planChecks(plan({ upgrades: { upgradeAvailable: true, highest: "minor", review: { bricks: [{}, {}] } } as never }), "acme");
    expect(checks.at(-1)).toMatchObject({ kind: "upgrades", sentence: "This deploy upgrades 2 bricks. Read what changes under Upgrades below." });
  });
});

describe("fix targets", () => {
  it("opens the workflow step, the data table's fields, the brick, or Bricks", () => {
    expect(needTarget("workflows.wf_1.nodes.n_2.data.to", "acme")).toEqual({
      to: "/p/$project/workflows/$workflowId",
      params: { project: "acme", workflowId: "wf_1" },
      search: { step: "n_2" },
    });
    expect(needTarget("entities.invoices", "acme")).toEqual({
      to: "/p/$project/data/$table",
      params: { project: "acme", table: "invoices" },
      search: { tab: "fields" },
    });
    expect(needTarget(undefined, "acme")).toEqual({ to: "/p/$project/bricks", params: { project: "acme" }, search: {} });
    expect(issueTarget({ brickId: "core-auth" }, "acme")).toEqual({
      to: "/p/$project/bricks/$brickId",
      params: { project: "acme", brickId: "core-auth" },
      search: {},
    });
  });
});

describe("tokenLine", () => {
  it("shows the token's last real check", () => {
    const line = tokenLine("tok_1", [token()], NOW);
    expect(line).toMatchObject({ status: "ok", word: "Working", meta: "Last checked 5 min ago", tokenRef: "tok_1" });
    expect(line.sentence).toBe("The Cloudflare token for Acme (ending 4411) works.");
  });

  it("says a token never checked, an expired one and a revoked one plainly", () => {
    expect(tokenLine("tok_1", [token({ lastVerifiedAt: null })], NOW)).toMatchObject({ status: "warn", word: "Not checked" });
    expect(tokenLine("tok_1", [token({ status: "expired" })], NOW)).toMatchObject({ status: "danger", word: "Expired", meta: "Last worked 5 min ago" });
    expect(tokenLine("tok_1", [token({ status: "revoked", lastVerifiedAt: null })], NOW)).toMatchObject({ status: "danger", word: "Revoked" });
  });

  it("shows a failed last check, never 'works', even with an older passing check", () => {
    const failedAt = new Date(NOW - 60_000).toISOString();
    const missing = tokenLine(
      "tok_1",
      [token({ lastCheck: { at: failedAt, ok: false, status: "active", isGlobalApiKey: false, missingPermissions: ["D1 Edit", "Workers Scripts Edit"] } })],
      NOW,
    );
    expect(missing).toMatchObject({ status: "danger", word: "Check failed", tokenRef: "tok_1" });
    expect(missing.sentence).toBe(
      "The Cloudflare token for Acme (ending 4411) doesn't have the permissions Studio needs: D1 Edit, Workers Scripts Edit. Connect a token with them in Connections.",
    );
    expect(missing.sentence).not.toContain("works");
    expect(missing.meta).toBe("Last checked 1 min ago. Last worked 5 min ago");
    const globalKey = tokenLine(
      "tok_1",
      [token({ lastCheck: { at: failedAt, ok: false, status: "active", isGlobalApiKey: true, missingPermissions: [] } })],
      NOW,
    );
    expect(globalKey).toMatchObject({ status: "danger", word: "Check failed" });
    expect(globalKey.sentence).toContain("is a Global API Key");
  });

  it("trusts a passing check that came after a failed one", () => {
    const olderFailure = new Date(NOW - 10 * 60_000).toISOString();
    const line = tokenLine(
      "tok_1",
      [token({ lastCheck: { at: olderFailure, ok: false, status: "active", isGlobalApiKey: false, missingPermissions: ["D1 Edit"] } })],
      NOW,
    );
    expect(line).toMatchObject({ status: "ok", word: "Working", meta: "Last checked 5 min ago" });
    const passed = tokenLine(
      "tok_1",
      [token({ lastCheck: { at: new Date(NOW - 5 * 60_000).toISOString(), ok: true, status: "active", isGlobalApiKey: false, missingPermissions: [] } })],
      NOW,
    );
    expect(passed).toMatchObject({ status: "ok", word: "Working" });
  });

  it("never claims a check for a token the list doesn't hold", () => {
    const line = tokenLine("tok_gone", [token()], NOW);
    expect(line.status).toBe("warn");
    expect(line.meta).toBeUndefined();
    expect(line.sentence).toContain("can't find the Cloudflare token");
  });

  it("reads the token from the plan's environment, else its preflight", () => {
    expect(planTokenRef(plan())).toBe("tok_pre");
    expect(planTokenRef(plan({ environment: { target: { tokenRef: "tok_env" } } as never }))).toBe("tok_env");
    expect(planTokenRef(plan({ preflight: undefined }))).toBeNull();
  });
});

describe("reviewMajors (story 11.4)", () => {
  const brick = { id: "core-auth", from: "1.2.0", to: "2.0.0", changelog: [], migrations: [], settings: [], settingErrors: [] };
  it("names each major the plan's review needs acknowledged, until it is", () => {
    const major = plan({
      upgrades: {
        upgradeAvailable: true,
        highest: "major",
        review: {
          bricks: [
            { ...brick, kind: "major", acknowledgement: { key: "core-auth@2", acknowledged: false } },
            { ...brick, id: "wallet", kind: "major", acknowledgement: { key: "wallet@2", acknowledged: true } },
            { ...brick, id: "audit", to: "1.3.0", kind: "minor", acknowledgement: null },
          ],
        },
      },
    });
    expect(reviewMajors(major, [])).toEqual([{ brick: "core-auth", from: "1.2.0", to: "2.0.0", acknowledge: "core-auth@2" }]);
    expect(reviewMajors(major, ["core-auth@2"])).toEqual([]);
    expect(reviewMajors(major, ["core-auth@2.0.0"])).toEqual([]);
    expect(reviewMajors(plan(), [])).toEqual([]);
    expect(reviewMajors(null, [])).toEqual([]);
  });
});

describe("destructiveStep (story 11.4)", () => {
  const warning = (migrationName: string, kind: "drop_table" | "drop_column", column?: string) => ({
    migrationName,
    statement: "s",
    kind,
    affectedTable: "invoices",
    ...(column ? { affectedColumn: column } : {}),
    message: "x",
  });
  it("lists each migration that deletes data once, from the plan and a refusal", () => {
    expect(destructiveStep(plan(), null)).toBeNull();
    const p = plan();
    p.d1.destructiveWarnings = [warning("0009_drop.sql", "drop_table"), warning("0009_drop.sql", "drop_column", "title")];
    expect(destructiveStep(p, null)).toEqual({ migrationNames: ["0009_drop.sql"], warnings: p.d1.destructiveWarnings });
    // A refusal naming another migration adds it; another refusal code adds nothing.
    const refused = destructiveStep(p, {
      code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED",
      destructiveWarnings: [warning("0009_drop.sql", "drop_table")],
      requiredMigrationNames: ["0009_drop.sql", "0010_more.sql"],
    });
    expect(refused?.migrationNames).toEqual(["0009_drop.sql", "0010_more.sql"]);
    expect(refused?.warnings).toHaveLength(2);
    expect(destructiveStep(plan(), { code: "DEPLOY_FAILED", requiredMigrationNames: ["x"] })).toBeNull();
    expect(destructiveStep(null, { code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED", requiredMigrationNames: ["x"] })?.migrationNames).toEqual(["x"]);
  });
});

describe("deployedSteps", () => {
  it("lists the server's steps in order with their measured time, in plain words", () => {
    const result = {
      ok: true,
      steps: [
        {
          stepOrder: 2,
          stepName: "worker_bundle",
          resourceKind: "worker",
          resourceName: "px-acme",
          action: "create",
          status: "succeeded",
          summary: "",
          timestamp: "",
          durationMs: 1200,
        },
        { stepOrder: 1, stepName: "d1_database", resourceKind: "d1", resourceName: "db", action: "noop", status: "skipped", summary: "", timestamp: "" },
      ],
    } as unknown as Extract<DeployExecutionResponse, { ok: true }>;
    expect(deployedSteps(result)).toEqual([
      { id: "1-d1_database", title: "Set up the database", sentence: "db: Already up to date.", state: "done" },
      { id: "2-worker_bundle", title: "Upload your app", sentence: "px-acme: Created.", state: "done", elapsedMs: 1200 },
    ]);
  });
});

// Story 14.15: people who are neither owner nor admin get the account's neutral name, and no last characters.
describe("a token whose last characters are not shown", () => {
  const hidden = { accountName: "Account acct01", tokenLast4: "" };
  const now = Date.parse("2026-12-10T12:00:00Z");
  const sentence = (overrides: Partial<CloudflareTokenMetadataSummary>) => tokenLine("tok_1", [token({ ...hidden, ...overrides })], now).sentence;
  const failed = { at: "2026-12-10T11:58:00Z", ok: false, status: "active", isGlobalApiKey: false, missingPermissions: ["D1: Edit"] };

  it("is still called a token, not a sign-in", () => {
    expect(sentence({})).toBe("The Cloudflare token for Account acct01 works.");
    expect(sentence({ signedIn: true })).toBe("The Cloudflare sign-in for Account acct01 works.");
    expect(sentence({ status: "expired" })).toBe("The Cloudflare token for Account acct01 has expired. Connect a new one in Connections.");
    expect(sentence({ lastCheck: failed } as never)).toContain("Connect a token with it in Connections.");
    expect(sentence({ lastCheck: { ...failed, isGlobalApiKey: true } } as never)).toMatch(/^The Cloudflare key for Account acct01 is a Global API Key/);
  });

  it("is listed by its account alone", () => {
    expect(addTokenOptions([token(hidden), token({ tokenRef: "tok_2" })]).map((option) => option.label)).toEqual(["Account acct01", "Acme (…4411)"]);
  });
});
