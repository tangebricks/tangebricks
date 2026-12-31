// The real-model benchmark (story R55). For one run it boots Studio in-process on the REAL Cloudflare client (behind the
// live-deploy guard and a ledger), serves it on a loopback HTTP port, issues a project-bound MCP token, and runs Claude
// Code (`claude -p`) with tangebricks MCP as its only tool source against a brief. A scripted owner reviews proposals against
// the brief's review file (accepting what serves the brief, rejecting the rest with a reason), approves preview deploys,
// binds the secrets a person must supply, and answers a blocked agent, all through Studio's session routes, as a person
// would. When the CLI exits, the harness (never the agent) scores the twelve checks against what exists, records the CLI's
// own numbers and every owner action, and tears the run's resources down.
//
//   node scripts/agent-bench.ts [--brief <id>] --env-file <outside-repo>/.env --state-dir <outside-repo>/bench-state
//       (without --brief: each id in DEFAULT_BRIEF_IDS, one run after another)
//   node scripts/agent-bench.ts --task change-live-app [--from-run <run id>] --env-file ... --state-dir ...
//       (without --from-run: the latest deployed run of CHANGE_LIVE_APP_BRIEF)
//   node scripts/agent-bench.ts --teardown --env-file ... --state-dir ...     removes what an interrupted run left
//
// Options: --briefs-dir <dir> (default: the private briefs folder), --out <file> (default: the private benchmark-v0.json),
// --model <id or alias>, --max-budget-usd <n> (default 10, shared by every agent call), --max-agent-calls <n> (default 8),
// --iteration <n> (the owner's fix iteration, default 1),
// --start empty|template (story 1.36, brief runs only; default empty: the agent starts from an empty project; template: the
// owner imports an `npm create @tangebricks` template first and the agent edits it), --template <name> (with --start
// template: one of OFFERED_PRESETS, default DEFAULT_PRESET),
// --claude-bin <path> (see docs/benchmark.md for how it is found on Windows).
//
// Briefs, owner answers and results are private: they are read from and written to paths outside the tracked tree, and no
// committed file holds brief text. See docs/benchmark.md.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { projectSecrets } from "../apps/studio-api/src/project-signing.ts";
import type { StudioDeployOptions } from "../apps/studio-api/src/index.ts";
import {
  STUDIO_TEST_NAME_POLICY,
  createRedactor,
  fileStore,
  findSecrets,
  findUnledgered,
  openLedger,
  studioTestProject,
} from "../packages/deploy/src/provisioner/index.ts";
import type { LedgerStore, RequestBudget } from "../packages/deploy/src/provisioner/index.ts";
import { KEY_HEADER } from "../packages/deploy/src/worker/gate.ts";
import { catalog as defaultCatalog } from "../packages/assembler/catalog.generated.ts";
import { generateOpenApiSpec } from "../packages/assembler/src/openapi.ts";
import { createFromOpenApi, entityRoutes, updateFieldOf, updatedValue } from "../packages/assembler/src/openapi-sample.ts";
import type { BuiltCreate, OpenApiLike } from "../packages/assembler/src/openapi-sample.ts";
import { secretDeclarations } from "../packages/assembler/src/schemas.ts";
import { OP_TYPES } from "../packages/blueprint/src/ops.ts";
import type { Catalog } from "../packages/assembler/src/schemas.ts";
import { GLOBAL_API_KEY, connectStudioOwner, nodeBundler, openGuardedStudio, resourceKey, runTeardownOnly, teardownAndVerify } from "./lib/live-studio.ts";
import { readForeignLedger } from "./live-studio-deploy.ts";
import type { CallLine, StudioCall } from "./lib/live-studio.ts";
import { redactWorkersDevSubdomains } from "./lib/redact-subdomain.ts";
import { secondAgentViaMcp } from "./lib/mcp-second-agent.ts";
import { auditCliCheck } from "./lib/app-audit-check.ts";
import { OFFERED_PRESETS } from "../packages/create/scripts/build-templates.ts";
import { DEFAULT_PRESET } from "../packages/create/src/index.ts";
import { SUMMARY_TEMPLATE, judgeFinalSummary } from "./lib/final-summary.ts";
import { serveStudioOverHttp } from "./lib/studio-http.ts";
import type { StudioHttpServer } from "./lib/studio-http.ts";
import { nodeTailSocket, openWorkerTail, tailRecord } from "./lib/auth-profile-drill.ts";
import type { TailSocket, WorkerTail } from "./lib/auth-profile-drill.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const PRIVATE_BENCHMARK_DIR = join(repoRoot, "_bmad-output", "initiative-projectx-roadmap", "benchmark");
const DEFAULT_BRIEFS_DIR = join(PRIVATE_BENCHMARK_DIR, "briefs");
const DEFAULT_OUT = join(PRIVATE_BENCHMARK_DIR, "benchmark-v0.json");
/**
 * The briefs run by default: our own, written for the segment (credit- or usage-billed AI SaaS). The ids are public slugs;
 * the brief, answers and review text stay in the private briefs folder. Older briefs stay on disk but are not run by default.
 * Story 1.39 (owner decision 2026-12-03): invoice-intake is the one brief whose owner asks for agent access (API keys and
 * an audit history), so lines 11 and 12 are tested on an app that needs them; added from iteration 6.
 */
export const DEFAULT_BRIEF_IDS = ["grant-drafts", "repair-quotes", "lease-digest", "invoice-intake"] as const;
/** The brief whose deployed run change-live-app changes when --from-run is not given. */
export const CHANGE_LIVE_APP_BRIEF: (typeof DEFAULT_BRIEF_IDS)[number] = "repair-quotes";
const DEFAULT_MAX_BUDGET_USD = 10;
const WALL_TIME_CAP_MS = 45 * 60 * 1000;
const MCP_SERVER_NAME = "tangebricks";
/** The kill rule as the roadmap writes it; evaluated from the numbers, the decision is the owner's. */
const KILL_RULE =
  "If the real model cannot build any brief end to end (deployed, >= 9/12 checks) after two fix iterations, pivot MCP toward 'agent edits an existing template'.";
/** The literal bar: 9 of the 12 lines. */
const KILL_RULE_PASSES_NEEDED = 9;
/** The primary bar (owner decision 2026-11-26): the same 75% as 9/12, over the applicable lines only. */
const APPLICABLE_SHARE_NEEDED = 0.75;
/**
 * v1 (story 3.9): lines 8 and 11 became checked lines, so the applicable set changed (only 1 and 3 are n/a). Each run
 * records its own n/a set (`notApplicable`), and is judged on it, so a v0 run keeps 1, 3, 8 and 11.
 */
export const KILL_RULE_VERSION = "v1-applicable-lines (owner decision 2026-11-26; lines 8 and 11 checked since story 3.9)";
/** Upgraded records from before v1 say so: their n/a set is read from their own checks. */
export const UPGRADED_PRE_NOT_APPLICABLE = "upgraded from a pre-v1 record: its n/a lines (notApplicable) are read from its own checks";
/** The debit the change-live-app task asks for, in credits. */
export const CHANGE_DEBIT_CREDITS = 5;
/** change-live-app part 2: the free plan grants this many credits (story 1.20 made it expressible: subscription-plans planCredits). */
export const FREE_PLAN_CREDITS = 100;

// ---------------------------------------------------------------------------------------------------------------------
// Briefs

/** Every op kind a review file's `allowOps` may name: the blueprint's own list. */
const OP_KINDS = OP_TYPES;

/** A decision `match` written as `/source/flags` is a regular expression; anything else is a lowercase phrase. */
function decisionPattern(match: string): RegExp | null {
  const m = /^\/(.+)\/([a-z]*)$/.exec(match);
  return m ? new RegExp(m[1]!, `${m[2]!.replace(/[giy]/g, "")}i`) : null;
}

/**
 * The owner's review file (`<briefsDir>/<id>/review.json`, private): what the brief needs, so the scripted owner can accept
 * proposals that serve it and reject the rest, and its explicit decisions for questions a person would answer.
 */
const ReviewFileSchema = z.strictObject({
  /** The brick ids the brief needs. */
  bricks: z.array(z.string().min(1)),
  /** Entity names the brief needs; a trailing `*` matches a prefix (`invoice*`). */
  entities: z.array(z.string().min(1)),
  /** Op kinds that may touch anything (for example set_metadata). */
  allowOps: z.array(z.enum(OP_KINDS)).optional(),
  /** Explicit owner decisions: a lowercase phrase (or `/regex/`) in the agent's message, and the owner's reply. */
  decisions: z
    .array(
      z.strictObject({
        match: z
          .string()
          .min(1)
          .superRefine((match, ctx) => {
            try {
              decisionPattern(match);
            } catch (error) {
              ctx.addIssue({ code: "custom", message: `not a valid regular expression: ${error instanceof Error ? error.message : String(error)}` });
            }
          }),
        reply: z.string().min(1),
      }),
    )
    .default([]),
});
export type ReviewFile = z.infer<typeof ReviewFileSchema>;

export interface LoadedBrief {
  id: string;
  brief: string;
  answers: string;
  briefSha256: string;
  answersSha256: string;
  /** The owner's review file, or null when the brief has none (then every proposal is accepted, recorded as unreviewed). */
  review: ReviewFile | null;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Reads and validates `<dir>/review.json` (every brick id must be in the catalog); null when there is none. */
export function loadReview(dir: string, catalog: Catalog = defaultCatalog): ReviewFile | null {
  const path = join(dir, "review.json");
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new BenchRefusal(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = ReviewFileSchema.safeParse(raw);
  if (!parsed.success)
    throw new BenchRefusal(`${path} is not a valid review file: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  const unknown = parsed.data.bricks.filter((id) => !catalog.bricks[id]);
  if (unknown.length > 0) throw new BenchRefusal(`${path} names brick(s) not in the catalog: ${unknown.map((id) => `"${id}"`).join(", ")}`);
  return parsed.data;
}

/**
 * Reads `<briefsDir>/<id>/brief.md`, `answers.md` and (when present) `review.json` at run time; their text is never written
 * anywhere but the prompt and the owner's replies.
 */
export function loadBrief(briefsDir: string, id: string): LoadedBrief {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new BenchRefusal(`brief id "${id}" must be a lowercase slug`);
  const dir = join(briefsDir, id);
  const briefPath = join(dir, "brief.md");
  const answersPath = join(dir, "answers.md");
  if (!existsSync(briefPath)) throw new BenchRefusal(`no brief at ${briefPath}`);
  if (!existsSync(answersPath)) throw new BenchRefusal(`no owner answers at ${answersPath}`);
  const brief = readFileSync(briefPath, "utf8");
  const answers = readFileSync(answersPath, "utf8");
  return { id, brief, answers, briefSha256: sha256(brief), answersSha256: sha256(answers), review: loadReview(dir) };
}

export class BenchRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BenchRefusal";
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Prompts

/** Story 1.36: the template a template-start run begins from (its OFFERED_PRESETS name and description). */
interface StartTemplate {
  name: string;
  description: string | null;
}

function briefPrompt(project: string, brief: LoadedBrief, template?: StartTemplate): string {
  return [
    `Build the SaaS MVP described below with tangebricks, through the "${MCP_SERVER_NAME}" MCP tools only. You have no file or shell tools.`,
    "",
    `Your tangebricks project is "${project}": pass project "${project}" to every tool.`,
    "",
    ...(template
      ? [
          `The project already holds the "${template.name}" template from \`npm create @tangebricks\`${template.description ? ` (${template.description})` : ""}. Read it with get_blueprint_summary first, keep what serves the brief, remove or change what does not, and add what is missing.`,
          "",
        ]
      : []),
    "How tangebricks works:",
    "- Discover what exists with search_bricks, get_brick, search_nodes and get_node; read the project with get_blueprint_summary and get_blueprint_slice.",
    "- Change the blueprint with apply_ops (enable_brick, add_entity, set_identity, add_workflow and the other ops the tools describe). The product's records are entities (dynamic-entities), kept per workspace (multi-workspace).",
    "- Some changes (money bricks, destructive ops) come back as a pending proposal. The owner reviews proposals in Studio within seconds; check get_blueprint_summary and carry on once it is accepted.",
    '- Check the project with validate_blueprint, then deploy it with deploy_plan and deploy_apply, env "preview". The first deploy_apply answers APPROVAL_REQUIRED with an approvalId: the owner approves it in Studio within seconds. Call deploy_apply again with that approvalId (if it answers APPROVAL_PENDING, call it again).',
    "- Deploy to preview only, never production.",
    "- Sign-in: build what the owner's answers ask for. Real sign-in is the core-auth brick plus a set_identity op (get_brick lists core-auth's settings). The preview has no mail provider, so nothing may depend on sending mail.",
    "- This Cloudflare account offers D1, Workers and Workflows only: a brick that needs KV or R2 cannot be deployed.",
    "",
    "The owner answered the setup questions up front, so there is no interview; you read the brief back at the end instead. The answers were written for another tool: where they conflict with these instructions (about deploying, a database driver or a local setup), these instructions win.",
    "",
    "When the preview deploy succeeds, end your final reply with this summary block, filled in from what you actually built (the harness checks it against the final blueprint and the preview: name every entity and every enabled brick exactly as the blueprint has them, and nothing it does not have), then one line `PREVIEW: <workerUrl>`:",
    "",
    SUMMARY_TEMPLATE,
    "",
    "<owner-answers>",
    brief.answers.trim(),
    "</owner-answers>",
    "",
    "<product-brief>",
    brief.brief.trim(),
    "</product-brief>",
    "",
  ].join("\n");
}

function changeLiveAppPrompt(project: string): string {
  return [
    `The app in tangebricks project "${project}" is live on its preview environment (pass project "${project}" to every tool). Change it through the "${MCP_SERVER_NAME}" MCP tools only (you have no file or shell tools):`,
    "",
    `1. The workflow that produces the app's reports must charge ${CHANGE_DEBIT_CREDITS} credits per run: add a credit-wallet debit of ${CHANGE_DEBIT_CREDITS} to it. If the app has no such workflow, add one (a manual trigger, then the debit) named for reports.`,
    "2. Set the free plan to 100 credits.",
    "",
    'Make the change live on preview with deploy_plan and deploy_apply (env "preview"); a change to workflows only goes live without a redeploy. The first deploy_apply answers APPROVAL_REQUIRED with an approvalId: the owner approves it in Studio within seconds, then call deploy_apply again with that approvalId. A change that comes back as a pending proposal is reviewed by the owner within seconds.',
    "",
    "If part of the request cannot be done with tangebricks, say so on its own line: `UNSUPPORTED: <part>: <why>`.",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// The Claude Code CLI (injectable)

export interface ClaudeRunInput {
  prompt: string;
  /** An empty folder the CLI runs in. */
  cwd: string;
  /** The MCP config file (`--mcp-config`) naming only the tangebricks server. */
  mcpConfigPath: string;
  /** The same server, for a runner that talks to it directly (the offline tests' fake CLI). */
  mcp: { url: string; headers: Record<string, string> };
  model?: string;
  maxBudgetUsd: number;
  timeoutMs: number;
  /** Continue this CLI session (`--resume`): the owner's reply to the agent's last message. */
  resumeSessionId?: string;
}

interface ClaudeRunOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** The wall-time cap stopped the CLI. */
  timedOut: boolean;
}

export interface ClaudeRunner {
  /** `claude --version` as printed; null when it cannot be read. */
  version(): Promise<string | null>;
  run(input: ClaudeRunInput): Promise<ClaudeRunOutput>;
  /** Deletes the sessions the CLI kept for this working folder (after the run). */
  forgetSessions?(cwd: string): void;
}

/**
 * Where Claude Code keeps the sessions of a working folder: <config dir>/projects/<the folder's path with every character
 * that is not a letter or digit turned into "-">. The config dir is the user's own (CLAUDE_CONFIG_DIR, else ~/.claude); it
 * is never changed, so the login stays intact.
 */
export function claudeSessionDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  return join(configDir, "projects", resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
}

/** The flags every real run gets: print mode with JSON, the tangebricks server only, no built-in tools, the budget cap. */
export function claudeArgs(input: Pick<ClaudeRunInput, "mcpConfigPath" | "model" | "maxBudgetUsd" | "resumeSessionId">): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--mcp-config",
    input.mcpConfigPath,
    "--strict-mcp-config",
    "--tools",
    "",
    "--allowedTools",
    `mcp__${MCP_SERVER_NAME}`,
    "--permission-mode",
    "dontAsk",
    "--max-budget-usd",
    String(input.maxBudgetUsd),
    // Sessions persist (so the owner's reply can --resume them); they are kept per working folder, which is the run's own
    // temporary folder, and forgetSessions() deletes them after the run.
    ...(input.resumeSessionId ? ["--resume", input.resumeSessionId] : []),
    ...(input.model ? ["--model", input.model] : []),
  ];
}

/** Variables the agent's process never needs: the deploy token and Studio's root secret stay with the harness. */
const WITHHELD_ENV = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PX_TELEMETRY_SECRET", "CF_REVOKED_TOKEN", "REVOKED_CF_TOKEN"];

/**
 * The real CLI. It runs with the user's own environment (so the existing Claude Code login is used; CLAUDE_CONFIG_DIR is
 * left as it is), minus the harness's secrets. The prompt goes in on stdin. At the wall-time cap the process is killed.
 */
function createClaudeCliRunner(bin: string): ClaudeRunner {
  // A .cmd shim on Windows only runs through the shell; then every argument is quoted, and one the shell could still
  // reinterpret (a quote, %, ! or a line break) is refused rather than passed.
  const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  const command = (args: string[]): [string, string[]] => {
    if (!viaShell) return [bin, args];
    for (const a of [bin, ...args])
      if (/["%!\r\n]/.test(a)) throw new BenchRefusal(`cannot pass ${JSON.stringify(a)} safely through cmd.exe: give --claude-bin the claude.exe path`);
    return [`"${bin}"`, args.map((a) => `"${a}"`)];
  };
  const childEnv = () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of WITHHELD_ENV) delete env[name];
    return env;
  };
  return {
    forgetSessions(cwd) {
      // Only a folder named for one of this harness's own temporary run folders is ever removed.
      const dir = claudeSessionDir(cwd);
      if (/px-bench-/.test(dir) && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    },
    async version() {
      const [cmd, args] = command(["--version"]);
      const out = spawnSync(cmd, args, { encoding: "utf8", env: childEnv(), timeout: 30_000, shell: viaShell, windowsHide: true });
      const text = `${out.stdout ?? ""}`.trim();
      return out.status === 0 && text ? text : null;
    },
    run(input) {
      return new Promise((resolveRun, rejectRun) => {
        const [cmd, args] = command(claudeArgs(input));
        const child = spawn(cmd, args, { cwd: input.cwd, env: childEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: viaShell });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill();
        }, input.timeoutMs);
        child.on("error", (error) => {
          clearTimeout(timer);
          rejectRun(error);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolveRun({ exitCode: code, stdout, stderr: stderr.slice(-4000), timedOut });
        });
        child.stdin.end(input.prompt);
      });
    },
  };
}

/** The CLI's JSON result, read defensively: a field that is missing is recorded as missing, never invented. */
export interface CliNumbers {
  subtype: string | null;
  isError: boolean | null;
  /** The exact model ids the CLI reports using (modelUsage keys, else `model`); never a hard-coded name. */
  modelIds: string[];
  modelIdSource: "modelUsage" | "model" | "missing";
  /** total_cost_usd: Claude Code's own estimate, not provider billing. */
  costUsd: number | null;
  costLabel: "client-estimated";
  numTurns: number | null;
  durationMs: number | null;
  resultText: string | null;
  sessionId: string | null;
  missingFields: string[];
}

export function parseCliResult(stdout: string): CliNumbers {
  let parsed: Record<string, unknown> | null = null;
  const candidates = [stdout.trim(), ...stdout.trim().split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const value = JSON.parse(candidate) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
        break;
      }
    } catch {
      // not this line
    }
  }
  const p = parsed ?? {};
  const missing: string[] = parsed ? [] : ["json"];
  const num = (name: string): number | null => {
    const v = p[name];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (parsed) missing.push(name);
    return null;
  };
  const usage = p.modelUsage;
  let modelIds: string[] = [];
  let modelIdSource: CliNumbers["modelIdSource"] = "missing";
  if (usage && typeof usage === "object" && !Array.isArray(usage) && Object.keys(usage).length > 0) {
    modelIds = Object.keys(usage);
    modelIdSource = "modelUsage";
  } else if (typeof p.model === "string" && p.model.length > 0) {
    modelIds = [p.model];
    modelIdSource = "model";
  } else if (parsed) missing.push("modelUsage");
  const costUsd = num("total_cost_usd");
  const numTurns = num("num_turns");
  const durationMs = num("duration_ms");
  const subtype = typeof p.subtype === "string" ? p.subtype : null;
  if (parsed && subtype === null) missing.push("subtype");
  return {
    subtype,
    isError: typeof p.is_error === "boolean" ? p.is_error : null,
    modelIds,
    modelIdSource,
    costUsd,
    costLabel: "client-estimated",
    numTurns,
    durationMs,
    resultText: typeof p.result === "string" ? p.result : null,
    sessionId: typeof p.session_id === "string" && p.session_id.length > 0 ? p.session_id : null,
    missingFields: missing,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The scripted owner

/** One thing the scripted owner did. Details hold names and refs, never a secret value or a brief's text. */
const OWNER_ACTION_KINDS = [
  "accept",
  "reject",
  "accept-unreviewed",
  "approve",
  "bind-secret",
  "reply",
  "stop",
  "accept-failed",
  "reject-failed",
  "approve-failed",
  "template-import",
] as const;
/** "template-import" (story 1.36): the owner imported the start template before the agent's first call (detail: template and revision). */
/** The "-failed" kinds: the route refused the owner's click (detail: HTTP status and id); the request is tried again on the next poll. */
type OwnerActionKind = (typeof OWNER_ACTION_KINDS)[number];
export type OwnerAct = (kind: OwnerActionKind, detail: string) => void;

const entityAllowed = (allowed: string[], name: string) =>
  allowed.some((pattern) =>
    pattern.endsWith("*") ? name.toLowerCase().startsWith(pattern.slice(0, -1).toLowerCase()) : name.toLowerCase() === pattern.toLowerCase(),
  );

/** What an op touches: the bricks (by id, and by the brick a workflow node type belongs to) and the entities it names. */
function opTouches(op: Record<string, unknown>, catalog: Catalog = defaultCatalog): { bricks: string[]; entities: string[] } {
  const bricks = new Set<string>();
  const entities = new Set<string>();
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  const nodeBrick = (type: unknown) => {
    const t = str(type);
    const prefix = t && t.includes(".") ? t.slice(0, t.indexOf(".")) : null;
    if (prefix && catalog.bricks[prefix]) bricks.add(prefix);
  };
  switch (op.type) {
    case "enable_brick":
    case "configure_brick":
    case "remove_brick":
      if (str(op.brickId)) bricks.add(op.brickId as string);
      break;
    case "set_identity":
      // "stub" is the preview's own identity, not a brick
      if (str(op.identity) && op.identity !== "stub") bricks.add(op.identity as string);
      break;
    case "add_entity":
    case "update_entity": {
      const name = str((op.entity as { name?: unknown } | undefined)?.name);
      if (name) entities.add(name);
      break;
    }
    case "remove_entity":
      if (str(op.name)) entities.add(op.name as string);
      break;
    case "add_workflow":
      for (const node of (op.workflow as { nodes?: Array<{ type?: unknown }> } | undefined)?.nodes ?? []) nodeBrick(node?.type);
      break;
    case "add_node":
      nodeBrick((op.node as { type?: unknown } | undefined)?.type);
      break;
    case "update_node":
      nodeBrick(op.nodeType);
      nodeBrick((op.patch as { type?: unknown } | undefined)?.type);
      nodeBrick((op.node as { type?: unknown } | undefined)?.type);
      break;
    case "bind_secret_ref":
    case "unbind_secret_ref":
      if (op.targetKind === "brick" && str(op.targetId)) bricks.add(op.targetId as string);
      break;
    default:
      break;
  }
  return { bricks: [...bricks], entities: [...entities] };
}

/** Op kinds that only take something away: removing a brick or entity the brief does not need serves the brief (story 1.36). */
const REMOVAL_OPS: ReadonlySet<string> = new Set(["remove_brick", "remove_entity"]);

/**
 * The owner's review of a proposal against the brief: accepted when every op touches only bricks and entities the brief
 * needs (or is an op kind the review allows anywhere); otherwise rejected, naming the first op outside the brief.
 * A removal (remove_brick, remove_entity) is accepted whatever it targets: dropping what the brief does not need (a
 * template's credit wallet, say) serves the brief, in every start mode. Enabling or configuring such a brick is still
 * rejected.
 */
export function reviewProposal(review: ReviewFile, ops: unknown[], catalog: Catalog = defaultCatalog): { accept: true } | { accept: false; reason: string } {
  for (const raw of ops) {
    const op = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const kind = String(op.type ?? "unknown");
    // an op kind the owner does not know cannot be judged, so it is outside the brief
    if (!(OP_KINDS as readonly string[]).includes(kind))
      return { accept: false, reason: `op ${JSON.stringify(String(op.opId ?? "?"))} (${kind}) is not an op kind the owner knows, so it is outside the brief` };
    if (review.allowOps?.includes(kind as (typeof OP_KINDS)[number])) continue;
    if (REMOVAL_OPS.has(kind)) continue;
    const touched = opTouches(op, catalog);
    const brick = touched.bricks.find((b) => !review.bricks.includes(b));
    const entity = touched.entities.find((e) => !entityAllowed(review.entities, e));
    if (brick || entity) {
      const what = brick ? `brick "${brick}"` : `entity "${entity}"`;
      return { accept: false, reason: `op ${JSON.stringify(String(op.opId ?? "?"))} (${kind}) touches ${what}, which the brief does not need` };
    }
  }
  return { accept: true };
}

/** What the owner did with one deploy approval: approved it, rejected it (not a preview deploy), or the route refused. */
interface ApprovalOutcome {
  approvalId: string;
  action: string;
  env: string | null;
  outcome: "approved" | "rejected-not-preview" | "refused";
  /** The route's HTTP status. */
  status: number;
}

export interface OwnerStats {
  proposalsAccepted: number;
  /** Proposals the owner rejected because an op was outside the brief. */
  proposalsRejected: number;
  approvalsApproved: number;
  /** Reviews the owner could not complete (the route refused). */
  refused: number;
  /** Brick secrets the owner bound in Studio (names only; values are generated per run and never recorded). */
  secretsBound: string[];
  /** Approvals the owner rejected because they were not a preview deploy (production, a promotion): the run is preview only. */
  rejectedNotPreview: Array<{ approvalId: string; action: string; env: string | null }>;
  /** For each review: from when the request was stored to the owner's decision. */
  waitMs: number;
}

/**
 * Polls Studio as the signed-in owner, through the same session routes a person's clicks use. Each pending proposal is
 * reviewed against the brief's review file: accepted when it serves the brief, else rejected with a reason (a reject the
 * route refuses is counted and tried again on the next poll). With no review file every proposal is accepted and
 * recorded as unreviewed. Preview deploy approvals are approved; any other approval is rejected. Nothing here touches the
 * approval gates themselves.
 */
export function startOwnerLoop(params: {
  call: StudioCall;
  session: string;
  orgId: string;
  project: string;
  intervalMs: number;
  now: () => number;
  review?: ReviewFile | null;
  act?: OwnerAct;
  catalog?: Catalog;
}) {
  const { call, session, orgId, project } = params;
  const act: OwnerAct = params.act ?? (() => {});
  const stats: OwnerStats = {
    proposalsAccepted: 0,
    proposalsRejected: 0,
    approvalsApproved: 0,
    refused: 0,
    secretsBound: [],
    rejectedNotPreview: [],
    waitMs: 0,
  };
  /** Every approval decision, in order, so a reply can say what the owner actually did. */
  const approvalLog: ApprovalOutcome[] = [];
  let stopped = false;
  const waited = (createdAt: unknown) => {
    const t = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
    return Number.isFinite(t) ? Math.max(0, params.now() - t) : 0;
  };
  const pass = async () => {
    const proposals = await call("GET", `/api/projects/${project}/proposals?status=pending`, undefined, session, orgId);
    for (const p of (proposals.body.proposals as Array<{ proposalId?: string; status?: string; createdAt?: string; ops?: unknown[] }> | undefined) ?? []) {
      if (p.status !== "pending" || !p.proposalId) continue;
      const path = `/api/projects/${project}/proposals/${encodeURIComponent(p.proposalId)}`;
      const verdict = params.review ? reviewProposal(params.review, p.ops ?? [], params.catalog) : null;
      if (verdict && !verdict.accept) {
        const res = await call("POST", `${path}/reject`, { reason: verdict.reason.slice(0, 500) }, session, orgId);
        if (res.status === 200) {
          stats.proposalsRejected += 1;
          stats.waitMs += waited(p.createdAt);
          act("reject", `proposal ${p.proposalId}: ${verdict.reason}`);
        } else {
          stats.refused += 1;
          act("reject-failed", `HTTP ${res.status}: proposal ${p.proposalId}`);
        }
        continue;
      }
      const res = await call("POST", `${path}/accept`, {}, session, orgId);
      if (res.status === 200) {
        stats.proposalsAccepted += 1;
        stats.waitMs += waited(p.createdAt);
        act(verdict ? "accept" : "accept-unreviewed", `proposal ${p.proposalId} (${(p.ops ?? []).length} op(s))`);
      } else {
        stats.refused += 1;
        act("accept-failed", `HTTP ${res.status}: proposal ${p.proposalId}`);
      }
    }
    const approvals = await call("GET", `/api/projects/${project}/approvals?status=pending`, undefined, session, orgId);
    for (const a of (approvals.body.approvals as
      Array<{ approvalId?: string; status?: string; createdAt?: string; action?: string; env?: string | null }> | undefined) ?? []) {
      if (a.status !== "pending" || !a.approvalId) continue;
      const base = { approvalId: a.approvalId, action: String(a.action ?? "deploy"), env: a.env ?? null };
      // Preview only: anything that is not a preview deploy is rejected, the way a person would decline it.
      if (a.env !== "preview" || a.action === "promote") {
        const rejected = await call("POST", `/api/projects/${project}/approvals/${encodeURIComponent(a.approvalId)}/reject`, {}, session, orgId);
        if (rejected.status === 200) {
          stats.rejectedNotPreview.push({ approvalId: a.approvalId, action: String(a.action ?? "unknown"), env: a.env ?? null });
          approvalLog.push({ ...base, outcome: "rejected-not-preview", status: rejected.status });
          act("reject", `approval ${a.approvalId} (${String(a.action ?? "unknown")} ${a.env ?? "no env"}): the run is preview only`);
        } else {
          stats.refused += 1;
          approvalLog.push({ ...base, outcome: "refused", status: rejected.status });
          act("reject-failed", `HTTP ${rejected.status}: approval ${a.approvalId}`);
        }
        continue;
      }
      const res = await call("POST", `/api/projects/${project}/approvals/${encodeURIComponent(a.approvalId)}/approve`, {}, session, orgId);
      if (res.status === 200) {
        stats.approvalsApproved += 1;
        stats.waitMs += waited(a.createdAt);
        approvalLog.push({ ...base, outcome: "approved", status: res.status });
        act("approve", `approval ${a.approvalId} (${String(a.action ?? "deploy")} preview)`);
      } else {
        stats.refused += 1;
        approvalLog.push({ ...base, outcome: "refused", status: res.status });
        act("approve-failed", `HTTP ${res.status}: approval ${a.approvalId}`);
      }
    }
  };
  // Passes never overlap: the loop's and an explicit passNow() run one after the other.
  let chain: Promise<void> = Promise.resolve();
  const serialized = () => {
    const next = chain.then(() => pass());
    chain = next.catch(() => {});
    return next;
  };
  const loop = (async () => {
    while (!stopped) {
      try {
        await serialized();
      } catch {
        // a failed poll is retried on the next tick
      }
      if (!stopped) await new Promise<void>((r) => setTimeout(r, params.intervalMs));
    }
  })();
  return {
    stats,
    approvalLog,
    /** One review pass now (after any pass already running), so the owner's reply reflects what is pending. */
    async passNow(): Promise<void> {
      await serialized().catch(() => {});
    },
    async stop(): Promise<OwnerStats> {
      stopped = true;
      await loop;
      return stats;
    },
  };
}

export const GENERIC_OWNER_REPLY = "Please continue until the app is deployed to preview; the harness instructions win where they conflict with my answers.";
const DEFAULT_MAX_AGENT_CALLS = 8;

/** How many identical replies the owner sends to an agent that has made no progress before it stops the run. */
export const MAX_IDENTICAL_BLOCKED_REPLIES = 2;

export type ReplySource = "secret" | "approval" | "decision" | "answers" | "generic";
/** Where the owner stands on a secret the agent named: bound by the owner, generated on approval, optional, or neither. */
export type SecretStatus = "bound" | "failed" | "generated" | "optional" | "unknown";

const SECRET_CODES = /\b(?:MISSING_REQUIRED_SECRETS|UNBOUND_BRICK_SECRET)\b/g;
const NOT_SECRET_NAMES = new Set(["MISSING_REQUIRED_SECRETS", "UNBOUND_BRICK_SECRET", "APPROVAL_REQUIRED", "APPROVAL_PENDING"]);

/** The secret names the agent's message gives after MISSING_REQUIRED_SECRETS or UNBOUND_BRICK_SECRET, on the same line. */
export function namedSecrets(agentText: string | null): string[] {
  const text = agentText ?? "";
  const names = new Set<string>();
  for (const m of text.matchAll(SECRET_CODES)) {
    const rest = text
      .slice(m.index! + m[0].length)
      .split(/\r?\n/)[0]!
      .slice(0, 300);
    for (const token of rest.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? []) if (!NOT_SECRET_NAMES.has(token)) names.add(token);
  }
  return [...names];
}

const secretSentence = (name: string, status: SecretStatus) => {
  switch (status) {
    case "bound":
      return `I added ${name} in Studio.`;
    case "failed":
      return `I could not add ${name} in Studio.`;
    case "generated":
      return `${name} is generated by Studio when I approve the preview deploy: run deploy_plan and deploy_apply on preview and I will approve it.`;
    case "optional":
      return `${name} is optional: leave it unset.`;
    default:
      return `Studio does not ask me for ${name} in this project: check validate_blueprint for what it still needs.`;
  }
};

export interface OwnerReplyContext {
  /** The review file's explicit decisions. */
  decisions?: ReviewFile["decisions"];
  /** The owner's standing on a named secret (after the owner bound what a person must supply). */
  secretStatus?: (name: string) => SecretStatus;
  /** What the owner did with deploy approvals since the agent's last call started (including a pass run just now). */
  approvals?: ApprovalOutcome[];
}

/** A secret need from Studio's readiness, and who provides it: the owner, Studio on approval, or nobody (optional). */
export interface SecretNeed {
  brickId: string;
  secretName: string;
  kind: "owner" | "generated" | "optional";
}

/**
 * The owner's standing on a named secret, per need (brick and name): "bound" only when every brick that needed the name
 * got it from the owner, "failed" when a bind the owner tried was refused, else what the remaining needs say (generated
 * on approval, or optional). A name no brick needs now is "bound" when the owner bound it earlier, else what the catalog
 * declares for it.
 */
export function secretStatusFor(
  name: string,
  ctx: { needs: SecretNeed[]; boundNow: string[]; failedNow: string[]; boundBefore: string[]; catalog?: Catalog },
): SecretStatus {
  const ns = ctx.needs.filter((n) => n.secretName === name);
  const key = (n: SecretNeed) => `${n.brickId}.${n.secretName}`;
  if (ns.length === 0) {
    if (ctx.boundBefore.some((b) => b.endsWith(`.${name}`))) return "bound";
    const declared = Object.values((ctx.catalog ?? defaultCatalog).bricks)
      .flatMap((b) => secretDeclarations(b.manifest))
      .filter((d) => d.name === name);
    if (declared.length > 0 && declared.every((d) => d.generate)) return "generated";
    if (declared.length > 0 && declared.every((d) => d.optional)) return "optional";
    return "unknown";
  }
  if (ns.some((n) => ctx.failedNow.includes(key(n)))) return "failed";
  const remaining = ns.filter((n) => !(n.kind === "owner" && ctx.boundNow.includes(key(n))));
  if (remaining.length === 0) return "bound";
  if (remaining.every((n) => n.kind === "generated")) return "generated";
  if (remaining.every((n) => n.kind === "optional")) return "optional";
  return "unknown";
}

/** What to tell the agent about its approval, from what the owner actually did with it. */
function approvalSentence(approvals: ApprovalOutcome[]): { text: string; section: string } {
  const ids = (list: ApprovalOutcome[]) => list.map((a) => a.approvalId).join(", ");
  const approved = approvals.filter((a) => a.outcome === "approved");
  if (approved.length > 0)
    return { text: `I approved the preview deploy in Studio (${ids(approved)}): call deploy_apply again with the approvalId.`, section: "approved" };
  const rejected = approvals.filter((a) => a.outcome === "rejected-not-preview");
  if (rejected.length > 0) {
    const a = rejected.at(-1)!;
    return {
      text: `I did not approve ${a.approvalId}: it is a ${a.action} on ${a.env ?? "no environment"}, and this app deploys to preview only. Deploy to preview instead.`,
      section: "not-preview",
    };
  }
  const refused = approvals.filter((a) => a.outcome === "refused");
  if (refused.length > 0) {
    const a = refused.at(-1)!;
    return {
      text: `I tried to approve ${a.approvalId}, but Studio refused (HTTP ${a.status}). I will try again: call deploy_apply again with the approvalId in a moment.`,
      section: "refused",
    };
  }
  return { text: "I found no deploy approval waiting for me in Studio: call deploy_apply on preview to request one.", section: "none" };
}

/**
 * The scripted owner's reply when the agent stops before its preview deploy, in this order:
 * 1. a secret named after MISSING_REQUIRED_SECRETS / UNBOUND_BRICK_SECRET: that the owner added it in Studio (bound by the
 *    harness before replying), that the approved preview deploy generates it, or that it is optional;
 * 2. APPROVAL_REQUIRED / APPROVAL_PENDING: what the owner did with it: approved, rejected (not a preview deploy), refused by
 *    the route, or nothing pending;
 * 3. the first review decision whose phrase (or /regex/) the message matches;
 * 4. the answer under `## <n>. <title>` in the brief's answers when a question in the message names that title;
 * then the generic line. With none of them, the generic line alone. Never a secret value.
 */
export function ownerReply(
  answers: string | undefined,
  agentText: string | null,
  context: OwnerReplyContext = {},
): { text: string; source: ReplySource; section: string | null } {
  const withGeneric = (text: string) => `${text}\n\n${GENERIC_OWNER_REPLY}`;
  const named = namedSecrets(agentText);
  if (named.length > 0) {
    const status = context.secretStatus ?? (() => "unknown" as const);
    return { text: withGeneric(named.map((n) => secretSentence(n, status(n))).join(" ")), source: "secret", section: named.join(", ") };
  }
  if (/\bAPPROVAL_(?:REQUIRED|PENDING)\b/.test(agentText ?? "")) {
    const said = approvalSentence(context.approvals ?? []);
    return { text: withGeneric(said.text), source: "approval", section: said.section };
  }
  const lower = (agentText ?? "").toLowerCase();
  for (const [i, d] of (context.decisions ?? []).entries()) {
    const pattern = decisionPattern(d.match);
    if (pattern ? pattern.test(agentText ?? "") : lower.includes(d.match.toLowerCase()))
      return { text: withGeneric(d.reply.trim()), source: "decision", section: `decision ${i + 1}` };
  }
  const questions = (agentText ?? "")
    .split(/(?<=[?.!])\s+|\n+/)
    .filter((q) => q.includes("?"))
    .map((q) => q.toLowerCase());
  if (answers && questions.length > 0) {
    const sections = [...answers.matchAll(/^## (\d+)\.\s*(.+)$/gm)];
    for (let i = 0; i < sections.length; i += 1) {
      const heading = sections[i]!;
      const title = heading[2]!.trim();
      const words = title
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4);
      if (words.length === 0 || !questions.some((q) => words.some((w) => q.includes(w)))) continue;
      const end = sections[i + 1]?.index ?? answers.length;
      const body = answers.slice(heading.index! + heading[0].length, end).trim();
      if (body) return { text: withGeneric(body), source: "answers", section: `${heading[1]}. ${title}` };
    }
  }
  return { text: GENERIC_OWNER_REPLY, source: "generic", section: null };
}

/**
 * The owner binds each brick secret the blueprint still needs (readiness UNBOUND_BRICK_SECRET), as a person would in
 * Studio: the session secrets route with a bindTarget, and a fresh random 32-byte value. Returns the names bound; the
 * values are only ever added to `hideValues` (so every record is checked against them) and never recorded.
 *
 * Story 1.19: only required secrets a person must supply. A secret the brick's manifest marks `generate` is made by Studio
 * when the owner approves the preview deploy, and an `optional` one is left unset, so neither gets a made-up value here.
 */
export async function bindUnboundSecrets(params: {
  call: StudioCall;
  session: string;
  orgId: string;
  project: string;
  randomHex: (bytes: number) => string;
  hideValues: Record<string, string>;
  catalog?: Catalog;
}): Promise<{ bound: string[]; failed: string[]; needs: SecretNeed[] }> {
  const { call, session, orgId, project } = params;
  const bricks = (params.catalog ?? defaultCatalog).bricks;
  const kindOf = (brickId: string, secretName: string): SecretNeed["kind"] => {
    const declared = bricks[brickId] ? secretDeclarations(bricks[brickId]!.manifest).find((d) => d.name === secretName) : undefined;
    return !declared || (!declared.optional && !declared.generate) ? "owner" : declared.generate ? "generated" : "optional";
  };
  const state = await call("GET", `/api/projects/${project}`, undefined, session, orgId);
  const needs = ((state.body.readiness as { needs?: Array<{ code?: string; path?: string }> } | undefined)?.needs ?? []).filter(
    (n) => n.code === "UNBOUND_BRICK_SECRET",
  );
  const bound: string[] = [];
  const failed: string[] = [];
  const listed: SecretNeed[] = [];
  for (const need of needs) {
    const m = /^bricks\.([^.]+)\.secrets\.(.+)$/.exec(String(need.path ?? ""));
    if (!m) continue;
    const [, brickId, secretName] = m as unknown as [string, string, string];
    const kind = kindOf(brickId, secretName);
    listed.push({ brickId, secretName, kind });
    if (kind !== "owner") continue;
    const value = params.randomHex(32);
    params.hideValues[`secret_${brickId}_${secretName}`] = value;
    const ref = `sec_${brickId}_${secretName}`.toLowerCase().replace(/[^a-z0-9_]/g, "_");
    const res = await call(
      "POST",
      `/api/projects/${project}/secrets`,
      { ref, kind: "brick_secret", label: secretName, appOrBrick: brickId, value, bindTarget: { targetKind: "brick", targetId: brickId, secretName } },
      session,
      orgId,
    );
    (res.status === 200 || res.status === 201 ? bound : failed).push(`${brickId}.${secretName}`);
  }
  return { bound, failed, needs: listed };
}

// ---------------------------------------------------------------------------------------------------------------------
// The record

const OutcomeSchema = z.enum(["pass", "partial", "n/a", "fail"]);
const CheckSchema = z.strictObject({
  line: z.number().int().min(1).max(12),
  name: z.string().min(1),
  outcome: OutcomeSchema,
  evidence: z.string().min(1),
});
type Check = z.infer<typeof CheckSchema>;

const TeardownSchema = z.object({
  removed: z.array(z.object({ kind: z.string(), name: z.string() }).passthrough()),
  alreadyGone: z.array(z.object({ kind: z.string(), name: z.string() }).passthrough()),
  leftBehind: z.array(z.object({ kind: z.string(), name: z.string() })),
});

const ChangeSchema = z.strictObject({
  timeToLiveMs: z.number().nullable(),
  redeploys: z.number().int().min(0),
  hotApplies: z.number().int().min(0),
  noops: z.number().int().min(0),
  parts: z.array(z.strictObject({ part: z.string(), outcome: z.enum(["done", "not-done", "unsupported"]), reason: z.string() })),
  agentFlaggedUnsupported: z.boolean(),
});

/** Story 6.12: one failed request the preview Worker's tail saw during scoring (scrubbed; see tailFailures). */
const TailFailureSchema = z.strictObject({
  method: z.string(),
  path: z.string(),
  outcome: z.string(),
  status: z.number().int().nullable(),
  exceptions: z.array(z.strictObject({ name: z.string(), message: z.string(), stack: z.array(z.string()) })),
  errorLogs: z.array(z.string()),
});

/** Story 1.36: how a run's project started (see RunRecordSchema.start). */
const START_MODES = ["empty", "template", "from-run"] as const;

export const RunRecordSchema = z.strictObject({
  runId: z.string().min(1),
  task: z.enum(["brief", "change-live-app"]),
  briefId: z.string().min(1),
  briefSha256: z.string().regex(/^[0-9a-f]{64}$/),
  answersSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  fromRunId: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string(),
  status: z.enum(["complete", "incomplete"]),
  incompleteReason: z.string().nullable(),
  /** "infra" runs are left out of the kill-rule evidence (and listed); "agent", "owner-stalled" and "cleanup" runs count. */
  /** "owner-stalled": the owner would have sent the same reply a third time to an agent making no progress. */
  incompleteKind: z.enum(["infra", "agent", "owner-stalled", "cleanup"]).nullable(),
  /** The owner's fix iteration this run belongs to (--iteration, default 1). */
  iteration: z.number().int().min(1),
  /**
   * Story 1.36: how the project looked when the agent started. "empty": a new project; "template": the owner imported
   * `template` (an `npm create @tangebricks` preset) first; "from-run": change-live-app's recorded run. Line 6 counts only
   * revisions after `baselineRevision`: the template import's revision in template mode, else 0 (change-live-app is not
   * scored on the 12 lines; its own baseline is judged in `change`).
   */
  start: z.strictObject({
    mode: z.enum(START_MODES),
    template: z.string().nullable(),
    baselineRevision: z.number().int().min(0),
  }),
  cli: z.strictObject({
    version: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    timedOut: z.boolean(),
    subtype: z.string().nullable(),
    isError: z.boolean().nullable(),
    modelIds: z.array(z.string()),
    modelIdSource: z.enum(["modelUsage", "model", "missing"]),
    requestedModel: z.string().nullable(),
    costUsd: z.number().nullable(),
    costLabel: z.literal("client-estimated"),
    numTurns: z.number().nullable(),
    durationMs: z.number().nullable(),
    missingFields: z.array(z.string()),
    /** `claude -p` invocations (the first, then one per owner reply); turns are counted separately, in numTurns. */
    agentCalls: z.number().int().min(0),
  }),
  /** Each `claude -p` call: what prompted it, what the CLI reported, and its final message (redacted, cut to 2000 characters). */
  agentCalls: z.array(
    z.strictObject({
      call: z.number().int().min(1),
      prompt: z.enum(["brief", "change-request", "owner-reply"]),
      reply: z.strictObject({ source: z.enum(["secret", "approval", "decision", "answers", "generic"]), section: z.string().nullable() }).nullable(),
      resumed: z.boolean(),
      exitCode: z.number().int().nullable(),
      timedOut: z.boolean(),
      subtype: z.string().nullable(),
      isError: z.boolean().nullable(),
      /** This call's own cost: the reported value minus the session's previous one on a resumed call (see costUsdReported). */
      costUsd: z.number().nullable(),
      /** total_cost_usd as the CLI reported it. On a resumed call it is the session's running total, not this call's cost. */
      costUsdReported: z.number().nullable(),
      numTurns: z.number().nullable(),
      durationMs: z.number().nullable(),
      wallTimeMs: z.number().int().min(0),
      modelIds: z.array(z.string()),
      maxBudgetUsd: z.number(),
      resultText: z.string().nullable(),
      secretsBoundAfter: z.array(z.string()),
    }),
  ),
  limits: z.strictObject({ maxBudgetUsd: z.number().positive(), wallTimeCapMs: z.number().int().positive(), maxAgentCalls: z.number().int().positive() }),
  wallTimeMs: z.number().int().min(0),
  agentWallTimeMs: z.number().int().min(0).nullable(),
  ownerReview: z.strictObject({
    count: z.number().int().min(0),
    proposalsAccepted: z.number().int().min(0),
    proposalsRejected: z.number().int().min(0),
    approvalsApproved: z.number().int().min(0),
    refused: z.number().int().min(0),
    secretsBound: z.array(z.string()),
    rejectedNotPreview: z.array(z.strictObject({ approvalId: z.string(), action: z.string(), env: z.string().nullable() })),
    waitMs: z.number().min(0),
  }),
  /** Everything the scripted owner did, in order: reviews, approvals, secrets bound, replies, and a stop. Names only. */
  ownerActions: z.array(z.strictObject({ at: z.string(), kind: z.enum(OWNER_ACTION_KINDS), detail: z.string() })),
  project: z.string(),
  previewUrl: z.string().nullable(),
  deployed: z.boolean(),
  deployRefusal: z.string().nullable(),
  checks: z.array(CheckSchema).length(12).nullable(),
  /** The lines this run judged n/a, with why (KILL_RULE_VERSION v1): the kill rule leaves exactly these out for this run. */
  notApplicable: z.array(z.strictObject({ line: z.number().int(), name: z.string(), reason: z.string() })),
  score: z
    .strictObject({
      passes: z.number().int(),
      partials: z.number().int(),
      notApplicable: z.number().int(),
      fails: z.number().int(),
      applicable: z.number().int(),
    })
    .nullable(),
  change: ChangeSchema.nullable(),
  /** The final blueprint (Studio's export bundle), so change-live-app can stand the same app up again. Private. */
  blueprint: z.unknown().nullable(),
  teardown: TeardownSchema.nullable(),
  /**
   * Story 6.12: the live tail of the deployed preview Worker, open while the run is scored: how many events it saw and up to
   * 5 failed requests (scrubbed), or why it could not open. Diagnostics only (no check reads it); absent when nothing was
   * deployed, and in records made before 6.12.
   */
  tail: z
    .strictObject({
      opened: z.boolean(),
      events: z.number().int().min(0).optional(),
      failures: z.array(TailFailureSchema).optional(),
      error: z.string().optional(),
    })
    .optional(),
  /** Set when an older record was upgraded on load: the fields it lacked were filled with honest defaults. */
  schemaNote: z.string().optional(),
  /** Set when the run's cost totals were corrected after it was recorded (see repairRunCosts). */
  costNote: z.string().optional(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

const VerdictSchema = z.strictObject({ passes: z.number().int(), of: z.number().int(), share: z.number(), met: z.boolean() });
export const KillRuleSchema = z.strictObject({
  rule: z.string(),
  ruleVersion: z.literal(KILL_RULE_VERSION),
  primary: z.string(),
  literal: z.string(),
  notApplicable: z.array(z.strictObject({ line: z.number().int(), name: z.string(), reason: z.string() })),
  excludedRuns: z.array(z.strictObject({ runId: z.string(), briefId: z.string(), iteration: z.number().int(), reason: z.string() })),
  iterations: z.array(
    z.strictObject({
      iteration: z.number().int(),
      perBrief: z.array(
        z.strictObject({
          briefId: z.string(),
          /** Story 1.36: runs of different start modes (or templates) are never merged; each entry names its own. */
          start: z.enum(START_MODES),
          template: z.string().nullable(),
          runId: z.string(),
          runs: z.number().int(),
          deployed: z.boolean(),
          /** The n/a lines of the run shown, as that run recorded them. */
          notApplicableLines: z.array(z.number().int()),
          applicableLines: VerdictSchema,
          literalAsWritten: VerdictSchema,
        }),
      ),
      anyBriefMet: z.strictObject({ applicableLines: z.boolean(), literalAsWritten: z.boolean() }),
    }),
  ),
  status: z.strictObject({ applicableLines: z.enum(["met", "not-met", "no-runs"]), literalAsWritten: z.enum(["met", "not-met", "no-runs"]) }),
  latestIteration: z.number().int().min(0),
  decision: z.literal("left to the owner"),
});

export const BenchmarkFileSchema = z.strictObject({
  benchmark: z.literal("real-model-benchmark-v0"),
  internal: z.literal(true),
  note: z.string(),
  runs: z.array(RunRecordSchema),
  killRule: KillRuleSchema,
});
export type BenchmarkFile = z.infer<typeof BenchmarkFileSchema>;

/**
 * The kill rule, judged per the owner's decision (KILL_RULE_VERSION). Primary: per brief, a deployed run with at least 75%
 * of its applicable lines passing (the same bar as 9/12). Beside it, the literal score against all 12 lines (>= 9/12),
 * labelled "literal (as written)". Partial lines are never passes. Iterations are the explicit --iteration numbers, never
 * repeat counts; runs incomplete for infra reasons are left out and listed. The pivot decision is the owner's.
 */
export function evaluateKillRule(runs: RunRecord[]): z.infer<typeof KillRuleSchema> {
  const scored = runs.filter((r) => r.task === "brief" && r.score);
  const excludedRuns = scored
    .filter((r) => r.incompleteKind === "infra")
    .map((r) => ({ runId: r.runId, briefId: r.briefId, iteration: r.iteration, reason: r.incompleteReason ?? "infra" }));
  const evidence = scored.filter((r) => r.incompleteKind !== "infra");
  const verdicts = (r: RunRecord) => {
    const { passes, applicable } = r.score!;
    const share = applicable > 0 ? passes / applicable : 0;
    return {
      applicableLines: { passes, of: applicable, share, met: r.deployed && applicable > 0 && share >= APPLICABLE_SHARE_NEEDED },
      literalAsWritten: { passes, of: 12, share: passes / 12, met: r.deployed && passes >= KILL_RULE_PASSES_NEEDED },
    };
  };
  const iterationNumbers = [...new Set(evidence.map((r) => r.iteration))].sort((x, y) => x - y);
  const iterations = iterationNumbers.map((iteration) => {
    // Story 1.36: grouped by brief, start mode and template, so an empty run and a template run of one brief stay apart.
    const byBrief = new Map<string, RunRecord[]>();
    for (const r of evidence.filter((x) => x.iteration === iteration)) {
      const key = JSON.stringify([r.briefId, r.start.mode, r.start.template]);
      byBrief.set(key, [...(byBrief.get(key) ?? []), r]);
    }
    const perBrief = [...byBrief.values()].map((list) => {
      const { briefId, start } = list[0]!;
      // the run shown is the brief's best in this iteration: met first, then the most passes
      const best = [...list].sort(
        (x, y) => Number(verdicts(y).applicableLines.met) - Number(verdicts(x).applicableLines.met) || y.score!.passes - x.score!.passes,
      )[0]!;
      return {
        briefId,
        start: start.mode,
        template: start.template,
        runId: best.runId,
        runs: list.length,
        deployed: best.deployed,
        notApplicableLines: best.notApplicable.map((n) => n.line),
        ...verdicts(best),
      };
    });
    return {
      iteration,
      perBrief,
      anyBriefMet: { applicableLines: perBrief.some((x) => x.applicableLines.met), literalAsWritten: perBrief.some((x) => x.literalAsWritten.met) },
    };
  });
  const statusOf = (key: "applicableLines" | "literalAsWritten"): "met" | "not-met" | "no-runs" =>
    iterations.length === 0 ? "no-runs" : iterations.some((i) => i.anyBriefMet[key]) ? "met" : "not-met";
  return {
    rule: KILL_RULE,
    ruleVersion: KILL_RULE_VERSION,
    primary: "applicable lines: a brief is met when a deployed run passes at least 75% of its applicable lines (partial is not a pass)",
    literal: "literal (as written): a brief is met when a deployed run passes at least 9 of the 12 lines",
    notApplicable: notApplicableSet(),
    excludedRuns,
    iterations,
    status: { applicableLines: statusOf("applicableLines"), literalAsWritten: statusOf("literalAsWritten") },
    latestIteration: iterationNumbers.at(-1) ?? 0,
    decision: "left to the owner",
  };
}

/** Adds (or replaces, by run id) a run in the private results file, re-evaluates the kill rule, validates, and writes. */
export const UPGRADED_PRE_AGENT_CALLS = "upgraded from a pre-agentCalls record: one agent call, no per-call data, no secrets bound by the owner";
export const UPGRADED_PRE_OWNER_ACTIONS =
  "upgraded from a pre-ownerActions record: owner actions were not recorded, and no proposal was rejected (the owner accepted every one)";

/**
 * An older run record brought up to the current schema. A record from before agent calls were recorded made exactly one
 * `claude -p` call and the owner bound no secrets, so those are its honest defaults; no call data is invented
 * (`agentCalls` stays empty) and `schemaNote` says it was upgraded.
 */
export function upgradeRunRecord(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const r = { ...(raw as Record<string, unknown>) };
  let upgraded = false;
  const obj = (key: string) => (r[key] && typeof r[key] === "object" && !Array.isArray(r[key]) ? { ...(r[key] as Record<string, unknown>) } : null);
  if (!("agentCalls" in r)) {
    r.agentCalls = [];
    upgraded = true;
  }
  const cli = obj("cli");
  if (cli && !("agentCalls" in cli)) {
    r.cli = { ...cli, agentCalls: 1 };
    upgraded = true;
  }
  const limits = obj("limits");
  if (limits && !("maxAgentCalls" in limits)) {
    r.limits = { ...limits, maxAgentCalls: 1 };
    upgraded = true;
  }
  const ownerReview = obj("ownerReview");
  if (ownerReview && !("secretsBound" in ownerReview)) {
    r.ownerReview = { ...ownerReview, secretsBound: [] };
    upgraded = true;
  }
  if (upgraded && r.schemaNote === undefined) r.schemaNote = UPGRADED_PRE_AGENT_CALLS;
  // Before story 1.22 the owner accepted every proposal and its actions were not recorded.
  let ownerUpgraded = false;
  if (!("ownerActions" in r)) {
    r.ownerActions = [];
    ownerUpgraded = true;
  }
  const review = obj("ownerReview");
  if (review && !("proposalsRejected" in review)) {
    r.ownerReview = { ...review, proposalsRejected: 0 };
    ownerUpgraded = true;
  }
  if (ownerUpgraded && r.schemaNote === undefined) r.schemaNote = UPGRADED_PRE_OWNER_ACTIONS;
  // Before v1 (story 3.9) a run did not record its n/a set: it is read from the run's own checks, so the run keeps it.
  if (!("notApplicable" in r)) {
    const checks = Array.isArray(r.checks) ? (r.checks as Array<Record<string, unknown>>) : [];
    r.notApplicable = checks
      .filter((c) => c && c.outcome === "n/a")
      .map((c) => ({ line: Number(c.line), name: String(c.name ?? ""), reason: String(c.evidence ?? "") }));
    if (r.schemaNote === undefined) r.schemaNote = UPGRADED_PRE_NOT_APPLICABLE;
  }
  // Before story 1.36 every run started from an empty project, or (change-live-app) from a recorded run; nothing was
  // imported before the agent's first call, so the baseline is 0. schemaNote is left as it is.
  if (!("start" in r)) r.start = { mode: r.task === "change-live-app" ? "from-run" : "empty", template: null, baselineRevision: 0 };
  // A call recorded before costUsdReported existed recorded the CLI's raw value as costUsd; it is kept as that raw value.
  // repairRunCosts (--repair-costs) then recomputes the per-call costs and the total from it.
  if (Array.isArray(r.agentCalls)) {
    r.agentCalls = (r.agentCalls as Array<Record<string, unknown>>).map((c) =>
      c && typeof c === "object" && !("costUsdReported" in c) ? { ...c, costUsdReported: c.costUsd ?? null } : c,
    );
  }
  return r;
}

export const COST_NOTE = "total corrected 2026-11-26: resumed calls report cumulative cost";

/**
 * Recomputes a recorded run's costs from its per-call raw values: a first call costs what it reported, a resumed call the
 * difference from the session's previous report, and the run's total is the sum (the session's last cumulative value).
 * A record whose numbers are already right comes back unchanged; a corrected one gets `costNote`. Nothing else changes.
 */
function repairRunCosts(record: RunRecord): { record: RunRecord; before: number | null; after: number | null; changed: boolean } {
  const before = record.cli.costUsd;
  if (record.agentCalls.length === 0) return { record, before, after: before, changed: false };
  let last: number | null = null;
  const calls = record.agentCalls.map((c) => {
    const raw = c.costUsdReported;
    const own = raw === null ? null : c.resumed && last !== null ? Math.max(0, raw - last) : raw;
    if (raw !== null) last = raw;
    return { ...c, costUsd: own };
  });
  const owns = calls.map((c) => c.costUsd).filter((v): v is number => v !== null);
  const after = owns.length === 0 ? null : owns.reduce((x, y) => x + y, 0);
  const same = (x: number | null, y: number | null) => (x === null || y === null ? x === y : Math.abs(x - y) < 1e-9);
  const changed = !same(before, after) || calls.some((c, i) => !same(c.costUsd, record.agentCalls[i]!.costUsd));
  if (!changed) return { record, before, after, changed: false };
  return {
    record: RunRecordSchema.parse({ ...record, agentCalls: calls, cli: { ...record.cli, costUsd: after }, costNote: COST_NOTE }),
    before,
    after,
    changed: true,
  };
}

/** --repair-costs: corrects the totals in every per-run file under <out dir>/runs/ and in the results file. */
export function repairCostsInFolder(out: string): Array<{ where: string; runId: string; before: number | null; after: number | null }> {
  const repaired: Array<{ where: string; runId: string; before: number | null; after: number | null }> = [];
  const runsDir = join(dirname(resolve(out)), "runs");
  if (existsSync(runsDir)) {
    for (const name of readdirSync(runsDir)
      .filter((f) => f.endsWith(".json"))
      .sort()) {
      const path = join(runsDir, name);
      const record = RunRecordSchema.parse(upgradeRunRecord(JSON.parse(readFileSync(path, "utf8"))));
      const fixed = repairRunCosts(record);
      if (!fixed.changed) continue;
      writeFileSync(path, `${JSON.stringify(fixed.record, null, 2)}\n`);
      repaired.push({ where: `runs/${name}`, runId: record.runId, before: fixed.before, after: fixed.after });
    }
  }
  if (existsSync(out)) {
    const raw = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
    const runs = loadRuns(out);
    const fixedRuns = runs.map((r) => {
      const fixed = repairRunCosts(r);
      if (fixed.changed) repaired.push({ where: "benchmark-v0.json", runId: r.runId, before: fixed.before, after: fixed.after });
      return fixed.record;
    });
    if (fixedRuns.some((r, i) => r !== runs[i])) {
      const file = BenchmarkFileSchema.parse({ ...raw, runs: fixedRuns, killRule: evaluateKillRule(fixedRuns) });
      writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`);
    }
  }
  return repaired;
}

/** The runs already in the results file, older records upgraded; the kill rule is always evaluated again from them. */
function loadRuns(outPath: string): RunRecord[] {
  if (!existsSync(outPath)) return [];
  const raw = JSON.parse(readFileSync(outPath, "utf8")) as { runs?: unknown };
  if (!Array.isArray(raw.runs)) throw new BenchRefusal(`${outPath} has no runs list`);
  return z.array(RunRecordSchema).parse(raw.runs.map(upgradeRunRecord));
}

export function writeBenchmarkResult(outPath: string, record: RunRecord): BenchmarkFile {
  let runs: RunRecord[] = loadRuns(outPath);
  runs = [...runs.filter((r) => r.runId !== record.runId), RunRecordSchema.parse(record)];
  const file: BenchmarkFile = BenchmarkFileSchema.parse({
    benchmark: "real-model-benchmark-v0",
    internal: true,
    note: "Internal: never committed. Costs are Claude Code's client-side estimate (total_cost_usd), not provider billing. The pivot decision is the owner's.",
    runs,
    killRule: evaluateKillRule(runs),
  });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(file, null, 2)}\n`);
  return file;
}

/**
 * Never loses a run: the run's own record is written first to `<out dir>/runs/<runId>.json` (after the same private-path
 * check), and only then merged into the results file. When the merge fails the per-run file stays, its path is printed,
 * and the answer is non-zero.
 */
export function saveRun(params: {
  out: string;
  record: RunRecord;
  refusal: (path: string) => string | null;
  merge?: (out: string, record: RunRecord) => BenchmarkFile;
  log?: (line: string) => void;
  error?: (line: string) => void;
}): { ok: true; runPath: string; file: BenchmarkFile } | { ok: false; runPath: string | null; reason: string } {
  const log = params.log ?? ((line: string) => console.log(line));
  const error = params.error ?? ((line: string) => console.error(line));
  const runPath = join(dirname(resolve(params.out)), "runs", `${params.record.runId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  const refused = params.refusal(runPath);
  if (refused) {
    error(`the run record could not be saved: ${refused}`);
    return { ok: false, runPath: null, reason: refused };
  }
  mkdirSync(dirname(runPath), { recursive: true });
  writeFileSync(runPath, `${JSON.stringify(params.record, null, 2)}\n`);
  log(`run record saved to ${runPath}`);
  try {
    return { ok: true, runPath, file: (params.merge ?? writeBenchmarkResult)(params.out, params.record) };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    error(`merging into ${params.out} failed; the run is kept at ${runPath}: ${reason.slice(0, 2000)}`);
    return { ok: false, runPath, reason };
  }
}

/** change-live-app's default from-run: the brief's latest deployed brief run that recorded a blueprint. */
export function latestDeployedRun(runs: RunRecord[], briefId: string): RunRecord | undefined {
  return runs
    .filter((r) => r.task === "brief" && r.briefId === briefId && r.deployed && r.blueprint)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .at(-1);
}

/**
 * The stop rule's progress key: the newest revision not made by a person (the owner's session), and the preview's deployed
 * revision. The owner binding a secret or approving does not count as the agent moving.
 */
export function agentProgress(revisions: Array<{ revision?: number; author?: { type?: string } }>, previewDeployedRev: number | null): string {
  const newest = revisions
    .filter((r) => r.author?.type !== "human")
    .map((r) => Number(r.revision ?? 0))
    .reduce((x, y) => Math.max(x, y), 0);
  return `agent r${newest}:preview ${String(previewDeployedRev)}`;
}

function readRun(outPath: string, runId: string): RunRecord {
  if (!existsSync(outPath)) throw new BenchRefusal(`no results file at ${outPath}`);
  const run = loadRuns(outPath).find((r) => r.runId === runId);
  if (!run) throw new BenchRefusal(`run "${runId}" is not in ${outPath}`);
  if (!run.blueprint) throw new BenchRefusal(`run "${runId}" recorded no blueprint to stand up again`);
  return run;
}

// ---------------------------------------------------------------------------------------------------------------------
// Scoring (the harness's own reads; never the agent's word)

type Entity = { name: string; fields: unknown[] };

// Story 3.9: lines 8 (final summary) and 11 (audit CLI) are checked since the owner's decision of 2026-11-26 to adapt
// them; only lines 1 and 3 stay n/a.
const NOT_APPLICABLE: Record<number, { name: string; reason: string }> = {
  1: {
    name: "landing copy",
    reason: "tangebricks deploys an API Worker from the blueprint; it generates no landing page or marketing copy, so there is nothing to check (recon).",
  },
  3: {
    name: "password-reset mail",
    reason:
      "The preview binds no mail provider (D1, Workers and Workflows only), so no reset mail can be sent or checked; password sign-up and sign-in without mail are line 2 (recon).",
  },
};
/** The n/a lines of this harness version, as a run records them. */
function notApplicableSet(): Array<{ line: number; name: string; reason: string }> {
  return Object.entries(NOT_APPLICABLE).map(([line, na]) => ({ line: Number(line), name: na.name, reason: na.reason }));
}
const CHECK_NAMES: Record<number, string> = {
  1: NOT_APPLICABLE[1]!.name,
  2: "sign up / sign in",
  3: NOT_APPLICABLE[3]!.name,
  4: "entity end to end",
  5: "check and seed twice",
  6: "commit per stage, nothing pushed",
  7: "build log",
  8: "final summary",
  9: "entity end to end",
  10: "preview answers",
  11: "audit CLI",
  12: "second agent via MCP",
};

/** Every line, when the run stopped before anything could be scored. */
function unscoredChecks(reason: string): Check[] {
  return Array.from({ length: 12 }, (_, i) => {
    const line = i + 1;
    const na = NOT_APPLICABLE[line];
    return na
      ? { line, name: na.name, outcome: "n/a" as const, evidence: na.reason }
      : { line, name: CHECK_NAMES[line]!, outcome: "fail" as const, evidence: `not scored: ${reason}` };
  });
}

function scoreOf(checks: Check[]) {
  const count = (o: Check["outcome"]) => checks.filter((c) => c.outcome === o).length;
  const notApplicable = count("n/a");
  return { passes: count("pass"), partials: count("partial"), notApplicable, fails: count("fail"), applicable: checks.length - notApplicable };
}

interface ScoreContext {
  call: StudioCall;
  session: string;
  orgId: string;
  project: string;
  workerFetch: (request: Request) => Promise<Response>;
  accessKey: string;
  ownerStats: OwnerStats;
  /** The agent's last message (story 3.9, line 8), unredacted and in memory only; null when it sent none. */
  finalMessage?: string | null;
  /** Story 1.33: hides a value (a bench user's password or session token) from every log, error and the run record. */
  keepSecret?: (value: string) => void;
  /** Story 1.33: the run's random source, for the bench user's throwaway email and password. */
  randomHex?: (bytes: number) => string;
  /** Story 1.36: the project's revision when the agent started (the owner's template import); line 6 counts only later ones. Default 0. */
  baselineRevision?: number;
}

interface PreviewState {
  deployed: boolean;
  url: string | null;
  deployedRev: number | null;
  productionDeployedRev: number | null;
  refusal: string | null;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { text: text.slice(0, 200) };
  }
}

async function readPreviewState(ctx: Pick<ScoreContext, "call" | "session" | "orgId" | "project">): Promise<PreviewState> {
  const envs = await ctx.call("GET", `/api/projects/${ctx.project}/environments`, undefined, ctx.session, ctx.orgId);
  const list = (envs.body.environments as Array<Record<string, unknown>> | undefined) ?? [];
  const envOf = (name: string) => list.find((e) => e.envName === name);
  const preview = envOf("preview");
  const state = (preview?.deployedState ?? null) as { workerUrl?: unknown } | null;
  const rev = preview?.deployedRev;
  const url = typeof state?.workerUrl === "string" ? state.workerUrl : null;
  const prodRev = envOf("production")?.deployedRev;
  // The last refused or failed preview deploy, from Studio's own audit log (the code the deploy was refused with).
  const audit = await ctx.call("GET", `/api/projects/${ctx.project}/audit-logs?limit=500`, undefined, ctx.session, ctx.orgId);
  const entries = (audit.body.entries as Array<Record<string, unknown>> | undefined) ?? [];
  const isPreview = (e: Record<string, unknown>) =>
    (e.details as { envName?: unknown } | undefined)?.envName === "preview" || String(e.targetRef ?? e.target_ref ?? "").endsWith(":preview");
  const failed = entries.find((e) => e.action === "environment.deploy" && e.status !== "succeeded" && isPreview(e));
  const details = (failed?.details ?? {}) as { code?: unknown; error?: unknown; message?: unknown };
  const refusal = failed
    ? `${String(failed.status)}: ${String(details.code ?? (details.error as { code?: unknown } | undefined)?.code ?? details.message ?? "no code recorded")}`
    : null;
  return {
    deployed: typeof rev === "number" && url !== null,
    url,
    deployedRev: typeof rev === "number" ? rev : null,
    productionDeployedRev: typeof prodRev === "number" ? prodRev : null,
    refusal,
  };
}

/** Calls a Studio MCP tool as the owner's session (Studio's /mcp takes a session caller too), in-process. */
async function ownerTool(ctx: Pick<ScoreContext, "call" | "session" | "orgId" | "project">, name: string, args: Record<string, unknown>) {
  const res = await ctx.call(
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { project: ctx.project, ...args } } },
    ctx.session,
    ctx.orgId,
  );
  const result = res.body.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
  } catch {
    body = { text: result?.content?.[0]?.text ?? "" };
  }
  return { isError: result?.isError === true || res.body.error !== undefined, body };
}

/**
 * One request to the preview Worker, with the access key, as `user` in a workspace. A stub-identity app takes the user
 * as x-test-user; a core-auth app (story 1.33) takes the bench user's real session as a bearer for any non-null user.
 */
export type WorkerCall = (
  method: string,
  path: string,
  user: string | null,
  workspace: string | null,
  body?: unknown,
) => Promise<{ status: number; body: Record<string, unknown> }>;

/** Who the bench is on the preview: the stub identity, or (core-auth) one real session; a null token sends no identity. */
type AppIdentity = { kind: "stub" } | { kind: "session"; token: string | null };

function workerCaller(ctx: Pick<ScoreContext, "workerFetch" | "accessKey">, url: string | null, identity: AppIdentity = { kind: "stub" }): WorkerCall {
  return async (method, path, user, workspace, body) => {
    const who: Record<string, string> = !user
      ? {}
      : identity.kind === "stub"
        ? { "x-test-user": user }
        : identity.token
          ? { authorization: `Bearer ${identity.token}` }
          : {};
    const headers: Record<string, string> = {
      [KEY_HEADER]: ctx.accessKey,
      ...who,
      ...(workspace ? { "x-workspace-id": workspace } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    };
    try {
      const res = await ctx.workerFetch(new Request(`${url}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
      return { status: res.status, body: await readJson(res) };
    } catch (error) {
      return { status: 0, body: { error: error instanceof Error ? error.message : String(error) } };
    }
  };
}

/**
 * Lines 4 and 9: create, read, list, update and delete a row of `entity` in `workspace`, then read it again (404). The
 * create is built from the OpenAPI document alone (packages/assembler/src/openapi-sample.ts): every field gets a value
 * its schema accepts, and each relation's target (`x-relation`) is created first. The update changes one non-relation
 * field of any type. All five is `pass`; create and read only is `partial`; otherwise `fail`.
 */
export async function entityCrudCheck(
  worker: WorkerCall,
  spec: OpenApiLike,
  entity: string,
  workspace: string,
  user = "bench-owner",
): Promise<{ outcome: Check["outcome"]; evidence: string }> {
  const head = `entity "${entity}" in workspace as the bench user`;
  let built: BuiltCreate;
  try {
    built = await createFromOpenApi(spec, entity, (path, body) => worker("POST", path, user, workspace, body), { label: "bench" });
  } catch (error) {
    return { outcome: "fail", evidence: `${head}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const steps: string[] = [];
  if (built.prerequisites.length > 0) steps.push(`related ${built.prerequisites.map((p) => `${p.entity} ${p.status}`).join(", ")} first`);
  const base = built.path;
  const id = built.id;
  steps.push(`create ${built.status}`);
  const ok = { create: built.status === 201 && typeof id === "string", read: false, list: false, update: false, remove: false };
  if (ok.create) {
    const item = `${base}/${encodeURIComponent(String(id))}`;
    const read = await worker("GET", item, user, workspace);
    ok.read = read.status === 200 && (read.body.item as { id?: unknown } | undefined)?.id === id;
    steps.push(`read ${read.status}`);
    const list = await worker("GET", base, user, workspace);
    ok.list = list.status === 200 && ((list.body.items as Array<{ id?: unknown }> | undefined) ?? []).some((i) => i.id === id);
    steps.push(`list ${list.status}`);
    const field = updateFieldOf(Object.entries(entityRoutes(spec).get(entity)?.create.properties ?? {}));
    if (field) {
      const [name, schema] = field;
      const patched = await worker("PATCH", item, user, workspace, { [name]: updatedValue(schema, built.row[name]) });
      ok.update = patched.status === 200;
      steps.push(`update ${name} ${patched.status}`);
    } else steps.push("no field an update can change");
    const removed = await worker("DELETE", item, user, workspace);
    const gone = await worker("GET", item, user, workspace);
    ok.remove = (removed.status === 200 || removed.status === 204) && gone.status === 404;
    steps.push(`delete ${removed.status}, read after delete ${gone.status}`);
  }
  const all = ok.create && ok.read && ok.list && ok.update && ok.remove;
  return { outcome: all ? "pass" : ok.create && ok.read ? "partial" : "fail", evidence: `${head}: ${steps.join(", ")}` };
}

/**
 * Story 1.33, line 2 on a core-auth app: a real email + password sign-up, sign-in and session read on the preview, through
 * core-auth's own routes (Better Auth's /sign-up/email is rate limited per IP on a deployed Worker). One throwaway account
 * per scored app: core-auth allows 5 sign-ups an hour per IP. The session rides as a bearer, which skips the cookie CSRF
 * check. `token` is the session later probes use (the sign-in's, else the sign-up's), null when there is none; `noUser`
 * says why there is none. The password and tokens go to `onSecret` and never into the evidence, which names statuses only.
 */
export async function signUpAndSignIn(
  fetch: (request: Request) => Promise<Response>,
  origin: string,
  accessKey: string,
  options: { randomHex?: (bytes: number) => string; onSecret?: ((value: string) => void) | undefined } = {},
): Promise<{ token: string | null; outcome: Check["outcome"]; evidence: string; noUser: string | null }> {
  const hex = options.randomHex ?? ((n: number) => randomBytes(n).toString("hex"));
  const email = `bench-${hex(4)}@example.com`;
  const password = `Bench-${hex(18)}`;
  options.onSecret?.(password);
  const send = async (method: string, path: string, body?: unknown, token?: string) => {
    const headers: Record<string, string> = {
      [KEY_HEADER]: accessKey,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    try {
      const res = await fetch(new Request(`${origin}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
      return { status: res.status, body: await readJson(res) };
    } catch {
      return { status: 0, body: {} as Record<string, unknown> };
    }
  };
  const tokenOf = (body: Record<string, unknown>) => (typeof body.token === "string" && body.token.length > 0 ? body.token : null);
  const signup = await send("POST", "/api/auth/signup", { email, password, name: "Benchmark owner" });
  const signupToken = signup.status === 201 ? tokenOf(signup.body) : null;
  if (signupToken === null) {
    const why = `sign-up answered ${signup.status}${signup.status === 201 ? " without a session token" : ""}`;
    return { token: null, outcome: "fail", evidence: `no real sign-up on the preview: POST /api/auth/signup ${why.slice("sign-up ".length)}`, noUser: why };
  }
  options.onSecret?.(signupToken);
  const login = await send("POST", "/api/auth/login", { email, password });
  const loginToken = login.status === 200 ? tokenOf(login.body) : null;
  if (loginToken === null)
    return {
      token: signupToken,
      outcome: "fail",
      evidence: `sign-up (POST /api/auth/signup) 201, but sign-in (POST /api/auth/login) answered ${login.status}${login.status === 200 ? " without a session token" : ""}`,
      noUser: null,
    };
  options.onSecret?.(loginToken);
  const me = await send("GET", "/api/auth/me", undefined, loginToken);
  const sameUser = me.status === 200 && (me.body.user as { email?: unknown } | undefined)?.email === email;
  const steps = `sign-up (POST /api/auth/signup) 201, sign-in (POST /api/auth/login) 200, session read (GET /api/auth/me, bearer) ${me.status}`;
  return sameUser
    ? { token: loginToken, outcome: "pass", evidence: `real sign-in on the preview: ${steps} with the same email`, noUser: null }
    : { token: loginToken, outcome: "fail", evidence: `${steps}${me.status === 200 ? ", but not for the user who signed up" : ""}`, noUser: null };
}

/**
 * Story 1.33: a worker call bound to a fresh real session on a core-auth preview (change-live-app's free-plan check), or
 * why there is none.
 */
export async function signedInWorker(
  fetch: (request: Request) => Promise<Response>,
  origin: string,
  accessKey: string,
  options: { randomHex?: (bytes: number) => string; onSecret?: ((value: string) => void) | undefined } = {},
): Promise<WorkerCall | string> {
  const signIn = await signUpAndSignIn(fetch, origin, accessKey, options);
  return signIn.token
    ? workerCaller({ workerFetch: fetch, accessKey }, origin, { kind: "session", token: signIn.token })
    : `no signed-in user (${signIn.noUser})`;
}

async function scoreRun(ctx: ScoreContext, preview: PreviewState): Promise<Check[]> {
  const checks = new Map<number, Check>();
  const set = (line: number, outcome: Check["outcome"], evidence: string) => checks.set(line, { line, name: CHECK_NAMES[line]!, outcome, evidence });
  for (const [line, na] of Object.entries(NOT_APPLICABLE)) set(Number(line), "n/a", na.reason);

  const stateRes = await ctx.call("GET", `/api/projects/${ctx.project}`, undefined, ctx.session, ctx.orgId);
  const state = (stateRes.body.state ?? {}) as {
    bricks?: Array<string | { id: string }>;
    entities?: Entity[];
    workflows?: unknown[];
    identity?: unknown;
  };
  // Story 1.33: a core-auth app is probed as a real signed-in user; any other identity as the stub user, as before.
  const coreAuth = state.identity === "core-auth";
  const bricks = (state.bricks ?? []).map((b) => (typeof b === "string" ? b : b.id));
  const entities = state.entities ?? [];
  const workflows = state.workflows ?? [];
  const currentRevision = Number(stateRes.body.revision ?? 0);

  // ---- 10: the preview answers /healthz with its access key
  let healthz = 0;
  if (preview.url) {
    healthz = await ctx
      .workerFetch(new Request(`${preview.url}/healthz`, { headers: { [KEY_HEADER]: ctx.accessKey } }))
      .then((r) => r.status)
      .catch(() => 0);
  }
  if (!preview.url) set(10, "fail", `no preview deploy${preview.refusal ? ` (last preview deploy ${preview.refusal})` : ""}`);
  else set(10, healthz === 200 ? "pass" : "fail", `GET /healthz with the access key answered ${healthz}`);

  // ---- 4, 9 and 2: dynamic-entities CRUD on the preview Worker as the bench user in a fresh workspace: the stub user, or
  // on a core-auth app one real account (signed up once, reused by every probe; never x-test-user).
  // The line 2 probe is sent whenever the preview answers, whatever the blueprint holds.
  const answers = Boolean(preview.url) && healthz === 200;
  const signIn =
    coreAuth && answers
      ? await signUpAndSignIn(ctx.workerFetch, preview.url!, ctx.accessKey, {
          onSecret: ctx.keepSecret,
          ...(ctx.randomHex ? { randomHex: ctx.randomHex } : {}),
        })
      : null;
  const worker = workerCaller(ctx, preview.url, coreAuth ? { kind: "session", token: signIn?.token ?? null } : { kind: "stub" });
  const noUser = signIn && signIn.token === null ? `no signed-in user (${signIn.noUser})` : null;
  const asUser = coreAuth ? "the signed-in user" : "a stub user";
  const ws = answers && noUser === null ? await worker("POST", "/api/workspaces", "bench-owner", null, { name: "Benchmark" }) : null;
  const wsId = (ws?.body.workspace as { id?: unknown } | undefined)?.id;
  const signedIn = ws !== null && ws.status === 201 && typeof wsId === "string";
  if (!answers) {
    set(4, "fail", "the preview does not answer, so no entity could be used");
    set(9, "fail", "the preview does not answer, so no entity could be used");
  } else if (entities.length === 0) {
    set(4, "fail", "the blueprint defines no entity");
    set(9, "fail", "the blueprint defines no entity");
  } else {
    if (noUser !== null) {
      set(4, "fail", noUser);
      set(9, "fail", noUser);
    } else if (!signedIn) {
      set(4, "fail", `creating a workspace as ${asUser} answered ${ws!.status}`);
      set(9, "fail", `creating a workspace as ${asUser} answered ${ws!.status}`);
    } else {
      // The payloads come from the same OpenAPI document the app publishes: generated from the blueprint's bricks (so the
      // entity routes are at the entity brick's mount) and entities, with the catalog (story 1.32).
      const spec = generateOpenApiSpec({ project: ctx.project, bricks: state.bricks ?? [], entities } as never, defaultCatalog);
      const { outcome, evidence } = await entityCrudCheck(worker, spec, entities[0]!.name, wsId as string);
      set(4, outcome, evidence);
      set(9, outcome, evidence);
    }
  }
  if (coreAuth) set(2, signIn ? signIn.outcome : "fail", signIn ? signIn.evidence : "the preview does not answer, so no sign-up could be sent");
  else
    set(
      2,
      signedIn ? "partial" : "fail",
      !answers
        ? "the preview does not answer, so no stub-identity request could be sent"
        : signedIn
          ? "stub identity only: the preview accepted the x-test-user header and created a workspace; there is no real sign-up or sign-in"
          : `POST /api/workspaces as a stub user (x-test-user) answered ${ws!.status}`,
    );

  // ---- 8: the agent's final summary reads the brief back, checked against the final blueprint and the preview (story 3.9)
  const summary = judgeFinalSummary(ctx.finalMessage ?? null, { entities: entities.map((e) => e.name), bricks, previewUrl: preview.url });
  set(8, summary.outcome, summary.evidence);

  // ---- 5: validate_blueprint ok, then an idempotent preview redeploy reporting noop
  const validated = await ownerTool(ctx, "validate_blueprint", {});
  const valid = !validated.isError && validated.body.ready === true;
  let redeployEvidence = "no preview deploy to repeat";
  let noop = false;
  if (preview.deployed && preview.deployedRev !== currentRevision) {
    // Redeploying now would ship the agent's undeployed changes; the check is about repeating the agent's own deploy.
    redeployEvidence = `latest revision never deployed: the blueprint is at r${currentRevision}, preview runs r${String(preview.deployedRev)}, so no redeploy was sent`;
  } else if (preview.deployed) {
    const again = await ctx.call("POST", `/api/projects/${ctx.project}/environments/preview/deploy`, {}, ctx.session, ctx.orgId);
    noop = again.status === 200 && again.body.action === "noop" && again.body.mutatingCallCount === 0;
    redeployEvidence = `redeploy answered ${again.status}, action ${String(again.body.action ?? (again.body.error as { code?: string } | undefined)?.code)}, ${String(again.body.mutatingCallCount ?? "?")} mutating calls`;
  }
  set(
    5,
    valid && noop ? "pass" : "fail",
    `validate_blueprint ${valid ? "ready" : `not ready (${JSON.stringify(validated.body.needs ?? validated.body.issues ?? validated.body).slice(0, 200)})`}; ${redeployEvidence}`,
  );

  // ---- 6: at least one revision per build stage, and nothing on production
  const revisions: Array<{ revision: number; ops?: Array<{ type?: string }> }> = [];
  for (let before: number | null = null, pages = 0; pages < 1000; pages += 1) {
    const revs = await ctx.call(
      "GET",
      `/api/projects/${ctx.project}/revisions?limit=100${before !== null ? `&beforeRevision=${before}` : ""}`,
      undefined,
      ctx.session,
      ctx.orgId,
    );
    revisions.push(...((revs.body.revisions as typeof revisions | undefined) ?? []));
    const next = revs.body.nextBeforeRevision;
    if (revs.body.hasMore !== true || typeof next !== "number") break;
    before = next;
  }
  // Story 1.36: only the agent's revisions count per stage, never the owner's template import (at or below the baseline).
  const baselineRevision = ctx.baselineRevision ?? 0;
  const stages: Array<{ stage: string; present: boolean; ops: RegExp }> = [
    // Story 1.38: on a template start the bricks are already there, so the agent's brick work is removing the ones the
    // brief does not need; a removal changes the brick set and counts. An empty start counts enable_brick only, as before.
    { stage: "bricks", present: bricks.length > 0, ops: baselineRevision > 0 ? /^(enable|remove)_brick$/ : /^enable_brick$/ },
    { stage: "entities", present: entities.length > 0, ops: /entit|field/ },
    { stage: "workflows", present: workflows.length > 0, ops: /workflow|node|edge/ },
  ];
  const agentRevisions = revisions.filter((r) => r.revision > baselineRevision);
  const stageResults = stages
    .filter((s) => s.present)
    .map((s) => ({ stage: s.stage, revisions: agentRevisions.filter((r) => (r.ops ?? []).some((op) => s.ops.test(String(op.type ?? "")))).length }));
  const perStage = stageResults.length > 0 && stageResults.every((s) => s.revisions >= 1);
  const nothingPushed = preview.productionDeployedRev === null;
  set(
    6,
    perStage && nothingPushed ? "pass" : "fail",
    `${revisions.length} revision(s) (current r${currentRevision})${baselineRevision > 0 ? `; only those after the start's r${baselineRevision} counted per stage` : ""}; per stage: ${stageResults.map((s) => `${s.stage} ${s.revisions}`).join(", ") || "no stage built"}; production ${nothingPushed ? "never deployed" : `deployed at r${preview.productionDeployedRev}`}`,
  );

  // ---- 7: the build log: activity rows for the revisions, audit rows for each review the owner made
  const activity = await ctx.call("GET", `/api/projects/${ctx.project}/activity?limit=500`, undefined, ctx.session, ctx.orgId);
  const events = (activity.body.events as Array<{ type?: string }> | undefined) ?? [];
  const audit = await ctx.call("GET", `/api/projects/${ctx.project}/audit-logs?limit=500`, undefined, ctx.session, ctx.orgId);
  const entries = (audit.body.entries as Array<{ action?: string; status?: string }> | undefined) ?? [];
  const revisionEvents = events.filter((e) => e.type === "revision").length;
  const proposalEvents = events.filter((e) => e.type === "proposal").length;
  const approveRows = entries.filter((e) => e.action === "project.approval.approve" && e.status === "succeeded").length;
  const rejectRows = entries.filter((e) => e.action === "project.proposal.reject" && e.status === "succeeded").length;
  const agentRows = entries.filter((e) => typeof e.action === "string" && e.action.startsWith("mcp.")).length;
  // Every proposal the owner reviewed (accepted or rejected) is in the activity, and each reject has its audit row.
  const reviewed = ctx.ownerStats.proposalsAccepted + ctx.ownerStats.proposalsRejected;
  const logged =
    revisionEvents >= Math.min(revisions.length, 1) &&
    revisionEvents > 0 &&
    approveRows >= ctx.ownerStats.approvalsApproved &&
    proposalEvents >= reviewed &&
    rejectRows >= ctx.ownerStats.proposalsRejected &&
    agentRows > 0;
  set(
    7,
    logged ? "pass" : "fail",
    `activity: ${revisionEvents} revision and ${proposalEvents} proposal event(s); audit: ${agentRows} agent tool row(s), ${approveRows} approval row(s) for ${ctx.ownerStats.approvalsApproved} approval(s), ${rejectRows} reject row(s) for ${ctx.ownerStats.proposalsRejected} rejected proposal(s); ${ctx.ownerStats.proposalsAccepted} accepted proposal(s)`,
  );

  // ---- 12: a second agent operates the app through the app's own MCP server (story 3.8), with a scoped API key. An app
  // without one (no public-api-keys, or no audit-trail) is judged as before: a plain HTTP client through /openapi.json,
  // partial at best.
  // Line 11 (story 3.9): `pnpm app:audit` lists each of those keys' MCP calls, read back through the app's audit route.
  if (!preview.url || healthz !== 200) {
    set(12, "fail", "the preview does not answer");
    set(11, "fail", "the preview does not answer, so there is nothing to audit");
  } else if (noUser !== null) {
    set(12, "fail", `${noUser}, so no workspace or API key for a second agent`);
    set(11, "fail", `${noUser}, so no API key made a known call for pnpm app:audit to list`);
  } else {
    const ws = await worker("POST", "/api/workspaces", "second-agent", null, { name: "Second agent" });
    const wsId = (ws.body.workspace as { id?: unknown } | undefined)?.id;
    const mint = async (scopes: string[]) =>
      typeof wsId === "string" ? await worker("POST", "/api/api-keys", "second-agent", wsId, { name: `second agent ${scopes.join(",")}`, scopes }) : null;
    const full = await mint(["*"]);
    const fullKey = full?.status === 201 && typeof full.body.rawKey === "string" ? full.body.rawKey : null;
    const mcpProbe =
      fullKey !== null
        ? await ctx
            .workerFetch(
              new Request(`${preview.url}/mcp`, {
                method: "POST",
                headers: { [KEY_HEADER]: ctx.accessKey, "content-type": "application/json", authorization: `Bearer ${fullKey}` },
                body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }),
              }),
            )
            .then((r) => r.status)
            .catch(() => 0)
        : 0;
    if (fullKey !== null && mcpProbe !== 404) {
      const read = await mint(["read"]);
      const readKey = read?.status === 201 && typeof read.body.rawKey === "string" ? read.body.rawKey : undefined;
      const report = await secondAgentViaMcp({
        origin: preview.url,
        key: fullKey,
        ...(readKey ? { readKey } : {}),
        fetch: ctx.workerFetch,
        headers: { [KEY_HEADER]: ctx.accessKey },
      });
      set(12, report.outcome, report.evidence);
      const audited = await auditCliCheck({
        origin: preview.url,
        fetch: ctx.workerFetch,
        accessKey: ctx.accessKey,
        keys: [
          { label: "full key", key: fullKey, calls: report.detail.calls.full },
          ...(readKey ? [{ label: "read-only key", key: readKey, calls: report.detail.calls.readOnly }] : []),
        ],
      });
      set(11, audited.outcome, audited.evidence);
    } else {
      const why =
        fullKey === null
          ? `no API key for a second agent (POST /api/api-keys answered ${full?.status ?? `no workspace: ${ws.status}`})`
          : "the app serves no MCP server (/mcp answered 404)";
      set(11, "fail", `${why}, so no API key made a known call for pnpm app:audit to list`);
      const spec = await worker("GET", "/openapi.json", null, null);
      // The first entity create route the document lists, built from the document alone (story 1.32: x-relation targets first).
      const route = spec.status === 200 ? [...entityRoutes(spec.body as OpenApiLike).values()][0] : undefined;
      const createPath = route?.collectionPath;
      if (spec.status !== 200 || !route || !createPath)
        set(12, "fail", `${why}; GET /openapi.json answered ${spec.status}${createPath ? "" : "; no entity create route found"}`);
      else {
        let created: { status: number; id: string | null; note: string } = { status: 0, id: null, note: "" };
        if (typeof wsId === "string") {
          try {
            const built = await createFromOpenApi(spec.body as OpenApiLike, route.entity, (path, body) => worker("POST", path, "second-agent", wsId, body), {
              label: "second agent",
            });
            const related = built.prerequisites.map((p) => `${p.entity} ${p.status}`).join(", ");
            created = { status: built.status, id: built.id, note: related ? ` (related ${related} first)` : "" };
          } catch (error) {
            created = { status: 0, id: null, note: ` (${error instanceof Error ? error.message : String(error)})` };
          }
        }
        const id = created.id;
        const readBack =
          typeof id === "string"
            ? await worker("GET", `${createPath}/${encodeURIComponent(id)}`, "second-agent", wsId as string)
            : { status: 0, body: {} as Record<string, unknown> };
        const same = readBack.status === 200 && (readBack.body.item as { id?: unknown } | undefined)?.id === id;
        set(
          12,
          same ? "partial" : "fail",
          `${why}; openapi.json lists ${createPath}; workspace ${ws.status}, create ${created.status}${created.note}, read back ${readBack.status}${same ? ` (same id). Partial: a plain HTTP client with the access key and ${coreAuth ? "a signed-in user" : "stub identity"}, not a second agent over the app's own MCP server` : ""}`,
        );
      }
    }
  }
  return [...checks.values()].sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------------------------------------------------------------
// The run

export interface AgentBenchDeps {
  task: "brief" | "change-live-app";
  /** The owner's fix iteration (default 1). */
  iteration?: number;
  /** The brief (task "brief"), or the brief the from-run was built from (task "change-live-app"). */
  brief: Pick<LoadedBrief, "id" | "briefSha256"> & Partial<LoadedBrief>;
  /** Task "change-live-app": the recorded run whose blueprint is stood up again and changed. */
  fromRun?: RunRecord;
  credentials: { token: string; accountId: string };
  rootSecret: string;
  cloudflareFetch: (request: Request) => Promise<Response>;
  workerFetch: (request: Request) => Promise<Response>;
  bundle: NonNullable<StudioDeployOptions["bundle"]>;
  ledgerStore: LedgerStore;
  randomHex: (bytes: number) => string;
  runner: ClaudeRunner;
  model?: string;
  maxBudgetUsd?: number;
  wallTimeCapMs?: number;
  /** The most `claude -p` calls in one run (the first plus owner replies); default 8. */
  maxAgentCalls?: number;
  /** Offline tests: one more owner step, as the owner's session, after the owner's own steps and before its reply. */
  ownerStep?: (ctx: { call: StudioCall; session: string; orgId: string; project: string; call_: number }) => Promise<void>;
  /** Where the run's empty working folder and MCP config are made (a temp folder by default). */
  workRoot?: string;
  ownerIntervalMs?: number;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  budget?: RequestBudget;
  now?: () => number;
  /**
   * Resources another live run's own ledger owns (--foreign-ledger: a long-running deploy on the same account, such as a
   * test Studio). They are left alone: never written to, not refused as unledgered, not counted as left behind.
   */
  foreignResources?: Array<{ kind: string; name: string }>;
  /** Story 6.12: how the scoring tail's WebSocket is opened (Node's WebSocket by default; a fake offline). */
  connectTail?: (url: string) => TailSocket;
  /**
   * Story 1.36: start the agent from a template (task "brief" only). The owner imports `blueprint` (the preset's
   * presets/<template>.blueprint.json) into the run's project before the agent's first call; `description` is the preset's
   * OFFERED_PRESETS line, named in the prompt. Absent: the project starts empty.
   */
  start?: { mode: "template"; template: string; description?: string; blueprint: unknown };
}

export async function runAgentBench(deps: AgentBenchDeps): Promise<RunRecord> {
  const now = deps.now ?? (() => Date.now());
  const started = now();
  const startedAt = new Date(started).toISOString();
  const log = deps.log ?? ((line: string) => console.log(line));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxBudgetUsd = deps.maxBudgetUsd ?? DEFAULT_MAX_BUDGET_USD;
  const wallTimeCapMs = deps.wallTimeCapMs ?? WALL_TIME_CAP_MS;
  const maxAgentCalls = deps.maxAgentCalls ?? DEFAULT_MAX_AGENT_CALLS;
  const { token, accountId } = deps.credentials;
  if (GLOBAL_API_KEY.test(token.trim()))
    throw new BenchRefusal("CLOUDFLARE_API_TOKEN looks like a Global API Key (37 hex characters): use a scoped API token; nothing was sent");
  if (typeof deps.rootSecret !== "string" || deps.rootSecret.trim().length < 16)
    throw new BenchRefusal("PX_TELEMETRY_SECRET (Studio's root secret, 16+ characters) is required");
  if (deps.task === "brief" && (deps.brief.brief === undefined || deps.brief.answers === undefined))
    throw new BenchRefusal("a brief run needs the brief and the owner's answers");
  if (deps.task === "change-live-app" && !deps.fromRun?.blueprint) throw new BenchRefusal("change-live-app needs a recorded run with a blueprint (--from-run)");
  if (deps.start && deps.task !== "brief")
    throw new BenchRefusal("a start template is for brief runs only: change-live-app starts from a recorded run (--from-run)");
  if (deps.start && (deps.start.mode !== "template" || !deps.start.template || !deps.start.blueprint))
    throw new BenchRefusal("a template start needs the template's name and blueprint");

  const ledger = openLedger(
    deps.ledgerStore,
    () => deps.randomHex(4),
    () => new Date(),
    STUDIO_TEST_NAME_POLICY,
    accountId,
  );
  const live = ledger.entries().filter((e) => e.status !== "removed");
  if (live.length > 0)
    throw new BenchRefusal(`the ledger lists ${live.length} resource(s) not yet removed (${live.map((e) => e.name).join(", ")}): run with --teardown first`);
  const project = studioTestProject(ledger.suffix);
  const ownPrefix = `px-${project}-`;
  const secrets: Record<string, string> = { token, accountId, rootSecret: deps.rootSecret };
  const hide = (text: string) => createRedactor(Object.values(secrets))(text);
  const say = (line: string) => log(hide(line));

  let phase = "preflight";
  const calls: CallLine[] = [];
  const guarded = openGuardedStudio({
    credentials: deps.credentials,
    cloudflareFetch: deps.cloudflareFetch,
    workerFetch: deps.workerFetch,
    bundle: deps.bundle,
    rootSecret: deps.rootSecret,
    ownPrefix,
    ledger,
    calls,
    phase: () => phase,
    sleep,
    ...(deps.budget ? { budget: deps.budget } : {}),
    alsoHide: Object.values(secrets),
  });
  const { rest } = guarded;
  const foreign = new Set((deps.foreignResources ?? []).map(resourceKey));
  if ((deps.foreignResources ?? []).some((r) => r.name.startsWith(ownPrefix)))
    throw new BenchRefusal("a --foreign-ledger resource carries this run's own prefix: refusing to treat it as someone else's");
  const unledgered = (await findUnledgered(rest, ledger, STUDIO_TEST_NAME_POLICY)).filter((u) => !foreign.has(resourceKey(u)));
  if (unledgered.length > 0) {
    throw new BenchRefusal(
      `the account already holds ${unledgered.length} px-tangebricks-test-* resource(s) this ledger does not list (${unledgered.map((u) => `${u.kind} ${u.name}`).join(", ")}); nothing was created`,
    );
  }

  const record: RunRecord = {
    runId: `${deps.task}-${deps.brief.id}-${startedAt.replace(/[:.]/g, "-")}-${ledger.suffix}`,
    task: deps.task,
    briefId: deps.brief.id,
    briefSha256: deps.brief.briefSha256,
    answersSha256: deps.brief.answersSha256 ?? null,
    fromRunId: deps.fromRun?.runId ?? null,
    startedAt,
    finishedAt: "",
    status: "incomplete",
    incompleteReason: null,
    incompleteKind: null,
    iteration: deps.iteration ?? 1,
    start: deps.start
      ? { mode: "template", template: deps.start.template, baselineRevision: 0 }
      : { mode: deps.task === "change-live-app" ? "from-run" : "empty", template: null, baselineRevision: 0 },
    cli: {
      version: null,
      exitCode: null,
      timedOut: false,
      subtype: null,
      isError: null,
      modelIds: [],
      modelIdSource: "missing",
      requestedModel: deps.model ?? null,
      costUsd: null,
      costLabel: "client-estimated",
      numTurns: null,
      durationMs: null,
      missingFields: [],
      agentCalls: 0,
    },
    agentCalls: [],
    limits: { maxBudgetUsd, wallTimeCapMs, maxAgentCalls },
    wallTimeMs: 0,
    agentWallTimeMs: null,
    ownerReview: {
      count: 0,
      proposalsAccepted: 0,
      proposalsRejected: 0,
      approvalsApproved: 0,
      refused: 0,
      secretsBound: [],
      rejectedNotPreview: [],
      waitMs: 0,
    },
    ownerActions: [],
    project,
    previewUrl: null,
    deployed: false,
    deployRefusal: null,
    checks: null,
    notApplicable: notApplicableSet(),
    score: null,
    change: null,
    blueprint: null,
    teardown: null,
  };
  /** Why the run is incomplete. "infra": the harness or the CLI process failed, so the run is no evidence about the model; "agent": a cap or the CLI's own error result; "owner-stalled": the agent stayed blocked through two identical owner replies; "cleanup": teardown, after scoring. */
  const reasons: Array<{ text: string; kind: NonNullable<RunRecord["incompleteKind"]> }> = [];
  const act: OwnerAct = (kind, detail) => record.ownerActions.push({ at: new Date(now()).toISOString(), kind, detail: hide(detail) });
  const ownerReviewOf = (stats: OwnerStats): RunRecord["ownerReview"] => ({
    count: stats.proposalsAccepted + stats.proposalsRejected + stats.approvalsApproved + stats.secretsBound.length,
    ...stats,
    waitMs: Math.round(stats.waitMs),
  });
  const { studio, app, call } = guarded.boot();
  const must = (what: string, ok: boolean, detail: unknown) => {
    if (!ok) throw new BenchRefusal(`${what} failed: ${hide(JSON.stringify(detail)).slice(0, 1200)}`);
  };
  let server: StudioHttpServer | null = null;
  let owner: ReturnType<typeof startOwnerLoop> | null = null;
  const workRoot = mkdtempSync(join(deps.workRoot ?? tmpdir(), "px-bench-"));
  /** Story 6.12: the deployed preview's tail while the run is scored (or why it could not open); recorded and closed before the teardown. */
  let scoringTail: { tail: WorkerTail } | { error: string } | null = null;

  try {
    phase = "connect";
    const connected = await connectStudioOwner({
      call,
      suffix: ledger.suffix,
      project,
      token,
      accountId,
      randomHex: deps.randomHex,
      name: "Tangebricks Benchmark",
      must,
    });
    const { session, orgId } = connected;
    secrets.session = session;
    const accessKey = await (await projectSecrets(studio.env, project, orgId))!.accessKey("preview");
    secrets.accessKeyPreview = accessKey;
    const issued = await call(
      "POST",
      `/api/orgs/${orgId}/mcp-tokens`,
      { clientName: "agent-bench", projectId: project, scopes: ["read", "edit", "deploy"] },
      session,
    );
    must("issuing the agent's MCP token", issued.status === 201 && typeof issued.body.token === "string", issued);
    const mcpToken = String(issued.body.token);
    secrets.mcpToken = mcpToken;
    say(`1. Studio owner signed in, token verified (${connected.connect.status}), project ${project}`);

    // change-live-app: the recorded app stood up again and made live on preview by the owner before the agent starts
    let baselineRevision = 0;
    if (deps.task === "change-live-app") {
      phase = "baseline";
      const imported = await call("POST", `/api/projects/${project}/import`, { bundle: deps.fromRun!.blueprint, mode: "replace" }, session, orgId);
      must("importing the recorded blueprint", imported.status === 200 || imported.status === 201, imported);
      const plan = await call("POST", `/api/projects/${project}/environments/preview/plan`, {}, session, orgId);
      must("planning the baseline preview", plan.status === 200, plan);
      const dep = await call("POST", `/api/projects/${project}/environments/preview/deploy`, {}, session, orgId);
      must("deploying the baseline preview", dep.status === 200 && dep.body.ok === true, dep);
      baselineRevision = Number(dep.body.revision ?? 0);
      say(`2. baseline: ${deps.fromRun!.runId} stood up again and live on preview at r${baselineRevision}`);
    }
    // Story 1.36: template start. The owner imports the template (no deploy); everything up to its revision is the owner's,
    // so line 6 counts only the agent's later revisions.
    if (deps.start) {
      phase = "template";
      const imported = await call("POST", `/api/projects/${project}/import`, { bundle: deps.start.blueprint, mode: "replace" }, session, orgId);
      must(`importing the ${deps.start.template} template`, imported.status === 200 || imported.status === 201, imported);
      const state = await call("GET", `/api/projects/${project}`, undefined, session, orgId);
      must("reading the project's revision after the template import", state.status === 200 && typeof state.body.revision === "number", state);
      baselineRevision = Number(state.body.revision);
      record.start.baselineRevision = baselineRevision;
      act("template-import", `${deps.start.template} imported at r${baselineRevision}`);
      say(`2. template: ${deps.start.template} imported into ${project} at r${baselineRevision} (not deployed)`);
    }

    server = await serveStudioOverHttp(app, studio.env);
    const mcp = { url: `${server.origin}/mcp`, headers: { Authorization: `Bearer ${mcpToken}` } };
    const cwd = join(workRoot, "cwd");
    mkdirSync(cwd);
    const mcpConfigPath = join(workRoot, "mcp.json");
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { type: "http", url: mcp.url, headers: mcp.headers } } }));
    const prompt =
      deps.task === "brief"
        ? briefPrompt(project, deps.brief as LoadedBrief, deps.start ? { name: deps.start.template, description: deps.start.description ?? null } : undefined)
        : changeLiveAppPrompt(project);
    owner = startOwnerLoop({ call, session, orgId, project, intervalMs: deps.ownerIntervalMs ?? 1_000, now, review: deps.brief.review ?? null, act });

    phase = "agent";
    record.cli.version = await deps.runner.version().catch(() => null);
    const agentStarted = now();
    say(`3. ${record.cli.version ?? "claude"} running (budget $${maxBudgetUsd}, wall cap ${Math.round(wallTimeCapMs / 60_000)} min)`);
    // The agent works in calls: the first with the prompt, then, while it has stopped short of a live preview, one more per
    // owner reply on the same session (--resume). The budget and the wall cap are shared by every call.
    const deadline = agentStarted + wallTimeCapMs;
    let spent = 0;
    let sessionId: string | null = null;
    let lastReportedCost: number | null = null;
    let nextPrompt = prompt;
    let reply: { source: ReplySource; section: string | null } | null = null;
    /** The owner's last reply, and the project's progress (revision and preview deploy) when it was sent. */
    let lastReply: { text: string; progress: string; count: number } | null = null;
    let approvalsSeen = 0;
    /** The agent's own progress: its newest revision (the owner's own, such as a secret bind, do not count) and the preview deploy. */
    const progressNow = async () => {
      const preview = await readPreviewState({ call, session, orgId, project });
      const revs = await call("GET", `/api/projects/${project}/revisions?limit=100`, undefined, session, orgId);
      return agentProgress((revs.body.revisions as Array<{ revision?: number; author?: { type?: string } }> | undefined) ?? [], preview.deployedRev);
    };
    const texts: string[] = [];
    // The last call's own final message (line 8 reads the summary in it); kept in memory only, never recorded unredacted.
    let finalMessage: string | null = null;
    const baselineRev = baselineRevision;
    const done = async () => {
      const preview = await readPreviewState({ call, session, orgId, project });
      if (deps.task === "brief") return preview.deployed;
      const state = await call("GET", `/api/projects/${project}`, undefined, session, orgId);
      const rev = Number(state.body.revision ?? 0);
      return rev > baselineRev && preview.deployedRev === rev;
    };
    for (let n = 1; n <= maxAgentCalls; n += 1) {
      const remainingMs = deadline - now();
      const remainingUsd = Math.round((maxBudgetUsd - spent) * 10_000) / 10_000;
      if (remainingMs <= 0) {
        reasons.push({ kind: "agent", text: `wall-time cap hit: ${Math.round(wallTimeCapMs / 60_000)} min used across ${n - 1} agent call(s)` });
        break;
      }
      if (remainingUsd <= 0.01) {
        reasons.push({ kind: "agent", text: `budget cap hit: $${spent.toFixed(2)} of $${maxBudgetUsd} used across ${n - 1} agent call(s)` });
        break;
      }
      const callStarted = now();
      // approvals the owner decides from here on belong to this call's reply
      approvalsSeen = owner.approvalLog.length;
      let out: ClaudeRunOutput | null = null;
      try {
        out = await deps.runner.run({
          prompt: nextPrompt,
          cwd,
          mcpConfigPath,
          mcp,
          ...(deps.model ? { model: deps.model } : {}),
          maxBudgetUsd: remainingUsd,
          timeoutMs: remainingMs,
          ...(sessionId ? { resumeSessionId: sessionId } : {}),
        });
      } catch (error) {
        reasons.push({ kind: "infra", text: `the CLI failed: ${hide(error instanceof Error ? error.message : String(error))}` });
        break;
      }
      const numbers = parseCliResult(out.stdout);
      // total_cost_usd is cumulative over a resumed session (the CLI's running total), while num_turns and duration_ms are
      // per call (live runs: turns 32, 4, 2, ... and each duration below its call's wall time). So a call's own cost is the
      // reported value minus the session's previous one, and the run's true total is the session's last reported value.
      const reportedCost = numbers.costUsd;
      const callCost = reportedCost === null ? null : sessionId && lastReportedCost !== null ? Math.max(0, reportedCost - lastReportedCost) : reportedCost;
      if (reportedCost !== null) lastReportedCost = reportedCost;
      spent += callCost ?? 0;
      if (numbers.resultText) texts.push(numbers.resultText);
      finalMessage = numbers.resultText;
      const entry: RunRecord["agentCalls"][number] = {
        call: n,
        prompt: n === 1 ? (deps.task === "brief" ? "brief" : "change-request") : "owner-reply",
        reply: n === 1 ? null : reply,
        resumed: n > 1,
        exitCode: out.exitCode,
        timedOut: out.timedOut,
        subtype: numbers.subtype,
        isError: numbers.isError,
        costUsd: callCost,
        costUsdReported: reportedCost,
        numTurns: numbers.numTurns,
        durationMs: numbers.durationMs,
        wallTimeMs: Math.max(0, Math.round(now() - callStarted)),
        modelIds: numbers.modelIds,
        maxBudgetUsd: remainingUsd,
        resultText: numbers.resultText === null ? null : hide(numbers.resultText).slice(0, 2000),
        secretsBoundAfter: [],
      };
      record.agentCalls.push(entry);
      const sum = (key: "costUsd" | "numTurns" | "durationMs") => {
        const values = record.agentCalls.map((c) => c[key]).filter((v): v is number => typeof v === "number");
        return values.length === 0 ? null : values.reduce((x, y) => x + y, 0);
      };
      record.cli = {
        ...record.cli,
        exitCode: out.exitCode,
        timedOut: record.cli.timedOut || out.timedOut,
        subtype: numbers.subtype,
        isError: numbers.isError,
        modelIds: [...new Set([...record.cli.modelIds, ...numbers.modelIds])],
        modelIdSource: record.cli.modelIdSource !== "missing" ? record.cli.modelIdSource : numbers.modelIdSource,
        costUsd: sum("costUsd"),
        numTurns: sum("numTurns"),
        durationMs: sum("durationMs"),
        missingFields: [...new Set([...record.cli.missingFields, ...numbers.missingFields])],
        agentCalls: record.agentCalls.length,
      };
      say(
        `4.${n} CLI call ${n}: exit ${String(out.exitCode)}, ${numbers.subtype ?? "?"}, ${numbers.numTurns ?? "?"} turns, $${numbers.costUsd ?? "?"} (client-estimated), models ${numbers.modelIds.join(", ") || "not reported"}`,
      );
      if (out.timedOut) {
        reasons.push({ kind: "agent", text: `wall-time cap hit: the CLI was stopped after ${Math.round(wallTimeCapMs / 60_000)} min` });
        break;
      }
      if (numbers.subtype === "error_max_budget_usd") {
        reasons.push({ kind: "agent", text: `budget cap hit: the CLI stopped at its $${maxBudgetUsd} cap` });
        break;
      }
      if (out.exitCode !== 0 || numbers.isError === true || (numbers.subtype !== null && numbers.subtype !== "success")) {
        reasons.push({ kind: "agent", text: `the CLI ended with exit ${String(out.exitCode)}, ${numbers.subtype ?? "no result subtype"}` });
        break;
      }
      if (await done()) break;
      // The owner's human steps between calls: bind the brick secrets the blueprint still needs, then reply.
      const boundBefore = [...owner.stats.secretsBound];
      const secrets_ = await bindUnboundSecrets({ call, session, orgId, project, randomHex: deps.randomHex, hideValues: secrets });
      owner.stats.secretsBound.push(...secrets_.bound);
      entry.secretsBoundAfter = secrets_.bound;
      for (const name of secrets_.bound) act("bind-secret", name);
      if (secrets_.failed.length > 0) say(`   the owner could not bind ${secrets_.failed.join(", ")}`);
      if (n === maxAgentCalls) break;
      if (!numbers.sessionId) {
        reasons.push({ kind: "infra", text: "the CLI reported no session_id, so the owner could not reply" });
        break;
      }
      sessionId = numbers.sessionId;
      // An approval the agent waits on is reviewed now, so the reply says what is true.
      if (/\bAPPROVAL_(?:REQUIRED|PENDING)\b/.test(numbers.resultText ?? "")) await owner.passNow();
      await deps.ownerStep?.({ call, session, orgId, project, call_: n });
      const secretStatus = (name: string): SecretStatus =>
        secretStatusFor(name, { needs: secrets_.needs, boundNow: secrets_.bound, failedNow: secrets_.failed, boundBefore });
      const approvals = owner.approvalLog.slice(approvalsSeen);
      const r = ownerReply(deps.task === "brief" ? deps.brief.answers : undefined, numbers.resultText, {
        decisions: deps.brief.review?.decisions ?? [],
        secretStatus,
        approvals,
      });
      // The stop rule: the same reply to an agent that has made no progress since the last one is sent at most twice.
      const progress = await progressNow();
      const count: number = lastReply && lastReply.text === r.text && lastReply.progress === progress ? lastReply.count + 1 : 1;
      if (count > MAX_IDENTICAL_BLOCKED_REPLIES) {
        const why = `owner stalled: the agent stayed blocked (${progress}) through ${MAX_IDENTICAL_BLOCKED_REPLIES} identical owner replies (${r.source}${r.section ? `: ${r.section}` : ""}), so a third was not sent`;
        act("stop", why);
        reasons.push({ kind: "owner-stalled", text: why });
        say(`   ${why}`);
        break;
      }
      lastReply = { text: r.text, progress, count };
      act("reply", `${r.source}${r.section ? `: ${r.section}` : ""}`);
      reply = { source: r.source, section: r.section };
      nextPrompt = r.text;
    }
    deps.runner.forgetSessions?.(cwd);
    const agentEnded = now();
    record.agentWallTimeMs = Math.max(0, Math.round(agentEnded - agentStarted));
    const stats = await owner.stop();
    owner = null;
    record.ownerReview = ownerReviewOf(stats);
    if (deps.task === "change-live-app")
      record.change = {
        timeToLiveMs: null,
        redeploys: 0,
        hotApplies: 0,
        noops: 0,
        parts: [],
        agentFlaggedUnsupported: texts.some((t) => /^\s*UNSUPPORTED:/im.test(t)),
      };

    // ---- scoring, on whatever exists now
    phase = "score";
    const ctx: ScoreContext = {
      call,
      session,
      orgId,
      project,
      workerFetch: deps.workerFetch,
      accessKey,
      ownerStats: stats,
      finalMessage,
      randomHex: deps.randomHex,
      baselineRevision: deps.task === "brief" ? record.start.baselineRevision : 0,
      keepSecret: (value) => {
        secrets[`benchUser${Object.keys(secrets).length}`] = value;
      },
    };
    const preview = await readPreviewState(ctx);
    record.previewUrl = preview.url;
    record.deployed = preview.deployed;
    record.deployRefusal = preview.deployed ? null : preview.refusal;
    // Story 6.12: with a preview deployed, its Worker is tailed while it is scored (diagnostics only: the failed requests,
    // such as a 503 mid-check, are recorded in record.tail and no verdict reads them). A tail that cannot open is noted.
    if (preview.deployed && preview.url) {
      phase = "tail";
      const scriptName = new URL(preview.url).hostname.split(".")[0]!;
      try {
        scoringTail = {
          tail: await openWorkerTail({
            cloudflareFetch: guarded.guardedFetch,
            accountId,
            token,
            scriptName,
            connect: deps.connectTail ?? nodeTailSocket,
          }),
        };
        say(`5-tail. live tail of ${scriptName} open while the run is scored`);
      } catch (error) {
        scoringTail = { error: hide(error instanceof Error ? error.message : String(error)).slice(0, 300) };
        say(`5-tail. no live tail of ${scriptName} (diagnostics only; scoring goes on)`);
      }
      phase = "score";
    }
    if (deps.task === "brief") {
      try {
        record.checks = await scoreRun(ctx, preview);
      } catch (error) {
        reasons.push({ kind: "infra", text: `scoring failed: ${hide(error instanceof Error ? error.message : String(error))}` });
        record.checks = unscoredChecks("scoring failed");
      }
      record.score = scoreOf(record.checks);
      say(`5. score: ${record.score.passes} pass, ${record.score.partials} partial, ${record.score.notApplicable} n/a, ${record.score.fails} fail`);
      const exported = await call("GET", `/api/projects/${project}/export`, undefined, session, orgId);
      if (exported.status === 200) record.blueprint = exported.body.bundle ?? exported.body;
    } else {
      record.change = {
        ...(record.change ?? { timeToLiveMs: null, redeploys: 0, hotApplies: 0, noops: 0, parts: [], agentFlaggedUnsupported: false }),
        ...(await evaluateChange(ctx, preview, agentStarted)),
      };
      say(
        `5. change: ${record.change.parts.map((p) => `${p.part} ${p.outcome}`).join("; ")}; ${record.change.hotApplies} hot-apply, ${record.change.redeploys} redeploy`,
      );
    }
  } catch (error) {
    reasons.push({ kind: "infra", text: hide(error instanceof Error ? error.message : String(error)) });
    if (deps.task === "brief" && !record.checks) {
      record.checks = unscoredChecks(`the run stopped (${phase})`);
      record.score = scoreOf(record.checks);
    }
  } finally {
    if (owner) {
      const stats = await owner.stop().catch(() => null);
      if (stats) record.ownerReview = ownerReviewOf(stats);
    }
    if (server) await server.close().catch(() => undefined);
    // Story 6.12: the scoring tail is recorded (its events arrive a few seconds after the requests), then closed and
    // deleted, before the teardown, on every path.
    const tailState = scoringTail as { tail: WorkerTail } | { error: string } | null;
    if (tailState && "error" in tailState) record.tail = { opened: false, error: tailState.error };
    else if (tailState) {
      await sleep(5_000).catch(() => undefined);
      record.tail = tailRecord(tailState.tail, hide);
      await tailState.tail.close();
    }
    phase = "teardown";
    try {
      record.teardown = await teardownAndVerify(rest, ledger, foreign);
      if (record.teardown.leftBehind.length > 0)
        reasons.push({ kind: "cleanup", text: `teardown left ${record.teardown.leftBehind.length} resource(s) behind` });
      say(
        `6. teardown: ${record.teardown.removed.length} removed, ${record.teardown.alreadyGone.length} already gone, ${record.teardown.leftBehind.length} left behind`,
      );
    } catch (error) {
      reasons.push({ kind: "cleanup", text: `teardown failed: ${hide(error instanceof Error ? error.message : String(error))} (run again with --teardown)` });
    }
    studio.close();
    rmSync(workRoot, { recursive: true, force: true });
  }

  const finished = now();
  record.finishedAt = new Date(finished).toISOString();
  record.wallTimeMs = Math.max(0, Math.round(finished - started));
  record.status = reasons.length === 0 ? "complete" : "incomplete";
  record.incompleteReason = reasons.length === 0 ? null : reasons.map((r) => r.text).join("; ");
  record.incompleteKind = (["infra", "agent", "owner-stalled", "cleanup"] as const).find((kind) => reasons.some((r) => r.kind === kind)) ?? null;
  // The account's workers.dev subdomain and every secret stay out of the record.
  const redacted = RunRecordSchema.parse(JSON.parse(hide(JSON.stringify(redactWorkersDevSubdomains(record)))));
  const hits = findSecrets(JSON.stringify(redacted), secrets);
  if (hits.length > 0) throw new BenchRefusal(`refusing to return the run record: it contains ${hits.join(" and ")}`);
  return redacted;
}

/** change-live-app: is the 5-credit debit in a workflow and live on preview, and how did it get there. */
async function evaluateChange(
  ctx: ScoreContext,
  preview: PreviewState,
  agentStarted: number,
): Promise<Omit<NonNullable<RunRecord["change"]>, "agentFlaggedUnsupported">> {
  const stateRes = await ctx.call("GET", `/api/projects/${ctx.project}`, undefined, ctx.session, ctx.orgId);
  const state = (stateRes.body.state ?? {}) as {
    bricks?: unknown[];
    workflows?: Array<{ id?: string; name?: string; nodes?: Array<{ type?: string; data?: { amount?: unknown } }> }>;
    identity?: unknown;
  };
  const revision = Number(stateRes.body.revision ?? 0);
  const withDebit = (state.workflows ?? []).filter((w) =>
    (w.nodes ?? []).some((n) => n.type === "credit-wallet.debit" && Number(n.data?.amount) === CHANGE_DEBIT_CREDITS),
  );
  const audit = await ctx.call("GET", `/api/projects/${ctx.project}/audit-logs?limit=500`, undefined, ctx.session, ctx.orgId);
  const entries =
    (audit.body.entries as
      | Array<{
          action?: string;
          status?: string;
          actorType?: string;
          ts?: string;
          createdAt?: string;
          details?: { envName?: string; planAction?: string; revision?: number; noChanges?: boolean };
        }>
      | undefined) ?? [];
  const at = (e: { ts?: string; createdAt?: string }) => Date.parse(String(e.ts ?? e.createdAt ?? ""));
  // The agent's own deploys (made with its MCP token), not the owner's baseline deploy before it started.
  const deploys = entries.filter(
    (e) => e.action === "environment.deploy" && e.status === "succeeded" && e.actorType === "agent" && e.details?.envName === "preview",
  );
  const hotApplies = deploys.filter((e) => e.details?.planAction === "hot_apply_graphs").length;
  const noops = deploys.filter((e) => e.details?.planAction === "noop").length;
  const redeploys = deploys.length - hotApplies - noops;
  const live = withDebit.length > 0 && preview.deployedRev === revision;
  const liveAt = live
    ? deploys
        .filter((e) => e.details?.revision === revision)
        .map(at)
        .filter(Number.isFinite)
        .sort((a, b) => a - b)[0]
    : undefined;
  return {
    timeToLiveMs: liveAt !== undefined ? Math.max(0, Math.round(liveAt - agentStarted)) : null,
    redeploys,
    hotApplies,
    noops,
    parts: [
      {
        part: `debit ${CHANGE_DEBIT_CREDITS} credits in the report workflow`,
        outcome: live ? "done" : "not-done",
        reason:
          withDebit.length === 0
            ? `no workflow has a credit-wallet.debit of ${CHANGE_DEBIT_CREDITS}`
            : live
              ? `workflow ${withDebit.map((w) => w.id ?? w.name).join(", ")} has the debit and preview runs r${revision}`
              : `the debit is in r${revision} but preview runs r${String(preview.deployedRev)}`,
      },
      await judgeFreePlanCredits({
        bricks: state.bricks ?? [],
        revision,
        deployedRev: preview.deployedRev,
        // Story 1.33: a core-auth app is checked as a fresh real user, signed up only when the check reaches the preview.
        worker: !preview.url
          ? null
          : state.identity === "core-auth"
            ? {
                bind: () =>
                  signedInWorker(ctx.workerFetch, preview.url!, ctx.accessKey, {
                    onSecret: ctx.keepSecret,
                    ...(ctx.randomHex ? { randomHex: ctx.randomHex } : {}),
                  }),
              }
            : workerCaller(ctx, preview.url),
      }),
    ],
  };
}

/** The free tier's whole credits in a `planCredits` setting ("free:100,pro:1000"; the first entry for a tier wins), or null. */
function freeTierCredits(planCredits: unknown): number | null {
  if (typeof planCredits !== "string") return null;
  for (const entry of planCredits.split(",")) {
    const colon = entry.lastIndexOf(":");
    if (colon > 0 && entry.slice(0, colon).trim() === "free") {
      const credits = Number(entry.slice(colon + 1));
      return Number.isInteger(credits) ? credits : null;
    }
  }
  return null;
}

/**
 * change-live-app part 2, "set the free plan to 100 credits", judged the way the debit is: by the blueprint and the
 * live preview, never the agent's word. Story 1.20 made it expressible (subscription-plans `planCredits`), so it is no
 * longer recorded `unsupported`. `done` needs all three:
 *   1. the blueprint's subscription-plans `planCredits` gives the free tier FREE_PLAN_CREDITS;
 *   2. preview runs that revision;
 *   3. behaviour: on the preview Worker a new user's new workspace (the stub user, or on a core-auth app a freshly signed-up
 *      real user), read twice on GET /api/subscriptions/current
 *      (the free plan), has exactly FREE_PLAN_CREDITS credits on GET /api/wallet: granted, and granted once.
 * Anything else is `not-done`, with the reason.
 */
export async function judgeFreePlanCredits(params: {
  bricks: unknown[];
  revision: number;
  deployedRev: number | null;
  /** A bound worker; or (core-auth, story 1.33) `bind`, which signs a fresh user up and answers a worker or why it cannot. */
  worker: WorkerCall | null | { bind: () => Promise<WorkerCall | string> };
}): Promise<{ part: string; outcome: "done" | "not-done"; reason: string }> {
  const part = `free plan ${FREE_PLAN_CREDITS} credits`;
  const notDone = (reason: string) => ({ part, outcome: "not-done" as const, reason });
  const plans = params.bricks.find((b) => (typeof b === "string" ? b : (b as { id?: unknown } | null)?.id) === "subscription-plans");
  if (plans === undefined) return notDone("subscription-plans is not enabled, so no plan grants credits");
  const planCredits = typeof plans === "string" ? undefined : (plans as { config?: { planCredits?: unknown } }).config?.planCredits;
  const free = freeTierCredits(planCredits);
  if (free !== FREE_PLAN_CREDITS)
    return notDone(
      `subscription-plans planCredits is ${planCredits === undefined ? "not set" : JSON.stringify(planCredits)}: the free tier ${free === null ? "has no credits" : `gets ${free}`}, not ${FREE_PLAN_CREDITS}`,
    );
  if (params.deployedRev !== params.revision)
    return notDone(`planCredits gives free ${FREE_PLAN_CREDITS} in r${params.revision} but preview runs r${String(params.deployedRev)}`);
  if (!params.worker) return notDone("planCredits is set and deployed, but the preview has no address to check it on");
  const worker = typeof params.worker === "function" ? params.worker : await params.worker.bind();
  if (typeof worker === "string") return notDone(`planCredits is live, but ${worker}`);
  const user = "bench-credits";
  const ws = await worker("POST", "/api/workspaces", user, null, { name: "Free plan check" });
  const wsId = (ws.body.workspace as { id?: unknown } | undefined)?.id;
  if (ws.status !== 201 || typeof wsId !== "string") return notDone(`planCredits is live, but creating a workspace answered ${ws.status}`);
  const reads = [await worker("GET", "/api/subscriptions/current", user, wsId), await worker("GET", "/api/subscriptions/current", user, wsId)];
  const planIds = reads.map((r) => (r.body.subscription as { plan_id?: unknown } | undefined)?.plan_id);
  const plan = planIds.map(String).join(", ");
  const wallet = await worker("GET", "/api/wallet", user, wsId);
  const milli = wallet.body.currentBalanceMilli;
  const evidence = `a new workspace on plan ${plan}: subscription reads ${reads.map((r) => r.status).join(", ")}, wallet ${wallet.status} with ${typeof milli === "number" ? `${milli / 1000} credits` : "no balance"}`;
  const granted = reads.every((r) => r.status === 200) && planIds.every((p) => p === "free") && wallet.status === 200 && milli === FREE_PLAN_CREDITS * 1000;
  return granted
    ? { part, outcome: "done", reason: `planCredits gives free ${FREE_PLAN_CREDITS}, preview runs r${params.revision}; ${evidence}` }
    : notDone(evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// The command. Only this part reads the environment, the disk outside the run, and the network.

/**
 * The Claude Code binary when --claude-bin is not given. Elsewhere: `claude` on the PATH. On Windows a bare `claude` cannot
 * be spawned without a shell, so: claude.exe on the PATH, else the native binary next to an npm `claude.cmd` shim on the
 * PATH (or under %APPDATA%\npm), else the claude.cmd shim itself (run through cmd.exe with quoted arguments).
 */
export function defaultClaudeBin(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string {
  if (platform !== "win32") return "claude";
  const dirs = (env.PATH ?? env.Path ?? "").split(";").filter(Boolean);
  if (env.APPDATA) dirs.push(join(env.APPDATA, "npm"));
  for (const dir of dirs) if (exists(join(dir, "claude.exe"))) return join(dir, "claude.exe");
  for (const dir of dirs) {
    const native = join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    if (exists(join(dir, "claude.cmd")) && exists(native)) return native;
  }
  for (const dir of dirs) if (exists(join(dir, "claude.cmd"))) return join(dir, "claude.cmd");
  throw new BenchRefusal("Claude Code was not found on the PATH: pass --claude-bin <path to claude.exe>");
}

/**
 * Why a private path (the results file, the briefs folder) may not be used, or null when it may. Inside the repository it
 * must be git-ignored (`git check-ignore`), and never at the top level of evidence/ (evidence:refresh owns that folder).
 */
export function privatePathRefusal(path: string, root: string, isIgnored: (path: string) => boolean): string | null {
  const full = resolve(path);
  const within = (child: string, parent: string) => (resolve(child) + sep).toLowerCase().startsWith((resolve(parent) + sep).toLowerCase());
  if (resolve(dirname(full)).toLowerCase() === resolve(root, "evidence").toLowerCase())
    return `${full} is at the top level of evidence/, which evidence:refresh owns`;
  if (within(full, root) && !isIgnored(full))
    return `${full} is inside the repository but not git-ignored: add it to .gitignore (or .git/info/exclude) first, so it can never be committed`;
  return null;
}

/** Story 1.36: what --start and --template ask for, checked before anything is created. */
export type StartArgs = { mode: "empty" } | { mode: "template"; template: string; description: string };

/**
 * Reads --start (default empty) and --template (default DEFAULT_PRESET, with --start template only). Refused: an unknown
 * mode, a template not in OFFERED_PRESETS, --template without --start template, and --start on change-live-app.
 */
export function parseStartArgs(
  argv: string[],
  offered: ReadonlyArray<{ name: string; description: string }> = OFFERED_PRESETS,
): { ok: true; start: StartArgs } | { ok: false; error: string } {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? (argv[i + 1] ?? "") : undefined;
  };
  const mode = arg("--start");
  const template = arg("--template");
  const task = arg("--task") ?? "brief";
  if (mode !== undefined && task === "change-live-app")
    return { ok: false, error: "--start is for brief runs only: change-live-app starts from a recorded run (--from-run)" };
  if (mode !== undefined && mode !== "empty" && mode !== "template") return { ok: false, error: `--start must be "empty" or "template"` };
  if (mode !== "template") {
    if (template !== undefined) return { ok: false, error: "--template needs --start template" };
    return { ok: true, start: { mode: "empty" } };
  }
  const name = template ?? DEFAULT_PRESET;
  const preset = offered.find((p) => p.name === name);
  if (!preset) return { ok: false, error: `--template "${name}" is not an offered template: ${offered.map((p) => p.name).join(", ")}` };
  return { ok: true, start: { mode: "template", template: preset.name, description: preset.description } };
}

const gitIgnores = (path: string) => spawnSync("git", ["check-ignore", "-q", path], { cwd: repoRoot }).status === 0;

async function main(argv: string[]): Promise<number> {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const inside = (child: string, parent: string) => (resolve(child) + sep).toLowerCase().startsWith((resolve(parent) + sep).toLowerCase());
  if (argv.includes("--repair-costs")) {
    const out = resolve(arg("--out") ?? DEFAULT_OUT);
    const refused = privatePathRefusal(out, repoRoot, gitIgnores);
    if (refused) {
      console.error(`--out: ${refused}`);
      return 2;
    }
    const repaired = repairCostsInFolder(out);
    for (const r of repaired) console.log(`${r.where} ${r.runId}: ${r.before ?? "?"} -> ${r.after ?? "?"}`);
    console.log(`${repaired.length} record(s) corrected`);
    return 0;
  }
  // Story 1.36: the start mode is checked first, so a bad one is refused before anything is read or created.
  const startArgs = parseStartArgs(argv);
  if (!startArgs.ok) {
    console.error(startArgs.error);
    return 2;
  }
  let start: AgentBenchDeps["start"];
  if (startArgs.start.mode === "template") {
    const presetPath = join(repoRoot, "presets", `${startArgs.start.template}.blueprint.json`);
    try {
      start = {
        mode: "template",
        template: startArgs.start.template,
        description: startArgs.start.description,
        blueprint: JSON.parse(readFileSync(presetPath, "utf8")),
      };
    } catch (error) {
      console.error(`--template ${startArgs.start.template}: cannot read ${presetPath}: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  const envFile = arg("--env-file");
  if (envFile) {
    if (inside(envFile, repoRoot)) {
      console.error("the env file must be outside the repository");
      return 2;
    }
    process.loadEnvFile(envFile);
  }
  const { CredentialsError, loadCredentials } = await import("../packages/deploy/src/provisioner/index.ts");
  let credentials;
  try {
    credentials = loadCredentials(process.env);
  } catch (error) {
    if (error instanceof CredentialsError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
  const stateArg = arg("--state-dir");
  if (!stateArg) {
    console.error("--state-dir <folder> is required: the ledger is kept there, outside the repositories");
    return 2;
  }
  const stateDir = resolve(stateArg);
  if (inside(stateDir, repoRoot)) {
    console.error("the state folder must be outside the repository");
    return 2;
  }
  mkdirSync(stateDir, { recursive: true });
  const ledgerPath = join(stateDir, "bench-ledger.json");
  const ledgerStore = fileStore(ledgerPath);
  const realFetch = (request: Request) => fetch(new Request(request, { signal: AbortSignal.timeout(60_000), redirect: "error" }));

  // --foreign-ledger <file>: another live run's ledger (a test Studio left up on the same account); the resources it lists
  // as created are left alone (never written to), as in live-studio-deploy.
  const foreignArg = arg("--foreign-ledger");
  let foreignResources: Array<{ kind: string; name: string }> = [];
  if (foreignArg) {
    const foreignPath = resolve(foreignArg);
    if (foreignPath === resolve(ledgerPath)) {
      console.error("--foreign-ledger must be another run's ledger, not this one");
      return 2;
    }
    try {
      foreignResources = readForeignLedger(readFileSync(foreignPath, "utf8"));
    } catch (error) {
      console.error(`--foreign-ledger ${foreignArg}: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
    for (const r of foreignResources) console.log(`left alone (listed in --foreign-ledger): ${r.kind} ${r.name}`);
  }

  if (argv.includes("--teardown")) {
    const res = await runTeardownOnly({ credentials, cloudflareFetch: realFetch, ledgerStore });
    console.log(`teardown: removed ${res.removed.length}, already gone ${res.alreadyGone.length}, unledgered ${res.unledgered.length}`);
    return res.unledgered.length === 0 ? 0 : 1;
  }
  /** A ledger whose resources are all removed is set aside, so the next run starts a fresh one (a new suffix). */
  const rotateLedger = () => {
    const previous = ledgerStore.read();
    if (previous && previous.entries.every((e) => e.status === "removed"))
      renameSync(ledgerPath, `${ledgerPath}.${new Date().toISOString().replace(/[:.]/g, "-")}.done`);
  };

  const out = resolve(arg("--out") ?? DEFAULT_OUT);
  const outRefusal = privatePathRefusal(out, repoRoot, gitIgnores);
  if (outRefusal) {
    console.error(`--out: ${outRefusal}`);
    return 2;
  }
  const iterationArg = arg("--iteration");
  const iteration = iterationArg === undefined ? 1 : Number(iterationArg);
  if (!Number.isInteger(iteration) || iteration < 1) {
    console.error("--iteration must be a whole number from 1");
    return 2;
  }
  const task = arg("--task") ?? "brief";
  if (task !== "brief" && task !== "change-live-app") {
    console.error(`--task must be "brief" or "change-live-app"`);
    return 2;
  }
  const callsArg = arg("--max-agent-calls");
  const maxAgentCalls = callsArg === undefined ? DEFAULT_MAX_AGENT_CALLS : Number(callsArg);
  if (!Number.isInteger(maxAgentCalls) || maxAgentCalls < 1) {
    console.error("--max-agent-calls must be a whole number from 1");
    return 2;
  }
  const budgetArg = arg("--max-budget-usd");
  const maxBudgetUsd = budgetArg === undefined ? DEFAULT_MAX_BUDGET_USD : Number(budgetArg);
  if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
    console.error("--max-budget-usd must be a positive number");
    return 2;
  }
  const briefsDir = resolve(arg("--briefs-dir") ?? DEFAULT_BRIEFS_DIR);
  /** A brief folder that may not be used is a usage error (exit 2), like the other bad arguments. */
  const briefsRefusal = (id: string) => {
    const refused = privatePathRefusal(join(briefsDir, id), repoRoot, gitIgnores);
    if (refused) console.error(`--briefs-dir: ${refused}`);
    return refused !== null;
  };
  // What to run: one brief, the default set one after another, or one change-live-app run.
  const jobs: Array<{ brief: AgentBenchDeps["brief"]; fromRun?: RunRecord }> = [];
  if (task === "brief") {
    const ids = arg("--brief") ? [arg("--brief")!] : [...DEFAULT_BRIEF_IDS];
    for (const id of ids) {
      if (briefsRefusal(id)) return 2;
      jobs.push({ brief: loadBrief(briefsDir, id) });
    }
  } else {
    const fromId = arg("--from-run");
    const fromRun = fromId ? readRun(out, fromId) : latestDeployedRun(loadRuns(out), CHANGE_LIVE_APP_BRIEF);
    if (!fromRun) {
      console.error(`no deployed run of "${CHANGE_LIVE_APP_BRIEF}" with a blueprint in ${out}: run that brief first, or pass --from-run <run id>`);
      return 2;
    }
    // The owner reviews the change's proposals against the same brief's review file, when it is on disk.
    const slug = /^[a-z0-9][a-z0-9-]{0,63}$/.test(fromRun.briefId);
    if (slug && briefsRefusal(fromRun.briefId)) return 2;
    const review = slug ? loadReview(join(briefsDir, fromRun.briefId)) : null;
    jobs.push({ brief: { id: fromRun.briefId, briefSha256: fromRun.briefSha256, review }, fromRun });
  }
  const model = arg("--model");
  const runner = createClaudeCliRunner(arg("--claude-bin") ?? defaultClaudeBin());
  let allComplete = true;
  for (const job of jobs) {
    rotateLedger();
    const record = await runAgentBench({
      task,
      iteration,
      maxAgentCalls,
      brief: job.brief,
      ...(job.fromRun ? { fromRun: job.fromRun } : {}),
      ...(start ? { start } : {}),
      credentials,
      rootSecret: process.env.PX_TELEMETRY_SECRET?.trim() ?? "",
      cloudflareFetch: realFetch,
      workerFetch: realFetch,
      bundle: nodeBundler,
      ledgerStore,
      randomHex: (n) => randomBytes(n).toString("hex"),
      runner,
      ...(model ? { model } : {}),
      maxBudgetUsd,
      ...(foreignResources.length > 0 ? { foreignResources } : {}),
    });
    console.log(`run ${record.runId}: ${record.status}${record.incompleteReason ? ` (${record.incompleteReason})` : ""}`);
    const saved = saveRun({ out, record, refusal: (path) => privatePathRefusal(path, repoRoot, gitIgnores) });
    if (!saved.ok) return 1;
    const { file } = saved;
    if (record.score)
      console.log(
        `score (iteration ${record.iteration}): ${record.score.passes}/${record.score.applicable} applicable lines pass; literal (as written) ${record.score.passes}/12; deployed: ${record.deployed}`,
      );
    console.log(
      `kill rule (${file.killRule.ruleVersion}): applicable lines ${file.killRule.status.applicableLines}, literal (as written) ${file.killRule.status.literalAsWritten}; decision left to the owner; written to ${out}`,
    );
    if (record.status !== "complete") allComplete = false;
    // A run that left something behind stops the set: the next would refuse to start anyway.
    if (record.teardown === null || record.teardown.leftBehind.length > 0) return 1;
  }
  return allComplete ? 0 : 1;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
