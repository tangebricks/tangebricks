import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import {
  applyOps,
  classifyApplyRisk,
  classifyApprovalRisk,
  classifyOpsSafety,
  classifyProposalRisk,
  computeReadiness,
  computeSemanticDiff,
  createEmptyBlueprint,
  describeProposal,
  withProposalDescription,
} from "../src/index.ts";
import type { BlueprintState, Op, ProposalRecord } from "../src/index.ts";

const moneyState: BlueprintState = {
  ...createEmptyBlueprint("risk-money"),
  workflows: [
    {
      id: "wf-pay",
      name: "Charge Customer",
      nodes: [
        { id: "t1", type: "trigger.manual", data: {} },
        { id: "d1", type: "credit-wallet.debit", label: "Debit Credits", data: {} },
      ],
      edges: [],
    },
    { id: "wf-plain", name: "Invoice Billing Flow", nodes: [{ id: "p1", type: "transform.pick", label: "Pick Invoice Title", data: {} }], edges: [] },
  ],
};

describe("Story 8.2: the shared risk module (AD-9)", () => {
  test("the gate's machine reasons are unchanged", () => {
    expect(classifyApplyRisk([{ type: "add_entity", entity: { name: "x" } }])).toEqual({ risky: false, reasons: [] });
    expect(classifyApplyRisk([{ opId: "c1", type: "configure_brick", brickId: "subscription-plans", config: { planCredits: "free:100" } }]).reasons).toEqual([
      "money setting: configure_brick:subscription-plans",
    ]);
    expect(classifyApplyRisk([{ opId: "r1", type: "remove_entity", name: "invoices" }]).reasons).toEqual(["destructive: remove_entity:r1"]);
    expect(classifyApplyRisk([{ type: "update_node", workflowId: "wf-pay", nodeId: "d1" }], { currentState: moneyState }).reasons).toEqual([
      "money setting: update_node:wf-pay (holds a money node)",
    ]);
    expect(classifyApplyRisk([{ type: "set_metadata", metadata: { displayName: "x" } }], { liveProduction: true }).reasons).toEqual([
      "production: the project has a live production deployment, so a direct edit would reach it",
    ]);
    expect(classifyOpsSafety([{ opId: "a", type: "add_node", workflowId: "w", node: { type: "checkout-gateway.charge" } }])).toEqual({
      destructiveHint: false,
      moneyAffectingHint: true,
      destructiveOps: [],
      moneyAffectingOps: ["add_node:checkout-gateway.charge"],
    });
  });

  test("a money setting is risky and named in plain words", () => {
    const risk = classifyProposalRisk([{ opId: "c1", type: "configure_brick", brickId: "subscription-plans", config: { planCredits: "free:100" } }]);
    expect(risk).toEqual({ level: "risky", reasons: ["Changes a money setting: plan credits in Subscription plans"] });
  });

  test("a plain edit is normal with no reasons", () => {
    expect(
      classifyProposalRisk([{ opId: "u1", type: "update_node", workflowId: "wf-plain", nodeId: "p1", label: "Pick Title" }], { currentState: moneyState }),
    ).toEqual({
      level: "normal",
      reasons: [],
    });
  });

  test("destructive, money-workflow, upgrade and production reasons", () => {
    expect(classifyProposalRisk([{ opId: "r1", type: "remove_entity", name: "invoices" }]).reasons).toEqual(["Deletes the table Invoices"]);
    expect(classifyProposalRisk([{ opId: "r2", type: "remove_node", workflowId: "wf-plain", nodeId: "p1" }], { currentState: moneyState }).reasons).toEqual([
      "Deletes the step Pick Invoice Title from Invoice Billing Flow",
    ]);
    expect(classifyProposalRisk([{ opId: "r3", type: "remove_workflow", workflowId: "wf-plain" }], { currentState: moneyState }).reasons).toEqual([
      "Deletes the workflow Invoice Billing Flow",
    ]);
    expect(classifyProposalRisk([{ opId: "e1", type: "connect_edges", workflowId: "wf-pay", edges: [] }], { currentState: moneyState }).reasons).toEqual([
      "Changes a workflow that moves money: Charge Customer",
    ]);
    expect(classifyProposalRisk([{ opId: "m1", type: "set_metadata", metadata: { catalogVersion: "2.0.0" } }]).reasons).toEqual([
      "Upgrades the bricks to another catalog version",
    ]);
    expect(classifyProposalRisk([{ opId: "i1", type: "set_integration", app: "petstore", integration: null }]).reasons).toEqual([
      "Removes the imported API Petstore",
    ]);
    expect(classifyProposalRisk([{ opId: "s1", type: "set_assets", assets: { "index.html": "x" } }]).reasons).toEqual([
      "Replaces the public files of your app",
    ]);
    expect(classifyProposalRisk([{ opId: "x", type: "add_entity", entity: {} }], { liveProduction: true }).reasons).toEqual([
      "Your app is live in production, so this change reaches it",
    ]);
  });

  test("reasons never carry op types or ids", () => {
    const risk = classifyProposalRisk(
      [
        { opId: "op-1", type: "remove_brick", brickId: "credit-wallet" },
        { opId: "op-2", type: "add_node", workflowId: "wf-plain", node: { id: "n", type: "credit-wallet.debit", data: {} } },
        { opId: "op-3", type: "bind_secret_ref", targetId: "checkout-gateway", secretName: "KEY", ref: "sec_x", targetKind: "brick" },
      ],
      { currentState: moneyState },
    );
    expect(risk.level).toBe("risky");
    expect(risk.reasons).toEqual([
      "Removes a money brick: Credit wallet",
      "Adds a money step to Invoice Billing Flow: Credit wallet debit",
      "Changes the keys of a money brick: Checkout gateway",
      "Removes the brick Credit wallet",
    ]);
    for (const reason of risk.reasons) expect(reason).not.toMatch(/_|op-|wf-/);
  });

  test("an approval is risky for a production deploy or a destructive migration", () => {
    expect(classifyApprovalRisk({ action: "deploy", env: "production", summary: {} })).toEqual({ level: "risky", reasons: ["Deploys to production"] });
    expect(classifyApprovalRisk({ action: "promote", env: "production" }).reasons).toEqual(["Deploys to production"]);
    expect(classifyApprovalRisk({ action: "rollback", env: "production" }).reasons).toEqual(["Rolls back production"]);
    expect(classifyApprovalRisk({ action: "sandbox_deploy", env: "preview" })).toEqual({ level: "normal", reasons: [] });
    expect(classifyApprovalRisk({ action: "deploy", env: "preview", summary: { migrations: [{ name: "0002_drop_notes", destructive: false }] } })).toEqual({
      level: "normal",
      reasons: [],
    });
    expect(
      classifyApprovalRisk({ action: "deploy", env: "preview", summary: { migrations: [{ name: "0003_drop_invoices", destructive: true }] } }).reasons,
    ).toEqual(["Runs a migration that can delete data"]);
    // The table is named when the summary records it; the migration's file name never is.
    expect(
      classifyApprovalRisk({ action: "deploy", env: "preview", summary: { migrations: [{ name: "0003_drop.sql", table: "invoices", destructive: true }] } })
        .reasons,
    ).toEqual(["Runs a migration that can delete the table Invoices"]);
    expect(classifyApprovalRisk({ action: "deploy", env: "preview", summary: { destructiveWarnings: 2 } }).reasons).toEqual([
      "Runs a migration that can delete data",
    ]);
    expect(classifyApprovalRisk({ action: "revert", env: null, summary: null })).toEqual({ level: "normal", reasons: [] });
  });

  test("review fix 3: a rollback that restores data is risky in any environment (the real rollback summary shape)", () => {
    // The summary studio-api records for a rollback approval (index.ts, story 6.4): rollback.{kind, dataKept, summary},
    // and restoreData with the restore point when the data is restored.
    const codeAndData = {
      rollback: { kind: "code_and_data", dataKept: false, summary: "Rolls back the code and restores the data." },
      restoreData: true,
      restorePointDeploymentId: "dep_1",
      dataRestore: { takenAt: "2026-12-01T00:00:00.000Z", ago: "3 days ago", lossWindow: "Data written since then is lost." },
      migrationsSinceTarget: [],
      targetDeploymentId: "dep_1",
    };
    expect(classifyApprovalRisk({ action: "rollback", env: "preview", summary: codeAndData })).toEqual({
      level: "risky",
      reasons: ["Restores an earlier copy of the data; newer data is lost"],
    });
    expect(classifyApprovalRisk({ action: "rollback", env: "production", summary: codeAndData }).reasons).toEqual([
      "Rolls back production",
      "Restores an earlier copy of the data; newer data is lost",
    ]);
    // dataKept false alone (no restoreData key) counts too.
    expect(classifyApprovalRisk({ action: "rollback", env: "preview", summary: { rollback: { kind: "code_and_data", dataKept: false } } }).level).toBe("risky");
    const codeOnly = { rollback: { kind: "code", dataKept: true, summary: "Rolls back the code; the data is kept." }, migrationsSinceTarget: [] };
    expect(classifyApprovalRisk({ action: "rollback", env: "preview", summary: codeOnly })).toEqual({ level: "normal", reasons: [] });
  });

  test("review fix 1: naming never throws in the gate path, even for a workflow without nodes", () => {
    const odd = {
      ...createEmptyBlueprint("risk-odd"),
      workflows: [{ id: "wf-empty", name: "Empty Flow" }, { id: "wf-weird", name: "Weird", nodes: { not: "a list" } }, null],
    } as unknown as BlueprintState;
    const ops = [
      { opId: "r1", type: "remove_node", workflowId: "wf-empty", nodeId: "n1" },
      { opId: "r2", type: "connect_edges", workflowId: "wf-weird", edges: [] },
      { opId: "r3", type: "add_workflow", workflow: { id: "wf-new", nodes: { not: "a list" } } },
    ];
    expect(() => classifyApplyRisk(ops, { currentState: odd })).not.toThrow();
    expect(classifyApplyRisk(ops, { currentState: odd }).reasons).toEqual(["destructive: remove_node:r1"]);
    expect(classifyProposalRisk(ops, { currentState: odd }).reasons).toEqual(["Deletes the step N1 from Empty Flow"]);
    expect(classifyProposalRisk([{ opId: "x", type: "remove_entity" }]).reasons).toEqual(["Deletes a table"]);
  });

  test("describeProposal and an old proposal described on read", () => {
    const base = createEmptyBlueprint("risk-describe");
    const ops: Op[] = [{ opId: "c1", type: "enable_brick", brickId: "credit-wallet" }];
    const applied = applyOps(base, ops, catalog);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const diff = computeSemanticDiff(base, applied.state);
    const described = describeProposal(ops, diff, { currentState: base });
    expect(described).toEqual({
      plainSummary: "Adds the brick Credit wallet",
      plainSummaryDetails: [],
      risk: { level: "risky", reasons: ["Turns on a money brick: Credit wallet"] },
    });

    const old: ProposalRecord = {
      proposalId: "prop_old",
      project: "risk-describe",
      baseRev: 0,
      actor: { type: "agent", id: "agent:mcp" },
      ops,
      summary: "Enable brick credit-wallet",
      status: "pending",
      diff,
      proposedState: applied.state,
      proposedReadiness: computeReadiness(applied.state, catalog),
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const read = withProposalDescription(old);
    expect(read.summary).toBe("Enable brick credit-wallet");
    expect(read.plainSummary).toBe("Adds the brick Credit wallet");
    expect(read.risk).toEqual(described.risk);
    // A stored description is kept as it is.
    const stored = { ...old, plainSummary: "Stored", plainSummaryDetails: [], risk: { level: "normal" as const, reasons: [] } };
    expect(withProposalDescription(stored)).toBe(stored);
    // A broken old row never throws.
    const broken = withProposalDescription({ ...old, diff: null as never });
    // Review fix 6: never the agent's own text as the plain summary; a generic plain sentence instead.
    expect(broken.plainSummary).toBe("Changes 1 thing");
    expect(broken.summary).toBe("Enable brick credit-wallet");
    expect(broken.risk?.level).toBe("risky");
    // Review fix 2: the reader's base state and live production are used for an old record.
    const live = withProposalDescription(old, { baseState: base, liveProduction: true });
    expect(live.risk?.reasons).toEqual(["Turns on a money brick: Credit wallet", "Your app is live in production, so this change reaches it"]);
  });
});

// Story 10.2: Studio's turn-on sheet commits the needed bricks, the brick and its caller's extra ops (the step picker's
// new step) as one batch. The AD-V8 gate classifies that whole batch, so for an agent token a money brick anywhere in it,
// or a money step a caller adds beside a plain brick, makes the batch need a proposal.
describe("Story 10.2: a turn-on batch is classified as one", () => {
  test("a needed money brick or a caller's money step makes the batch risky; a plain batch is not", () => {
    const wallet = classifyApplyRisk([
      { opId: "e1", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "e2", type: "enable_brick", brickId: "credit-wallet", config: {} },
    ]);
    expect(wallet).toEqual({ risky: true, reasons: ["money setting: enable_brick:credit-wallet"] });

    const step = classifyApplyRisk(
      [
        { opId: "e1", type: "enable_brick", brickId: "cron-alarms", config: {} },
        { opId: "s1", type: "add_node", workflowId: "wf-plain", node: { id: "d2", type: "credit-wallet.debit", data: {} } },
      ],
      { currentState: moneyState },
    );
    expect(step.risky).toBe(true);
    expect(step.reasons.some((r) => r.includes("add_node:credit-wallet.debit"))).toBe(true);

    expect(classifyApplyRisk([{ opId: "e1", type: "enable_brick", brickId: "cron-alarms", config: {} }]).risky).toBe(false);
  });
});

// Story 10.3: Studio's turn-off sheet commits the identity reset, every brick that needs the brick and the brick as one
// batch. remove_brick is destructive, so the AD-V8 gate makes an agent token's turn-off batch a proposal whatever it
// removes; a money brick in the batch (turned off itself, or because it needs the brick) is named as a money change too.
describe("Story 10.3: a turn-off batch is classified as one", () => {
  test("any turn-off batch needs a proposal for an agent; one that removes a money brick says so", () => {
    const plain = classifyApplyRisk([{ opId: "r1", type: "remove_brick", brickId: "cron-alarms" }]);
    expect(plain).toEqual({ risky: true, reasons: ["destructive: remove_brick:cron-alarms"] });

    // Turning off multi-workspace turns off the wallet that needs it.
    const wallet = classifyApplyRisk([
      { opId: "r1", type: "remove_brick", brickId: "credit-wallet" },
      { opId: "r2", type: "remove_brick", brickId: "multi-workspace" },
    ]);
    expect(wallet.risky).toBe(true);
    expect(wallet.reasons).toEqual([
      "money setting: remove_brick:credit-wallet",
      "destructive: remove_brick:credit-wallet",
      "destructive: remove_brick:multi-workspace",
    ]);

    // A brick whose step a money workflow uses: still a proposal, with the identity reset in the same batch.
    const used = classifyApplyRisk(
      [
        { opId: "i1", type: "set_identity", identity: "stub" },
        { opId: "r1", type: "remove_brick", brickId: "dynamic-entities" },
      ],
      { currentState: moneyState },
    );
    expect(used.risky).toBe(true);
    expect(used.reasons).toContain("destructive: remove_brick:dynamic-entities");
  });
});

// Story 10.4: the brick inspector's Save commits configure_brick (the brick's full settings) and a bind_secret_ref per
// changed secret as one batch. The AD-V8 gate is unchanged: on a money brick an agent token needs a proposal for that
// batch, for the settings and for the keys alike; on any other brick it applies directly.
describe("Story 10.4: a brick inspector save batch is classified as one", () => {
  test("a money brick's settings and keys need a proposal for an agent; another brick's do not", () => {
    const wallet = classifyApplyRisk([
      { opId: "c1", type: "configure_brick", brickId: "credit-wallet", config: { creditsPerUnit: 25, minOrderAmount: 1 } },
      { opId: "s1", type: "bind_secret_ref", targetKind: "brick", targetId: "credit-wallet", secretName: "PX_PAYMENT_SECRET_KEY", ref: "sec_wallet_key" },
    ]);
    expect(wallet).toEqual({
      risky: true,
      reasons: ["money setting: configure_brick:credit-wallet", "money setting: bind_secret_ref:credit-wallet"],
    });

    // A key alone on a money brick is a money change too.
    expect(
      classifyApplyRisk([
        { opId: "s1", type: "bind_secret_ref", targetKind: "brick", targetId: "subscription-plans", secretName: "PX_PAYMENT_SECRET_KEY", ref: "sec_k" },
      ]).risky,
    ).toBe(true);

    expect(
      classifyApplyRisk([
        { opId: "c1", type: "configure_brick", brickId: "rbac-policy", config: { allowCustomRoles: false } },
        { opId: "s1", type: "bind_secret_ref", targetKind: "brick", targetId: "core-auth", secretName: "BETTER_AUTH_SECRET", ref: "sec_auth" },
      ]),
    ).toEqual({ risky: false, reasons: [] });
  });
});
