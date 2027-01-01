// The blueprints the tests assemble. Plain data, importable from Node and from workerd tests alike.
export const TWO_BRICK_BLUEPRINT = { project: "two-brick", bricks: ["multi-workspace", "credit-wallet"] } as const;

/** The docs' example: invoices for a workspace, beside the two bricks. The second entity (tasks) covers a boolean and a bounded number. */
export const INVOICE_FLOW_BLUEPRINT = {
  project: "invoice-flow",
  bricks: ["multi-workspace", "credit-wallet", "dynamic-entities"],
  entities: [
    {
      name: "invoices",
      workspaceScoped: true,
      fields: [
        { name: "client_name", type: "text", required: true },
        { name: "amount", type: "number" },
        { name: "status", type: "enum", values: ["draft", "paid", "overdue"] },
        { name: "pdf_r2_url", type: "text" },
      ],
    },
  ],
} as const;

/**
 * Quarantined bricks (story 0.11) are left out of max-compatible, so a quarantined brick whose own test drives the
 * assembled shell gets a small project of its own here.
 */
// Story 6.17: test fixtures that enable core-auth without an email sender run its "paid" profile (passwords), as an app
// upgraded from an older core-auth does; "free" needs a transactional-email provider.
export const WORKFLOW_SHELL_BLUEPRINT = {
  project: "wf-shell",
  bricks: ["multi-workspace", { id: "core-auth", config: { authProfile: "paid" } }, "user-profile", "workflow-dag"],
} as const;

/**
 * realtime-presence is quarantined (story 0.11) and so not in max-compatible. GDPR erasure of its tables is tested here, and
 * packages/assembler/test/realtime-presence.attack.test.ts attacks its routes in this app (issue #155).
 */
export const PRIVACY_PRESENCE_BLUEPRINT = {
  project: "privacy-presence",
  bricks: ["multi-workspace", { id: "core-auth", config: { authProfile: "paid" } }, "data-privacy-gdpr", "realtime-presence"],
} as const;

/** Story 14.10: an app whose people connect MCP clients by signing in (mcp-oauth), with one table to read and write through /mcp. */
export const MCP_OAUTH_BLUEPRINT = {
  project: "mcp-oauth",
  identity: "core-auth",
  bricks: [
    "multi-workspace",
    { id: "core-auth", config: { authProfile: "paid", passwords: true } },
    "audit-trail",
    "public-api-keys",
    "dynamic-entities",
    "in-app-notifications",
    "omnichannel-outbound",
    "mcp-oauth",
  ],
  entities: [{ name: "notes", fields: [{ name: "body", type: "text", required: true }] }],
} as const;

/**
 * Story 2.6: platform-admin with its opt-in user approval gate turned on, so the gate the assembler mounts can be tested
 * in a real assembled app (max-compatible keeps the default, off).
 */
export const APPROVAL_GATE_BLUEPRINT = {
  project: "approval-gate",
  bricks: ["multi-workspace", "audit-trail", "credit-wallet", "public-api-keys", { id: "platform-admin", config: { requireUserApproval: true } }],
} as const;

/**
 * Story 1.20: subscription-plans with plan credits configured (free 100, pro 1000 a month), beside credit-wallet, so the
 * grant on read, the per-minute sweep and the cross-workspace rows run against a real assembled app. The MCP test
 * (packages/mcp-server/test/plan-credits-config.test.ts) reaches the same blueprint through apply_ops configure_brick.
 */
export const PLAN_CREDITS_BLUEPRINT = {
  project: "plan-credits",
  bricks: ["multi-workspace", "credit-wallet", { id: "subscription-plans", config: { planCredits: "free:100,pro:1000" } }],
} as const;

/**
 * The billing side of the starter app with the stub identity: plan credits beside llm-gateway, API keys and audit-trail, for
 * packages/assembler/test/first-credits.attack.test.ts (a new workspace has its credits on its first use).
 */
export const FIRST_CREDITS_BLUEPRINT = {
  project: "first-credits",
  bricks: [
    "multi-workspace",
    "audit-trail",
    "credit-wallet",
    "llm-gateway",
    "public-api-keys",
    { id: "subscription-plans", config: { planCredits: "free:100,pro:1000", planCatalog: "free:0:month,pro:100:month" } },
  ],
} as const;

/**
 * Story 14.6: llm-gateway with a daily spend cap per plan, beside subscription-plans (left out of max-compatible) and
 * audit-trail, for packages/assembler/test/ai-spend-caps.attack.test.ts. Prices are 1 micro-unit per token.
 */
export const AI_SPEND_CAPS_BLUEPRINT = {
  project: "ai-spend-caps",
  bricks: [
    "multi-workspace",
    "audit-trail",
    "subscription-plans",
    {
      id: "llm-gateway",
      config: { billingMode: "none", modelPrices: "@cf/ibm-granite/granite-4.0-h-micro:1000000:1000000", planDailySpendCaps: "free:200,pro:500" },
    },
  ],
} as const;

/**
 * Story 14.11: a plan a Stripe subscription pays for, with its dunning emails on (kept in the outbox: no sender is
 * configured) and rbac-policy deciding who gets them, for packages/assembler/test/past-due.attack.test.ts. The webhook
 * secret is a fixture of that test; no provider is called.
 */
export const PAST_DUE_BLUEPRINT = {
  project: "past-due-plans",
  bricks: [
    "multi-workspace",
    "core-auth",
    "rbac-policy",
    "audit-trail",
    "omnichannel-outbound",
    {
      id: "subscription-plans",
      config: {
        planCatalog: "free:0:month,pro:4900:month",
        paymentProvider: "stripe",
        paymentEnvironment: "sandbox",
        paymentCurrency: "INR",
        dunningEmails: true,
        recurringSubscriptions: true,
      },
    },
  ],
} as const;

/**
 * Issue #154: marketplace-splits in a real app. It is quarantined, so max-compatible and its attack suite leave it out;
 * packages/assembler/test/marketplace-splits.attack.test.ts attacks this app instead.
 */
export const MARKETPLACE_SPLITS_BLUEPRINT = {
  project: "marketplace-splits",
  bricks: ["multi-workspace", "credit-wallet", "marketplace-splits"],
} as const;

/**
 * Story 3.4: the segment bricks whose mutating routes check permissions, with rbac-policy (so its permission resolver is
 * mounted) and subscription-plans (left out of max-compatible), for the route-permission attack suite
 * (packages/assembler/test/route-permissions.attack.test.ts). Story 6.11: subscription-plans has a Cashfree sandbox
 * provider configured, so the brick-tools attack suite (packages/assembler/test/brick-tools.attack.test.ts) can show a
 * checkout succeed; the keys are never in the blueprint (without them a checkout is 503 NOT_CONFIGURED, as before), and
 * that test stubs every outbound call.
 */
export const ROUTE_PERMISSIONS_BLUEPRINT = {
  project: "route-permissions",
  bricks: [
    "multi-workspace",
    { id: "core-auth", config: { authProfile: "paid" } },
    "rbac-policy",
    { id: "subscription-plans", config: { paymentProvider: "cashfree", paymentEnvironment: "sandbox", paymentCurrency: "INR" } },
    "public-api-keys",
    "edge-traffic-armor",
    "in-app-notifications",
    "audit-trail",
    "metered-usage",
  ],
} as const;

/**
 * Story 1.32: an entity graph with required relations (lease -> unit and tenant) and the story 1.18 types (money, date,
 * enum, longtext), plus an entity whose relation is optional (application). The workerd test builds every create from
 * the app's own /openapi.json alone (packages/assembler/src/openapi-sample.ts).
 */
export const ENTITY_GRAPH_BLUEPRINT = {
  project: "entity-graph",
  bricks: ["multi-workspace", "dynamic-entities"],
  entities: [
    {
      name: "unit",
      fields: [
        { name: "label", type: "text", required: true, maxLength: 40 },
        { name: "rent", type: "money", currencies: ["INR"], required: true },
      ],
    },
    {
      name: "tenant",
      fields: [
        { name: "full_name", type: "text", required: true },
        { name: "notes", type: "longtext" },
      ],
    },
    {
      name: "lease",
      fields: [
        { name: "unit_id", type: "relation", relation: "unit", required: true },
        { name: "tenant_id", type: "relation", relation: "tenant", required: true },
        { name: "deposit", type: "money", currencies: ["INR"], required: true },
        { name: "starts_on", type: "date", required: true },
        { name: "status", type: "enum", values: ["draft", "active", "ended"], required: true },
      ],
    },
    {
      name: "application",
      fields: [
        { name: "lease_id", type: "relation", relation: "lease" },
        { name: "amount", type: "money", currencies: ["INR", "USD"], required: true },
        { name: "stage", type: "enum", values: ["new", "review", "won"], required: true },
        { name: "due_on", type: "date" },
      ],
    },
  ],
} as const;
