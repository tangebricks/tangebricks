// Story 3.5: the Workers AI binding goes through the deploy path generically (R11). The assembler records
// `"platformBindings": [{ "type": "ai", "name": "AI" }]` in the lock (project.json) of any app with a brick that declares
// an "ai" binding (and `"ai": { "binding": "AI" }` in its wrangler.jsonc for local runs); a real upload attaches it as
// { type: "ai", name: "AI" } (Studio reads it with platformBindingsFromProjectFiles).
// The reference AI SaaS template enables llm-gateway, charged to the wallet with its caps; story 3.7: its free plan grants
// 100 credits, and its paid plan's credits come only with a verified payment.
import { describe, expect, test } from "vitest";
import { assemble } from "@tangebricks/assembler";
import { catalog } from "../../assembler/catalog.generated.ts";
import { TWO_BRICK_BLUEPRINT } from "../../../test/support/blueprints.ts";
import { platformBindingsFromProjectFiles } from "../src/provisioner/index.ts";
import referenceBlueprint from "../../../presets/reference-ai-saas.blueprint.json" with { type: "json" };

type PresetBrick = string | { id: string; config?: Record<string, unknown> };

function assembled(blueprint: unknown): Record<string, string> {
  const result = assemble(blueprint as Parameters<typeof assemble>[0], catalog);
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.files;
}

describe("Workers AI binding on the deploy path (story 3.5)", () => {
  const lockOf = (files: Record<string, string>) => JSON.parse(files["project.json"]!) as { platformBindings?: unknown };
  const withLock = (platformBindings: unknown) => ({ "project.json": JSON.stringify({ project: "x", platformBindings }) });

  test("an app with llm-gateway records the AI binding in its lock; Studio's upload gets { type: ai, name: AI }", () => {
    const files = assembled({ ...TWO_BRICK_BLUEPRINT, project: "ai-binding-app", bricks: [...TWO_BRICK_BLUEPRINT.bricks, "llm-gateway"] });
    expect(lockOf(files).platformBindings).toEqual([{ type: "ai", name: "AI" }]);
    expect(JSON.parse(files["wrangler.jsonc"]!.replace(/^\/\/.*\n/, "")).ai).toEqual({ binding: "AI" });
    expect(platformBindingsFromProjectFiles(files)).toEqual([{ type: "ai", name: "AI" }]);
    // /readyz does not need it: without the binding, llm-gateway answers 503 NOT_CONFIGURED on its own.
    expect(files["src/index.ts"]!.match(/const REQUIRED_BINDINGS[^\n]*/)?.[0]).not.toContain('"AI"');
  });

  test("an app without such a brick gets no AI binding, and its lock is unchanged", () => {
    const files = assembled(TWO_BRICK_BLUEPRINT);
    expect(lockOf(files).platformBindings).toBeUndefined();
    expect(JSON.parse(files["wrangler.jsonc"]!.replace(/^\/\/.*\n/, "")).ai).toBeUndefined();
    expect(platformBindingsFromProjectFiles(files)).toEqual([]);
  });

  test("a malformed platform binding is refused rather than uploaded; no lock means no platform binding", () => {
    for (const recorded of [
      [{ type: "ai", name: "ai-binding" }],
      [{ type: "ai", name: 42 }],
      [{ type: "ai", name: "" }],
      [{ type: "kv", name: "AI" }],
      [{ type: "ai", name: "AI", gateway: "owners" }],
      [
        { type: "ai", name: "AI" },
        { type: "ai", name: "AI2" },
      ],
      "AI",
    ]) {
      expect(() => platformBindingsFromProjectFiles(withLock(recorded)), JSON.stringify(recorded)).toThrow(/platform binding|Workers AI binding/);
    }
    expect(platformBindingsFromProjectFiles({})).toEqual([]);
    expect(platformBindingsFromProjectFiles({ "project.json": "not json" })).toEqual([]);
  });

  test("an AI binding named like a platform binding, or like another binding or secret of the upload, is refused", () => {
    for (const name of ["DB", "ASSETS", "GRAPH_RUNNER", "POC_ACCESS_KEY", "PX_ENVIRONMENT", "PX_ANYTHING", "BRICK_X", "SCRIPT_DISPATCH"]) {
      expect(() => platformBindingsFromProjectFiles(withLock([{ type: "ai", name }])), name).toThrow(/reserves/);
    }
    expect(() => platformBindingsFromProjectFiles(withLock([{ type: "ai", name: "AI" }]), ["STRIPE_KEY", "AI"])).toThrow(/already uses/);
    expect(platformBindingsFromProjectFiles(withLock([{ type: "ai", name: "AI" }]), ["STRIPE_KEY"])).toEqual([{ type: "ai", name: "AI" }]);
  });

  test("the assembler accepts an ai binding only from a first-party brick in the app's Worker, under a free name", () => {
    const withLlm = (manifest: Record<string, unknown>) => {
      const entry = catalog.bricks["llm-gateway"]!;
      return { bricks: { ...catalog.bricks, "llm-gateway": { ...entry, manifest: { ...entry.manifest, ...manifest } } } } as typeof catalog;
    };
    // Billing "none", so an isolated llm-gateway is not refused first for its wallet capability.
    const blueprint = {
      ...TWO_BRICK_BLUEPRINT,
      project: "ai-binding-app",
      bricks: [...TWO_BRICK_BLUEPRINT.bricks, { id: "llm-gateway", config: { billingMode: "none" } }],
    };
    const errorsWith = (manifest: Record<string, unknown>) => {
      const result = assemble(blueprint as Parameters<typeof assemble>[0], withLlm(manifest));
      return result.ok ? [] : result.errors;
    };
    expect(errorsWith({})).toEqual([]);
    // An isolated brick cannot take another brick's capability or setting; without those options, the ai binding is what is refused.
    const fromAnotherBrick = (v: unknown) => typeof v === "object" && v !== null && ("$capability" in v || "$capabilitySetting" in v);
    const worker = catalog.bricks["llm-gateway"]!.manifest.worker;
    const noCharger = {
      ...worker,
      routes: worker.routes.map((r) => ({ ...r, options: Object.fromEntries(Object.entries(r.options).filter(([, v]) => !fromAnotherBrick(v))) })),
    };
    expect(errorsWith({ trust: "untrusted", isolation: "dispatch", worker: noCharger }).join("\n")).toMatch(/only a first-party brick with isolation "none"/);
    expect(errorsWith({ isolation: "dispatch", worker: noCharger }).join("\n")).toMatch(/only a first-party brick with isolation "none"/);
    for (const name of ["DB", "ASSETS", "GRAPH_RUNNER", "PX_AI", "POC_ACCESS_KEY"]) {
      expect(errorsWith({ bindings: { [name]: "ai" } }).join("\n"), name).toMatch(/reserves/);
    }
    // A name another brick's binding already uses (credit-wallet's or a declared one) is refused too.
    expect(errorsWith({ bindings: { AI: "ai", AI_DUP: "r2" } }).join("\n")).toBe("");
    expect(errorsWith({ bindings: { AI: "ai" }, secrets: ["AI"] }).join("\n")).toMatch(/already used/);
  });
});

describe("the reference AI SaaS template (story 3.5)", () => {
  const bricks = referenceBlueprint.bricks as PresetBrick[];
  const llm = bricks.find((b): b is { id: string; config: Record<string, unknown> } => typeof b === "object" && b.id === "llm-gateway");

  test("enables llm-gateway on Workers AI, charged to the wallet, with a model rate and the cost caps", () => {
    expect(llm?.config).toEqual({
      billingMode: "wallet",
      dailyCallCap: 200,
      maxTokens: 256,
      models: "@cf/ibm-granite/granite-4.0-h-micro:0.1:0.5",
      workspaceDailyCallCap: 50,
    });
    expect(bricks).toContain("credit-wallet");
    const files = assembled(referenceBlueprint);
    expect(platformBindingsFromProjectFiles(files)).toEqual([{ type: "ai", name: "AI" }]);
    const routes = files["src/index.ts"]!.match(/createAiRoutes\(([^)]*)\)/)?.[1] ?? "";
    expect(routes).toContain('provider: "workers-ai"');
    expect(routes).toContain('billing: "wallet"');
    expect(routes).toContain("charger: walletCharger");
    expect(routes).toContain("dailyCallCap: 200");
    expect(routes).toContain("workspaceDailyCallCap: 50");
    expect(routes).toContain("maxTokens: 256");
  });

  // Story 3.7: the free plan grants 100 credits once (then once a month), and the paid plan's credits come only with a
  // verified payment. The cost safety of story 3.5 does not rest on the credits: the daily caps above bound the model
  // calls, whatever a wallet holds.
  test("grants the free plan's 100 credits through planCredits; a paid plan needs a verified payment, which nothing takes by default", () => {
    const plans = bricks.find((b): b is { id: string; config: Record<string, unknown> } => typeof b === "object" && b.id === "subscription-plans");
    expect(plans?.config).toEqual({ planCatalog: "free:0:month,pro:100:month", planCredits: "free:100,pro:1000" });
    expect(catalog.bricks["subscription-plans"]!.manifest.settings.planCredits).toMatchObject({ default: "" });
    const files = assembled(referenceBlueprint);
    const planRoutes = files["src/index.ts"]!.match(/createPlanRoutes\(([^)]*)\)/)?.[1] ?? "";
    expect(planRoutes).toContain('planCredits: "free:100,pro:1000"');
    expect(planRoutes).toContain('planCatalog: "free:0:month,pro:100:month"');
    // No payment provider: a paid plan cannot be bought (checkout answers 503), so no paid-plan credits can be granted.
    expect(planRoutes).not.toMatch(/paymentProvider|gatewayResolver/);
    expect(files["src/index.ts"]).toMatch(/runPlanCreditSweep/);
    // The model calls stay capped whatever the credits.
    expect(llm?.config).toMatchObject({ dailyCallCap: 200, workspaceDailyCallCap: 50, maxTokens: 256 });
    // No workflow of the template grants credits, and no brick route does on sign-up (core-auth and multi-workspace never
    // reach the wallet).
    const workflows = referenceBlueprint.workflows as Array<{ id: string; nodes: Array<{ type: string }> }>;
    expect(workflows.map((w) => w.id)).toEqual(["usage_entry_flow"]);
    expect(workflows.flatMap((w) => w.nodes.map((n) => n.type))).not.toContain("credit-wallet.credit");
    for (const id of ["core-auth", "multi-workspace"]) {
      expect(JSON.stringify(catalog.bricks[id]!.manifest.worker.routes)).not.toContain("credit-wallet");
    }
  });
});
