// Makes one temporary Cloudflare account and deploys one prebuilt template into it. Nothing here comes from the visitor:
// the names, paths and code are fixed, and the only variable parts of an address are ids Cloudflare itself answered.
//
// The account token and the app's sign-in secret live only in this function's memory. They are never returned or stored.
import { ASSETS_BINDING_METADATA, assetsMetadata, uploadAssets } from "@tangebricks/assembler/assets";
import { CLOUDFLARE_TERMS } from "./env.ts";
import { randomHex, readJson, sleep } from "./http.ts";
import { solve } from "./pow.ts";
import type { Challenge } from "./pow.ts";

const API = "https://api.cloudflare.com/client/v4";
const APP = "tangebricks-trial";
const HOUR_MS = 3_600_000;

export interface Template {
  code: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  /** Whether the app uses Workers AI: tried first, and left out when the account refuses it. */
  ai: boolean;
  migrations: Array<{ name: string; sql: string }>;
  assets: Array<{ path: string; base64: string }>;
}

/** The steps in the order they happen. Each is reported when it really begins and really ends. */
export const STEPS = [
  "solve_challenge",
  "create_account",
  "create_database",
  "add_tables",
  "upload_files",
  "upload_app",
  "publish_address",
  "check_address",
] as const;
export type StepId = (typeof STEPS)[number];

export type FailureCode = "trials_off" | "busy" | "deploy_failed" | "address_not_ready" | "interrupted";

/** Why a trial stopped. Carries only fixed words and numbers, never an answer's text. */
export class TrialFailure extends Error {
  readonly code: FailureCode;
  readonly status?: number;
  readonly codes?: number[];
  constructor(code: FailureCode, refused?: { status: number; codes: number[] }) {
    super(code);
    this.name = "TrialFailure";
    this.code = code;
    if (refused) {
      this.status = refused.status;
      this.codes = refused.codes;
    }
  }
}

export interface Timing {
  /** How long after its creation an account's 401 means "not yet". */
  settleMs: number;
  retryMs: number;
  /** The address is ready after this long without one miss. */
  quietMs: number;
  pollMs: number;
  /** Give up on the address after this long. A new address can refuse TLS for more than a minute before its first answer. */
  readyWithinMs: number;
  /** The whole run ends as failed after this long: less than the 15 minutes Cloudflare lets an alarm take. */
  runWithinMs: number;
}
export const TIMING: Timing = { settleMs: 30_000, retryMs: 1_000, quietMs: 10_000, pollMs: 500, readyWithinMs: 300_000, runWithinMs: 600_000 };

export interface DeployedTrial {
  appUrl: string;
  claimUrl: string;
  /** Opens the app's outbox, where its sign-in codes wait (a trial cannot send email). */
  outboxKey: string;
  expiresAt: number;
  ai: boolean;
}

interface Call {
  json?: unknown;
  form?: FormData;
  bearer?: string;
  deadline: number;
  /** Asking twice has the effect of asking once, so a lost answer or a 5xx is asked again. */
  repeatable?: boolean;
}

const refusal = (status: number, body: unknown) => {
  const errors = (body as { errors?: Array<{ code?: unknown }> } | null)?.errors;
  return { status, codes: Array.isArray(errors) ? errors.flatMap((e) => (typeof e?.code === "number" ? [e.code] : [])).slice(0, 5) : [] };
};

/** One request to Cloudflare's API. `null` when no answer came back. Redirects are never followed: they would carry the token. */
async function send(method: string, path: string, call: Call): Promise<{ ok: boolean; status: number; body: unknown } | null> {
  const headers: Record<string, string> = {};
  if (call.bearer) headers.authorization = `Bearer ${call.bearer}`;
  if (call.json !== undefined) headers["content-type"] = "application/json";
  const body = call.form ?? (call.json === undefined ? undefined : JSON.stringify(call.json));
  try {
    const response = await fetch(API + path, {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(Math.max(1, Math.min(60_000, call.deadline - Date.now()))),
      ...(body === undefined ? {} : { body }),
    });
    const answer = await readJson(response);
    return { ok: response.ok && (answer as { success?: unknown } | null)?.success === true, status: response.status, body: answer };
  } catch {
    return null;
  }
}

const resultOf = (body: unknown): Record<string, unknown> => ((body as { result?: unknown } | null)?.result ?? {}) as Record<string, unknown>;
const text = (value: unknown, shape: RegExp): string => {
  if (typeof value !== "string" || !shape.test(value)) throw new TrialFailure("deploy_failed");
  return value;
};

async function createAccount(solution: { challengeToken: string; checkpoints: string }, deadline: number) {
  // Asked exactly once. An unclear answer (none, or a 5xx) may have made an account, so it ends the trial.
  const answer = await send("POST", "/provisioning/previews", {
    json: { ...CLOUDFLARE_TERMS, acceptTermsOfService: "yes", challengeToken: solution.challengeToken, solution: { checkpoints: solution.checkpoints } },
    deadline,
  });
  if (!answer?.ok)
    throw new TrialFailure(answer && answer.status >= 400 && answer.status < 500 ? "busy" : "deploy_failed", refusal(answer?.status ?? 0, answer?.body));
  const { account, claim } = resultOf(answer.body) as { account?: Record<string, unknown>; claim?: Record<string, unknown> };
  const now = Date.now();
  const expiresAt = Math.min(Date.parse(String(account?.expiresAt)), Date.parse(String(claim?.expiresAt)), now + HOUR_MS);
  if (!(expiresAt > now)) throw new TrialFailure("deploy_failed");
  return {
    id: text(account?.id, /^[0-9a-zA-Z-]{1,64}$/),
    token: text(account?.apiToken, /^[\x21-\x7e]{16,4096}$/),
    claimUrl: text(claim?.url, /^https:\/\/[\x21-\x7e]{1,4096}$/),
    expiresAt,
    createdAt: now,
  };
}

/** Calls inside the new account. */
function accountApi(account: { id: string; token: string; createdAt: number }, timing: Timing, deadline: number) {
  return async (method: string, path: string, call: Omit<Call, "deadline"> = {}): Promise<Record<string, unknown>> => {
    for (let lost = 0; ;) {
      const answer = await send(method, `/accounts/${account.id}${path}`, { bearer: account.token, deadline, ...call });
      if (answer?.ok) return resultOf(answer.body);
      const settling = answer?.status === 401 && Date.now() - account.createdAt < timing.settleMs;
      const again = call.repeatable && (!answer || answer.status >= 500) && lost++ < 2;
      if ((!settling && !again) || Date.now() >= deadline) throw new TrialFailure("deploy_failed", refusal(answer?.status ?? 0, answer?.body));
      await sleep(timing.retryMs);
    }
  };
}

const migrationSql = (migrations: Template["migrations"]): string =>
  [
    "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);",
    ...migrations.map((m) => `${m.sql.trim().replace(/;?\s*$/, ";")}\nINSERT INTO d1_migrations (name) VALUES ('${m.name.replaceAll("'", "''")}');`),
  ].join("\n");

/**
 * Waits until the address has answered without one miss for `quietMs`. A new address alternates with 404s at first, and
 * before that it may have no certificate yet: every request then throws.
 */
export async function waitUntilSteady(url: string, timing: Timing, deadline: number): Promise<void> {
  const until = Math.min(Date.now() + timing.readyWithinMs, deadline);
  for (let since: number | null = null; Date.now() < until; await sleep(timing.pollMs)) {
    let good = false;
    try {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(Math.max(1, Math.min(8_000, until - Date.now()))) });
      good = response.status === 200;
      await response.body?.cancel();
    } catch {
      // No answer is a miss.
    }
    if (!good) since = null;
    else if (since === null) since = Date.now();
    else if (Date.now() - since >= timing.quietMs) return;
  }
  throw new TrialFailure("address_not_ready");
}

export async function deployTemplate(options: {
  template: Template;
  timing: Timing;
  /** Runs one step, recording when it began and ended. */
  step<T>(id: StepId, run: () => Promise<T>): Promise<T>;
  /** Asked again right before the account is made: the switch may have been turned off meanwhile. */
  mayCreate(): boolean;
}): Promise<DeployedTrial> {
  const { template, timing, step } = options;
  const deadline = Date.now() + timing.runWithinMs;

  const solution = await step("solve_challenge", async () => {
    const answer = await send("POST", "/provisioning/previews/challenge", { json: {}, deadline });
    if (!answer?.ok) throw new TrialFailure("busy", refusal(answer?.status ?? 0, answer?.body));
    const challenge = resultOf(answer.body) as unknown as Challenge;
    const checkpoints = await solve(challenge);
    if (checkpoints === null || typeof challenge.challengeToken !== "string") throw new TrialFailure("busy");
    return { challengeToken: challenge.challengeToken, checkpoints };
  });

  const account = await step("create_account", async () => {
    if (!options.mayCreate()) throw new TrialFailure("trials_off");
    return createAccount(solution, deadline);
  });
  const api = accountApi(account, timing, deadline);

  const database = await step("create_database", async () => {
    const created = await api("POST", "/d1/database", { json: { name: APP } });
    return text(created.uuid, /^[0-9a-fA-F-]{16,64}$/);
  });
  await step("add_tables", () => api("POST", `/d1/database/${database}/query`, { json: { sql: migrationSql(template.migrations) } }));

  const assets = await step("upload_files", () =>
    uploadAssets(
      {
        createAssetsUploadSession: async (script, manifest) =>
          (await api("POST", `/workers/scripts/${script}/assets-upload-session`, { json: { manifest }, repeatable: true })) as {
            jwt: string;
            buckets: string[][];
          },
        uploadAssetsBucket: (jwt, files) => {
          const form = new FormData();
          for (const file of files) form.append(file.hash, new Blob([file.base64], { type: file.contentType }), file.hash);
          return api("POST", "/workers/assets/upload?base64=true", { form, bearer: jwt, repeatable: true });
        },
      },
      APP,
      template.assets.map((file) => ({ path: file.path, content: Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0)) })),
    ),
  );

  const outboxKey = randomHex();
  const ai = await step("upload_app", async () => {
    const bindings = [
      { type: "d1", name: "DB", id: database },
      { type: "secret_text", name: "BETTER_AUTH_SECRET", text: randomHex() },
      { type: "secret_text", name: "POC_ACCESS_KEY", text: outboxKey },
      ASSETS_BINDING_METADATA,
    ];
    const upload = (withAi: boolean) => {
      const metadata = {
        main_module: "index.js",
        compatibility_date: template.compatibilityDate,
        compatibility_flags: template.compatibilityFlags,
        bindings: withAi ? [...bindings, { type: "ai", name: "AI" }] : bindings,
        ...assetsMetadata(assets.completionJwt),
      };
      const form = new FormData();
      form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
      form.append("index.js", new Blob([template.code], { type: "application/javascript+module" }), "index.js");
      return api("PUT", `/workers/scripts/${APP}`, { form, repeatable: true });
    };
    if (template.ai) {
      try {
        await upload(true);
        return true;
      } catch (error) {
        // Workers AI is not on Cloudflare's list for temporary accounts, so it may be refused one day.
        if (!(error instanceof TrialFailure) || !error.status || error.status >= 500) throw error;
      }
    }
    await upload(false);
    return false;
  });

  const appUrl = await step("publish_address", async () => {
    const { subdomain } = await api("GET", "/workers/subdomain", { repeatable: true });
    await api("POST", `/workers/scripts/${APP}/subdomain`, { json: { enabled: true, previews_enabled: false }, repeatable: true });
    return `https://${APP}.${text(subdomain, /^[a-z0-9-]{1,63}$/)}.workers.dev`;
  });
  await step("check_address", () => waitUntilSteady(`${appUrl}/readyz`, timing, deadline));
  return { appUrl, claimUrl: account.claimUrl, outboxKey, expiresAt: account.expiresAt, ai };
}
