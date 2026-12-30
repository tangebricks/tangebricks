import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { boundStepConnection, computeReadiness, createEmptyBlueprint, stepConnectionName, stepKey } from "../src/index.ts";

const step = (data: Record<string, unknown>, type = "int:discord.createMessage") => ({ id: "n_1", type, data });

describe("story 14.33: the connection a step names", () => {
  test.each<[string, Record<string, unknown>, string | null]>([
    ["a name", { connectionRef: " sec_a " }, "sec_a"],
    ["a name with its prefix", { connectionRef: "project:sec_a" }, "sec_a"],
    ["a reference", { connectionRef: { scope: "project", ref: "sec_a" } }, "sec_a"],
    ["an object with a name", { connectionRef: { name: "sec_a" } }, "sec_a"],
    ["an id, whatever the name beside it", { connectionRef: { id: "sec_a", name: "Sales" } }, "sec_a"],
    ["the app's id with a name", { connectionRef: { id: "discord", name: "Sales" } }, null],
    ["`connection`", { connectionRef: "", connection: "sec_a" }, "sec_a"],
    ["nothing", {}, null],
    ["only the app", { connectionRef: "Discord" }, null],
    ["the app's reference", { connectionRef: { app: "discord" } }, null],
    ["a workspace's connection", { connectionRef: { scope: "workspace", app: "discord", ref: "x" } }, null],
    ["an expression", { connectionRef: "{{trigger.output.account}}" }, null],
  ])("%s", (_what, data, name) => {
    expect(stepConnectionName(step(data), catalog)).toBe(name);
  });

  test("a parameter of the operation called `connection`, or that setting on another step, names none", () => {
    const login = { ...catalog, integrations: { login: { manifest: { operations: [{ operationId: "create", params: [{ name: "connection" }] }] } } } } as never;
    expect(stepConnectionName(step({ connection: "Users" }, "int:login.create"), login)).toBeNull();
    expect(stepConnectionName(step({ connection: "Users" }, "core.noop"), catalog)).toBeNull();
  });

  test("a bound key counts only for an app step whose settings say nothing", () => {
    const state = { secretRefs: [{ ref: "sec_b", targetKind: "connection" as const, targetId: "n_1", secretName: "KEY" }] };
    expect(boundStepConnection(state, step({}), catalog)).toBe("sec_b");
    expect(boundStepConnection(state, step({ connectionRef: "discord" }), catalog)).toBeNull();
    expect(boundStepConnection(state, step({ connectionRef: { app: "discord" } }), catalog)).toBeNull();
    expect(boundStepConnection(state, step({}, "core.http_request"), catalog)).toBeNull();
    expect(boundStepConnection({ secretRefs: [] }, step({}), catalog)).toBeNull();
  });

  test("a bound key does not count when another workflow has a step of the same id", () => {
    const secretRefs = [{ ref: "sec_b", targetKind: "connection" as const, targetId: "n_1", secretName: "AUTHORIZATION_BEARER" }];
    const one = [{ id: "wf_1", nodes: [step({})] }];
    expect(boundStepConnection({ secretRefs, workflows: one }, step({}), catalog)).toBe("sec_b");
    expect(boundStepConnection({ secretRefs, workflows: [...one, { id: "wf_2", nodes: [step({})] }] }, step({}), catalog)).toBeNull();
    // The key the settings show: the named one before the bound one, and for another kind of step the bound one.
    expect(stepKey({ secretRefs, workflows: one }, step({ connectionRef: "sec_a" }), catalog)).toBe("sec_a");
    expect(stepKey({ secretRefs, workflows: one }, step({}), catalog)).toBe("sec_b");
    expect(stepKey({ secretRefs }, step({}, "core.http_request"), catalog)).toBe("sec_b");
  });

  test("readiness names the step of a reference that is not bound", () => {
    const state = {
      ...createEmptyBlueprint("acme"),
      workflows: [{ id: "wf_1", name: "W", trigger: "core.webhook", nodes: [step({ connectionRef: { ref: "sec_gone" } })], edges: [] }],
    } as never;
    const needs = computeReadiness(state, catalog).needs.filter((n) => n.code === "UNBOUND_CONNECTION");
    expect(needs).toEqual([expect.objectContaining({ path: "workflows.wf_1.nodes.n_1.data.connectionRef", message: expect.stringContaining('"sec_gone"') })]);
  });
});
