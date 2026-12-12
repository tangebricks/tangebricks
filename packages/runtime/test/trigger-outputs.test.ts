import { describe, expect, it } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { TRIGGER_OUTPUT_SHAPES, triggerOutputShape } from "@tangebricks/sdk";
import type { ExecutionContext } from "@tangebricks/sdk";
import { buildExecutorsFromCatalog, resolveStepExpressions } from "../src/index.ts";

// Story 9.13 (J2): the canvas offers the paths in @tangebricks/sdk's TRIGGER_OUTPUT_SHAPES, so every trigger executor the
// runtime has must produce exactly that shape. A trigger added without a shape, or an executor whose output moves,
// fails here instead of failing users' runs with RUN_STEP_MISSING_INPUT.
const executors = buildExecutorsFromCatalog(catalog);
const PAYLOAD = { status: "low", recipient: "priya@example.com", body: "Your balance is below 50 credits." };

function catalogTriggerTypes(): string[] {
  const types: string[] = [];
  for (const entry of [...Object.values(catalog.bricks ?? {}), ...Object.values(catalog.nodePacks ?? {})]) {
    for (const node of entry.manifest.nodes ?? []) if (node.role === "trigger") types.push(node.type);
  }
  return types.sort();
}

async function run(type: string, payload: unknown): Promise<Record<string, unknown>> {
  const exec = executors.get(type);
  if (!exec) throw new Error(`no executor for ${type}`);
  const ctx = {
    nodeId: "trigger",
    runId: "run_test",
    idempotencyKey: "k",
    workspaceId: "ws_test",
    data: {},
    inputs: {},
    payload,
    secret: () => {
      throw new Error("no secrets in a trigger");
    },
    binding: () => {
      throw new Error("no bindings in a trigger");
    },
  } satisfies ExecutionContext;
  const out = (await exec(ctx)).out;
  expect(typeof out === "object" && out !== null, `${type} outputs an object`).toBe(true);
  return out as Record<string, unknown>;
}

describe("every trigger's output has the shape the canvas offers", () => {
  it("every catalog trigger, and the built-in manual and queue triggers, has a shape", () => {
    const types = [...catalogTriggerTypes(), "trigger.manual", "trigger.queue"];
    expect(types.filter((t) => !triggerOutputShape(t))).toEqual([]);
    expect(Object.keys(TRIGGER_OUTPUT_SHAPES).sort()).toEqual([...new Set(types)].sort());
  });

  it.each(Object.keys(TRIGGER_OUTPUT_SHAPES))("%s puts its fixed fields and its payload where its shape says", async (type) => {
    const shape = TRIGGER_OUTPUT_SHAPES[type]!;
    const out = await run(type, PAYLOAD);
    const fixed = shape.fixed.map((f) => f.path);
    for (const path of fixed) expect(Object.hasOwn(out, path), `${type} sets ${path}`).toBe(true);
    if (shape.payloadAt) {
      expect(Object.keys(out).sort()).toEqual([...fixed].sort());
      expect(out[shape.payloadAt]).toEqual(PAYLOAD);
    } else {
      // Spread at the top: every payload field is a top-level field. (The webhook's `body` is the whole request body.)
      for (const key of Object.keys(PAYLOAD)) {
        if (!fixed.includes(key)) expect(out[key], `${type} spreads ${key}`).toEqual(PAYLOAD[key as keyof typeof PAYLOAD]);
      }
      expect(Object.keys(out).filter((k) => !fixed.includes(k) && !Object.hasOwn(PAYLOAD, k))).toEqual([]);
    }
  });

  it("the paths the canvas offers for a bound table resolve in a run", async () => {
    const out = await run("dynamic-entities.record_created", PAYLOAD);
    const outputs = { trigger: { out } };
    expect(resolveStepExpressions("{{steps.trigger.output.record.status}}", outputs)).toBe("low");
    expect(resolveStepExpressions("{{steps.trigger.output.entity}}", outputs)).toBe("record");
  });
});
