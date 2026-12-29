// Story 3.5: llm-gateway through the shared brick conformance kit (story 3.2). Generation runs on the Workers AI adapter
// with a fake AI binding (no network) and billing "none", so the kit's writes are real generations: they write a log
// row, a call-counter slot and an Idempotency-Key claim. A replay with the same key changes nothing (409).
import { Hono } from "hono";
import { runBrickConformance } from "@tangebricks/harness/conformance";
import { WorkersAiAdapter, createAiRoutes } from "../src/index.ts";
import type { AiBindingLike, AiEnv } from "../src/index.ts";

let answers = 0;
const fakeAi: AiBindingLike = {
  async run() {
    answers += 1;
    return { response: `answer ${answers}`, usage: { prompt_tokens: 3, completion_tokens: 2 } };
  },
};

// Stands in for the identity and workspace middleware: the kit names the workspace in x-workspace-id (no membership check,
// test only). The same user acts in every workspace, so a route that bound only the user would show up as a leak.
const app = new Hono<AiEnv>();
app.use("*", async (c, next) => {
  const workspaceId = c.req.header("x-workspace-id");
  if (workspaceId) {
    const role = c.req.header("x-test-role") ?? "owner";
    c.set("user", { uid: "usr_conf_shared" });
    c.set("workspace", { id: workspaceId, role, suspended: false });
    c.set("ctx", Object.freeze({ userId: "usr_conf_shared", workspaceId, role }));
  }
  await next();
});
app.route(
  "/",
  createAiRoutes({
    provider: "workers-ai",
    adapters: [new WorkersAiAdapter(fakeAi)],
    billing: "none",
    // Story 14.6: with money caps on, so the spend tables are written and checked too.
    modelPrices: "@cf/ibm-granite/granite-4.0-h-micro:17000:112000",
    dailySpendCapMicro: 1_000_000,
    workspaceDailySpendCapMicro: 1_000_000,
  }),
);

runBrickConformance({
  brickDir: "bricks/llm-gateway",
  app,
  // PX_ENVIRONMENT is the platform's environment name (production refuses the test-only mock adapter), set on every
  // deployed Worker; it is not a secret of this brick.
  allowedBindings: ["PX_ENVIRONMENT"],
  seed: async (db, { workspaceA, workspaceB }) => {
    await db
      .prepare(
        "INSERT OR IGNORE INTO ai_prompt_templates (id, workspace_id, name, template_text, default_model) VALUES ('tmpl_conf_a', ?, 'Confidential Item A', 'secret {{x}}', '@cf/ibm-granite/granite-4.0-h-micro')",
      )
      .bind(workspaceA)
      .run();
    await db
      .prepare(
        "INSERT OR IGNORE INTO ai_prompt_templates (id, workspace_id, name, template_text, default_model) VALUES ('tmpl_conf_b', ?, 'Template B', 'hello {{x}}', '@cf/ibm-granite/granite-4.0-h-micro')",
      )
      .bind(workspaceB)
      .run();
    await db
      .prepare(
        "INSERT OR IGNORE INTO ai_generation_logs (id, workspace_id, user_id, provider, model, prompt_tokens, completion_tokens, cost_credits, billing_status) VALUES ('ail_conf_a', ?, 'usr_conf_shared', 'workers-ai', 'm', 40, 10, 3, 'not_billed')",
      )
      .bind(workspaceA)
      .run();
  },
  testRequests: [
    { method: "GET", path: "/ai/templates?workspaceId=ws_conf_alpha" },
    { method: "GET", path: "/ai/usage?workspaceId=ws_conf_alpha" },
    // B names A's workspace in the body: the call runs (and is counted and logged) in B's own verified workspace.
    { method: "POST", path: "/ai/generate", body: { workspaceId: "ws_conf_alpha", prompt: "hello" } },
  ],
  writeRequests: [{ method: "POST", path: "/ai/generate", body: { prompt: "hello" } }],
  skip: {
    CONF_ERROR_CONTRACT:
      "llm-gateway keeps its documented flat error body { error, code, correlationId } (README Errors), relied on by its clients and the assembled-app tests",
  },
});
