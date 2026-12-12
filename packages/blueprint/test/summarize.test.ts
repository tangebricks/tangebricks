import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { applyOps, computeSemanticDiff, createEmptyBlueprint, genericChangeSentence, plainName, summarizeDiff } from "../src/index.ts";
import type { SemanticDiff, Workflow, WorkflowDiffUpdate } from "../src/index.ts";

function emptyDiff(): SemanticDiff {
  return {
    identity: null,
    bricks: { added: [], removed: [], updated: [] },
    entities: { added: [], removed: [], updated: [] },
    workflows: { added: [], removed: [], updated: [] },
    secretRefs: { added: [], removed: [], updated: [] },
    isEmpty: true,
  };
}

const billing: Workflow = {
  id: "wf-billing",
  name: "Invoice Billing Flow",
  nodes: [
    { id: "t1", type: "trigger.manual", data: {} },
    { id: "n1", type: "transform.pick", label: "Pick Invoice Title", data: { path: "title" } },
  ],
  edges: [{ id: "e1", source: "t1", target: "n1" }],
};

function workflowUpdate(patch: Partial<WorkflowDiffUpdate>): WorkflowDiffUpdate {
  return { id: billing.id, name: billing.name, nodesAdded: [], nodesRemoved: [], nodesUpdated: [], edgesAdded: [], edgesRemoved: [], ...patch };
}

/** No op type, id or code reaches the words. */
function expectPlain(text: string): void {
  expect(text).not.toMatch(/(add|remove|update|configure|enable|set)_[a-z]+/);
  expect(text).not.toMatch(/\b(wf-|prop_|apr_|op-)/);
}

describe("Story 8.2: summarizeDiff (AD-9)", () => {
  test("an empty diff changes nothing", () => {
    expect(summarizeDiff(emptyDiff())).toEqual({ sentence: "Changes nothing", details: [] });
  });

  test("one changed step reads as its label in its workflow", () => {
    const diff = emptyDiff();
    const before = billing.nodes[1]!;
    diff.workflows.updated.push(workflowUpdate({ nodesUpdated: [{ id: "n1", before, after: { ...before, data: { path: "name" } } }] }));
    const summary = summarizeDiff(diff);
    expect(summary).toEqual({ sentence: "Changes Pick Invoice Title in Invoice Billing Flow", details: [] });
    expectPlain(summary.sentence);
  });

  test("a step without a label is named by its type in words", () => {
    const diff = emptyDiff();
    diff.workflows.updated.push(
      workflowUpdate({ nodesAdded: [{ id: "n9", type: "credit-wallet.debit", data: {} }], edgesAdded: [{ id: "e9", source: "n1", target: "n9" }] }),
    );
    expect(summarizeDiff(diff).sentence).toBe("Adds the step Credit wallet debit to Invoice Billing Flow");
  });

  test("removed steps, several steps, rewiring and a renamed workflow", () => {
    const removeOne = emptyDiff();
    removeOne.workflows.updated.push(workflowUpdate({ nodesRemoved: [billing.nodes[1]!] }));
    expect(summarizeDiff(removeOne).sentence).toBe("Removes the step Pick Invoice Title from Invoice Billing Flow");

    const many = emptyDiff();
    const before = billing.nodes[1]!;
    many.workflows.updated.push(
      workflowUpdate({
        nodesAdded: [{ id: "n2", type: "transform.pick", data: {} }],
        nodesRemoved: [billing.nodes[0]!],
        nodesUpdated: [{ id: "n1", before, after: { ...before, label: "Pick Title" } }],
      }),
    );
    expect(summarizeDiff(many).sentence).toBe("Changes 3 things in Invoice Billing Flow");

    const wiring = emptyDiff();
    wiring.workflows.updated.push(workflowUpdate({ edgesRemoved: [billing.edges[0]!] }));
    expect(summarizeDiff(wiring).sentence).toBe("Rewires Invoice Billing Flow");

    const renamed = emptyDiff();
    renamed.workflows.updated.push(workflowUpdate({ name: "Billing" }));
    expect(summarizeDiff(renamed).sentence).toBe("Changes Billing");
  });

  test("two changes read as a pair, with a detail line each", () => {
    const diff = emptyDiff();
    const before = billing.nodes[1]!;
    diff.workflows.updated.push(
      workflowUpdate({
        nodesAdded: [{ id: "n2", type: "transform.pick", data: {} }],
        nodesRemoved: [billing.nodes[0]!],
        nodesUpdated: [{ id: "n1", before, after: { ...before, label: "Pick Title" } }],
      }),
    );
    diff.entities.added.push({ name: "customers", workspaceScoped: true, fields: [{ name: "email", type: "text", required: true }] } as never);
    const summary = summarizeDiff(diff);
    // Entities come before workflows in the fixed order.
    expect(summary.sentence).toBe("Adds the table Customers and changes 3 things in Invoice Billing Flow");
    expect(summary.details).toEqual(["Adds the table Customers", "Changes 3 things in Invoice Billing Flow"]);
  });

  test("many changes name the first two and count the rest", () => {
    const diff = emptyDiff();
    diff.bricks.added.push({ id: "credit-wallet", config: {} });
    diff.bricks.updated.push({ id: "multi-workspace", before: { id: "multi-workspace", config: {} }, after: { id: "multi-workspace", config: { x: 1 } } });
    diff.entities.removed.push({ name: "invoices", workspaceScoped: true, fields: [] } as never);
    diff.workflows.removed.push(billing);
    const summary = summarizeDiff(diff);
    expect(summary.sentence).toBe("Adds the brick Credit wallet, changes the settings of Multi workspace and 2 more changes");
    expect(summary.details).toEqual([
      "Adds the brick Credit wallet",
      "Changes the settings of Multi workspace",
      "Deletes the table Invoices",
      "Deletes the workflow Invoice Billing Flow",
    ]);
    for (const line of [summary.sentence, ...summary.details]) expectPlain(line);
  });

  test("lists of names, then counts", () => {
    const diff = emptyDiff();
    diff.entities.added.push(...["a_one", "b_two", "c_three"].map((name) => ({ name, workspaceScoped: true, fields: [] }) as never));
    expect(summarizeDiff(diff).sentence).toBe("Adds the tables A one, B two and C three");
    diff.entities.added.push({ name: "d_four", workspaceScoped: true, fields: [] } as never);
    expect(summarizeDiff(diff).sentence).toBe("Adds 4 tables");
  });

  test("field changes, keys, identity, public files and imported APIs", () => {
    const fields = emptyDiff();
    fields.entities.updated.push({ name: "invoices", fieldsAdded: [{ name: "due_date", type: "date" } as never], fieldsRemoved: [], fieldsUpdated: [] });
    expect(summarizeDiff(fields).sentence).toBe("Adds the field due date to Invoices");

    const keys = emptyDiff();
    keys.secretRefs.added.push({ ref: "sec_stripe_key", targetKind: "brick", targetId: "checkout-gateway", secretName: "STRIPE_SECRET_KEY" });
    expect(summarizeDiff(keys).sentence).toBe("Connects the key stripe secret key for Checkout gateway");

    const identity = emptyDiff();
    identity.identity = { from: "identity-basic", to: "identity-clerk" };
    expect(summarizeDiff(identity).sentence).toBe("Changes how people sign in to Identity clerk");

    const assets = emptyDiff();
    assets.assets = { added: [], removed: [], changed: [], requiresHumanApproval: true };
    assets.assets.changed.push({} as never, {} as never);
    expect(summarizeDiff(assets).sentence).toBe("Changes 2 public files of your app");

    const api = emptyDiff();
    api.integrations = { added: [{ app: "petstore", displayName: "Petstore" } as never], removed: [], requiresHumanApproval: true };
    expect(summarizeDiff(api).sentence).toBe("Imports the API Petstore");
    api.integrations.removed.push({ app: "petstore", displayName: "Petstore" } as never);
    expect(summarizeDiff(api).sentence).toBe("Updates the imported API Petstore");
    api.integrations.added = [];
    expect(summarizeDiff(api).sentence).toBe("Removes the imported API Petstore");
  });

  test("works on a real diff and is deterministic", () => {
    const base = createEmptyBlueprint("summarize-real");
    const next = applyOps(
      base,
      [
        { opId: "op-1", type: "enable_brick", brickId: "multi-workspace" },
        { opId: "op-2", type: "add_workflow", workflow: billing },
      ],
      catalog,
    );
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    const diff = computeSemanticDiff(base, next.state);
    const first = summarizeDiff(diff);
    expect(first.sentence).toBe("Adds the brick Multi workspace and adds the workflow Invoice Billing Flow");
    expect(summarizeDiff(structuredClone(diff))).toEqual(first);
  });

  test("plainName turns ids into words", () => {
    expect(plainName("credit-wallet")).toBe("Credit wallet");
    expect(plainName("due_date")).toBe("Due date");
    expect(plainName("InvoiceItem")).toBe("Invoice item");
    expect(plainName("")).toBe("");
    expect(plainName(undefined)).toBe("");
  });

  test("review fix 6: an identity change to none or stub names no object", () => {
    for (const to of ["none", "stub", "None", ""]) {
      const diff = emptyDiff();
      diff.identity = { from: "core-auth", to };
      expect(summarizeDiff(diff).sentence).toBe("Changes how people sign in");
    }
  });

  test("review fix 6: no output carries op type names, ids, file names or None/undefined/null", () => {
    const lines: string[] = [];
    const collect = (diff: SemanticDiff) => {
      const out = summarizeDiff(diff);
      lines.push(out.sentence, ...out.details);
    };
    // Missing names everywhere: the sentence counts or uses neutral words instead.
    const nameless = emptyDiff();
    nameless.identity = { from: "core-auth", to: "none" };
    nameless.bricks.added.push({ id: undefined, config: {} } as never);
    nameless.entities.removed.push({ name: undefined, fields: [] } as never);
    nameless.workflows.added.push({ id: "wf-x", nodes: [], edges: [] } as never);
    nameless.workflows.updated.push(workflowUpdate({ id: "wf-y", name: undefined as never, nodesAdded: [{ id: "n-1", type: undefined, data: {} } as never] }));
    nameless.secretRefs.added.push({ ref: "sec_x", targetKind: "brick", targetId: undefined, secretName: undefined } as never);
    nameless.integrations = { added: [{ app: "petstore" } as never], removed: [], requiresHumanApproval: true };
    collect(nameless);
    // Public files: counted, never named.
    const files = emptyDiff();
    files.assets = {
      added: [{ path: "public/index.html", size: 1, sha256: "a", preview: "", truncated: false }],
      removed: [{ path: "app.js", size: 1, sha256: "b" }],
      changed: [],
      requiresHumanApproval: true,
    };
    collect(files);
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) {
      expect(line).not.toMatch(/\b(undefined|null|None|NaN)\b/);
      expect(line).not.toMatch(/(add|remove|update|configure|enable|set|bind|unbind|connect|disconnect)_[a-z]+/);
      expect(line).not.toMatch(/\b(wf-|prop_|apr_|sec_|n-1)/);
      expect(line).not.toMatch(/\.(html|js|sql|css)\b/);
      expect(line).not.toMatch(/\s{2,}|\s$/);
    }
    expect(lines).toContain("Changes how people sign in");
    expect(lines).toContain("Adds the workflow Wf x");
    expect(lines).toContain("Imports the API Petstore");
    expect(summarizeDiff(files).sentence).toBe("Changes 2 public files of your app");
  });

  test("review fix 6: the generic sentence counts changes in plain words", () => {
    expect(genericChangeSentence(0)).toBe("Changes nothing");
    expect(genericChangeSentence(1)).toBe("Changes 1 thing");
    expect(genericChangeSentence(4)).toBe("Changes 4 things");
  });
});
