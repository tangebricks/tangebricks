import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { useStudioStore } from "../src/store.ts";
import { applyStudioOps, semanticHash } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";

const invoiceWorkflowBlueprint: BlueprintState = {
  schemaVersion: 2,
  project: "proj-invoice-pills",
  identity: "core-auth",
  bricks: [
    { id: "core-auth", config: { sessionDuration: 7200 } },
    { id: "multi-workspace", config: {} },
    { id: "dynamic-entities", config: {} },
  ],
  entities: [
    {
      name: "invoices",
      workspaceScoped: true,
      fields: [
        { name: "amount", type: "number", required: true },
        {
          name: "status",
          type: "enum",
          values: ["draft", "sent", "paid"],
          required: true,
        },
        { name: "customer_email", type: "text", maxLength: 255, required: true },
      ],
    },
  ],
  workflows: [
    {
      id: "wf-invoice-email",
      name: "Invoice Paid Email Flow",
      trigger: { kind: "event", event: "invoices.record_created" },
      nodes: [
        {
          id: "trig_invoice",
          type: "core.brick_event",
          label: "Invoice Created",
          data: {
            entity: "invoices",
            event: "invoices.record_created",
          },
        },
        {
          id: "if_paid",
          type: "core.if",
          label: "If Invoice Paid",
          data: {
            field: "",
            operator: "eq",
            value: "paid",
          },
        },
        {
          id: "format_email",
          type: "core.format_template",
          label: "Format & Send Email",
          data: {
            to: "",
            subject: "Receipt",
            template: "Invoice {{customer_name}} paid",
          },
        },
      ],
      edges: [
        {
          id: "e-trig-if",
          source: "trig_invoice",
          sourceHandle: "out",
          target: "if_paid",
          targetHandle: "in",
        },
        {
          id: "e-if-email",
          source: "if_paid",
          sourceHandle: "true",
          target: "format_email",
          targetHandle: "in",
        },
      ],
    },
  ],
  secretRefs: [],
};

function installBackendFetchHandler() {
  const dispatchedOps: Array<Record<string, unknown>> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/ops") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as {
        baseRevision: number;
        ops: Array<Record<string, unknown>>;
        summary?: string;
      };
      dispatchedOps.push(...body.ops);
      const currentState = useStudioStore.getState().projectState!;
      const nextState = applyStudioOps(currentState, body.ops);
      const nextRev = (body.baseRevision ?? 0) + 1;
      const hash = semanticHash(nextState);
      return new Response(
        JSON.stringify({
          revision: nextRev,
          semanticHash: hash,
          state: nextState,
          author: { type: "human", id: "usr_1" },
          summary: body.summary ?? `Revision r${nextRev}`,
          createdAt: new Date().toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "unexpected request" }), { status: 404 });
  });
  return dispatchedOps;
}

describe("Structured Data-Pill Picker and Dynamic Data-Driven Ports", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "proj-invoice-pills",
      projectState: structuredClone(invoiceWorkflowBlueprint),
      activeNav: "workflows",
      activeWorkflowId: "wf-invoice-email",
      selection: {
        kind: "node",
        id: "trig_invoice",
        workflowId: "wf-invoice-email",
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // Story 9.3: the step's inspector is the Workflows page's; pills come from the ExpressionField's "Data from earlier
  // steps" tree, the raw toggle is "Edit as text", and Save is the inspector footer's.
  const setting = (key: string) => document.querySelector<HTMLElement>(`[data-setting="${key}"]`)!;
  const pills = (key: string) => [...setting(key).querySelectorAll<HTMLElement>("[data-slot=expression-pill]")];
  async function pick(key: string, field: string) {
    fireEvent.click(within(setting(key)).getByRole("button", { name: "Data from earlier steps" }));
    const tree = await screen.findByRole("tree", { name: "Upstream fields" });
    expect(within(tree).getByRole("treeitem", { name: "Invoice Created" })).toBeTruthy();
    fireEvent.click(within(tree).getByRole("treeitem", { name: field }));
    await waitFor(() => expect(screen.queryByRole("tree")).toBeNull());
  }

  it("1. exposes dynamic col-* entity column ports and ph-* template placeholder ports in the Inspector and Canvas", async () => {
    installBackendFetchHandler();

    render(<StudioApp />);

    // Trigger node bound to `invoices` entity exposes its columns as outputs
    expect(screen.getByTestId("dynamic-port-out-col-id").textContent).toBe("id: string");
    expect(screen.getByTestId("dynamic-port-out-col-amount").textContent).toBe("amount: number");
    expect(screen.getByTestId("dynamic-port-out-col-status").textContent).toBe("status: string");
    expect(screen.getByTestId("dynamic-port-out-col-customer_email").textContent).toBe("customer_email: string");

    // Select `format_email` node to verify the `customer_name` field its `{{customer_name}}` template reads
    useStudioStore.getState().selectItem({
      kind: "node",
      id: "format_email",
      workflowId: "wf-invoice-email",
    });

    await waitFor(() => {
      expect(screen.getByTestId("inspector-node-id").textContent).toBe("format_email");
    });

    expect(screen.getByTestId("dynamic-port-in-ph-customer_name").textContent).toBe("customer_name: string");
  });

  it("2. maps upstream entity fields in the Data-Pill Picker with zero typed expressions, renders pill chips, and commits update_node", async () => {
    const dispatchedOps = installBackendFetchHandler();

    useStudioStore.getState().selectItem({
      kind: "node",
      id: "if_paid",
      workflowId: "wf-invoice-email",
    });

    render(<StudioApp />);

    // Pick `status` from `trig_invoice` into "Check this value" (zero typed keystrokes)
    await pick("field", "status");

    // The pill names the field; it keeps the exact expression it stands for
    const [statusPill] = pills("field");
    expect(statusPill!.textContent).toBe("status");
    expect(statusPill!.getAttribute("data-raw")).toBe("{{steps.trig_invoice.output.status}}");

    // Save `if_paid` node and verify `update_node` payload
    fireEvent.click(within(document.querySelector<HTMLElement>("[data-slot=inspector] footer")!).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(dispatchedOps.some((op) => op.type === "update_node" && op.nodeId === "if_paid")).toBe(true);
    });

    const updateIfOp = dispatchedOps.find((op) => op.type === "update_node" && op.nodeId === "if_paid");
    expect(updateIfOp?.data).toMatchObject({
      field: "{{steps.trig_invoice.output.status}}",
      operator: "eq",
      value: "paid",
    });
  });

  it("3. supports multi-pill picking, pill chip removal (×), and live Raw Expression ancestor/schema validation", async () => {
    installBackendFetchHandler();

    useStudioStore.getState().selectItem({
      kind: "node",
      id: "format_email",
      workflowId: "wf-invoice-email",
    });

    render(<StudioApp />);

    // Pick `customer_email` into "Send to"
    await pick("to", "customer_email");
    expect(pills("to").map((p) => p.textContent)).toEqual(["customer_email"]);

    // Clear the template (as text), then pick `id` and `amount` into it
    fireEvent.click(within(setting("template")).getByRole("button", { name: "Edit as text" }));
    fireEvent.change(setting("template").querySelector("input")!, { target: { value: "" } });
    fireEvent.click(within(setting("template")).getByRole("button", { name: "Show as pills" }));
    await pick("template", "id");
    await pick("template", "amount");
    expect(pills("template").map((p) => p.textContent)).toEqual(["id", "amount"]);

    // Remove the `amount` pill (editing the expression text)
    fireEvent.click(within(setting("template")).getByRole("button", { name: "Edit as text" }));
    const rawInput = setting("template").querySelector("input")!;
    expect(rawInput.value).toBe("{{steps.trig_invoice.output.id}}{{steps.trig_invoice.output.amount}}");
    fireEvent.change(rawInput, { target: { value: "{{steps.trig_invoice.output.id}}" } });
    fireEvent.click(within(setting("template")).getByRole("button", { name: "Show as pills" }));
    expect(pills("template").map((p) => p.textContent)).toEqual(["id"]);

    // A reference to a non-ancestor step is an error once the field is left, and Save says why it can't save
    fireEvent.click(within(setting("template")).getByRole("button", { name: "Edit as text" }));
    const raw = setting("template").querySelector("input")!;
    fireEvent.change(raw, { target: { value: "{{steps.non_ancestor.output.id}}" } });
    fireEvent.blur(raw);
    await waitFor(() =>
      expect(setting("template").querySelector("[data-slot=field-error]")?.textContent).toContain("Node 'non_ancestor' is not an upstream ancestor"),
    );

    // An unknown field on `trig_invoice` is an error too
    fireEvent.change(raw, { target: { value: "{{steps.trig_invoice.output.missing_col}}" } });
    expect(setting("template").querySelector("[data-slot=field-error]")?.textContent).toContain(
      "Field 'missing_col' does not exist on upstream node 'trig_invoice'",
    );
    expect(document.querySelector("[data-slot=inspector] footer")?.textContent).toContain("Fix the 1 error above to save");

    // Fix back to a valid expression -> the error clears
    fireEvent.change(raw, {
      target: { value: "Invoice {{steps.trig_invoice.output.id}} for {{steps.trig_invoice.output.customer_email}}" },
    });
    expect(setting("template").querySelector("[data-slot=field-error]")).toBeNull();
  });
});
