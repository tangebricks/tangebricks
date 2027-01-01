import { DurableObject } from "cloudflare:workers";
import { sealJson, unsealJson } from "@tangebricks/sdk";
import { passedBotCheck } from "./bot-check.ts";
import { STEPS, TIMING, TrialFailure, deployTemplate } from "./deploy-template.ts";
import type { DeployedTrial, FailureCode, StepId, Template } from "./deploy-template.ts";
import { CLOUDFLARE_TERMS, TRIAL_TERMS_VERSION, log, trialsOn } from "./env.ts";
import type { TrialEnv } from "./env.ts";
import { readJson } from "./http.ts";

/** The templates on offer. The name picks a file built with this Worker; nothing else a visitor sends is used. */
export const TEMPLATES = ["reference-ai-saas"] as const;
export type TemplateId = (typeof TEMPLATES)[number];

/** When the alarm looks at a run again. A run ends itself well before this (`runWithinMs`), so one still going is dead. */
const RUN_LIMIT_MS = 15 * 60_000;
/** How long "expired", "failed" or "claimed" is still answered before the last trace of a trial goes. */
const ENDED_KEPT_MS = 60 * 60_000;

interface Step {
  id: StepId;
  status: "waiting" | "running" | "done" | "failed";
  startedAt?: number;
  finishedAt?: number;
}

interface Stored {
  phase: "queued" | "running" | "ready" | "failed" | "expired" | "claimed";
  template: TemplateId;
  createdAt: number;
  steps: Step[];
  error?: FailureCode;
  /** Ready only. */
  expiresAt?: number;
  /** Ready only: the app's address, claim link and outbox key, sealed with our key and the visitor's session key together. */
  sealed?: string;
}
type Secrets = Omit<DeployedTrial, "expiresAt">;

export interface TrialView {
  state: "working" | "ready" | "failed" | "expired" | "claimed";
  template: TemplateId;
  createdAt: string;
  steps: Array<{ id: StepId; status: Step["status"]; startedAt?: string; finishedAt?: string }>;
  error?: { code: FailureCode; message: string };
  expiresAt?: string;
  secondsLeft?: number;
  app?: { url: string; aiAvailable: boolean };
  claim?: { url: string };
}

export type StartResult =
  { ok: true; view: TrialView } | { ok: false; reason: "trials_off" | "bot_check_failed" | "address_limit" | "hourly_limit" | "key_used" | "unavailable" };
export type CodesResult =
  { ok: true; codes: Array<{ email: string; code: string; sentAt: string | null }> } | { ok: false; reason: "not_found" | "not_ready" | "app_unreachable" };

const MESSAGES: Record<FailureCode, string> = {
  trials_off: "Trials are switched off right now. Nothing was created.",
  busy: "Cloudflare is not giving out trial accounts right now. Please try again later.",
  deploy_failed: "The trial could not be set up. Anything that was created disappears within an hour. You can start again.",
  address_not_ready: "The app was set up, but its address did not become steady in time. You can start again.",
  interrupted: "The trial was interrupted while it was being set up. You can start again.",
};

/**
 * One trial. The object is named by the hash of the session key that the visitor's browser made, so knowing the key is
 * what finds the trial, and the raw key is never stored.
 *
 * The deploy is one run inside the alarm and is never resumed: a run that is found half done has died, and the trial ends
 * as "interrupted". So at most one account is ever asked for, and the account token never needs to be stored at all.
 */
export class TrialDO extends DurableObject<TrialEnv> {
  protected timing = TIMING;
  #starting: Promise<StartResult> | undefined;
  /** The visitor's session key, in memory only, from the start until the secrets are sealed with it. */
  #sessionKey: string | undefined;
  /** Whether this very object is running the deploy. Lost with the object, which is how a dead run is recognised. */
  #live = false;

  /** Starts the trial once. Asked again, with the same session key, it answers the trial that is there. */
  async start(input: { sessionKey: string; template: TemplateId; turnstileToken: string; ip: string; address: string }): Promise<StartResult> {
    const view = await this.view(input.sessionKey);
    if (view) return { ok: true, view };
    this.#starting ??= this.#start(input).finally(() => (this.#starting = undefined));
    return this.#starting;
  }

  async #start(input: Parameters<TrialDO["start"]>[0]): Promise<StartResult> {
    if (!trialsOn(this.env)) return { ok: false, reason: "trials_off" };
    if (!(await passedBotCheck(this.env, input.turnstileToken, input.ip))) return { ok: false, reason: "bot_check_failed" };
    let slot: "ok" | "address_limit" | "hourly_limit" | "key_used";
    try {
      slot = await this.env.GATE.get(this.env.GATE.idFromName("gate")).reserve({
        address: input.address,
        trial: this.ctx.id.toString(),
        trialTerms: TRIAL_TERMS_VERSION,
        ...CLOUDFLARE_TERMS,
      });
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    if (slot !== "ok") return { ok: false, reason: slot };
    const now = Date.now();
    const trial: Stored = { phase: "queued", template: input.template, createdAt: now, steps: STEPS.map((id) => ({ id, status: "waiting" })) };
    this.#sessionKey = input.sessionKey;
    // Written together (no await between them), so there is never a trial without an alarm.
    await Promise.all([this.ctx.storage.put("trial", trial), this.ctx.storage.setAlarm(now)]);
    log("started", { trial: this.#label() });
    return { ok: true, view: (await this.view(input.sessionKey))! };
  }

  async view(sessionKey: string): Promise<TrialView | null> {
    const trial = await this.#current();
    if (!trial) return null;
    const secrets = trial.sealed ? await this.#open(trial.sealed, sessionKey) : null;
    const iso = (at: number) => new Date(at).toISOString();
    return {
      state: trial.phase === "queued" || trial.phase === "running" ? "working" : trial.phase,
      template: trial.template,
      createdAt: iso(trial.createdAt),
      steps: trial.steps.map(({ id, status, startedAt, finishedAt }) => ({
        id,
        status,
        ...(startedAt ? { startedAt: iso(startedAt) } : {}),
        ...(finishedAt ? { finishedAt: iso(finishedAt) } : {}),
      })),
      ...(trial.error ? { error: { code: trial.error, message: MESSAGES[trial.error] } } : {}),
      ...(trial.expiresAt ? { expiresAt: iso(trial.expiresAt), secondsLeft: Math.max(0, Math.floor((trial.expiresAt - Date.now()) / 1000)) } : {}),
      ...(secrets ? { app: { url: secrets.appUrl, aiAvailable: secrets.ai }, claim: { url: secrets.claimUrl } } : {}),
    };
  }

  /** The sign-in codes the app would have emailed, newest first, read from the app when asked and never stored here. */
  async codes(sessionKey: string): Promise<CodesResult> {
    const trial = await this.#current();
    if (!trial) return { ok: false, reason: "not_found" };
    const secrets = trial.sealed ? await this.#open(trial.sealed, sessionKey) : null;
    if (!secrets) return { ok: false, reason: "not_ready" };
    let messages: unknown;
    try {
      const response = await fetch(`${secrets.appUrl}/api/message-outbox?limit=20`, {
        headers: { "x-poc-key": secrets.outboxKey },
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
      messages = response.ok ? ((await readJson(response)) as { messages?: unknown } | null)?.messages : undefined;
    } catch {
      messages = undefined;
    }
    if (!Array.isArray(messages)) return { ok: false, reason: "app_unreachable" };
    return {
      ok: true,
      codes: (messages as Array<Record<string, unknown> | null>).flatMap((message) => {
        const code = message?.kind === "email-otp" ? /\b\d{6}\b/.exec(String(message.body))?.[0] : undefined;
        if (!code) return [];
        return [
          { email: String(message!.recipient).slice(0, 255), code, sentAt: typeof message!.createdAt === "string" ? message!.createdAt.slice(0, 40) : null },
        ];
      }),
    };
  }

  /** The visitor says the app is theirs now (or no longer wanted): our copies of its secrets are deleted at once. */
  async forget(sessionKey: string): Promise<{ ok: true; view: TrialView } | { ok: false; reason: "not_found" | "not_ready" }> {
    const trial = await this.#current();
    if (!trial) return { ok: false, reason: "not_found" };
    if (trial.phase === "queued" || trial.phase === "running") return { ok: false, reason: "not_ready" };
    if (trial.phase === "ready") await this.#end(trial, "claimed");
    return { ok: true, view: (await this.view(sessionKey))! };
  }

  async alarm(): Promise<void> {
    const trial = await this.ctx.storage.get<Stored>("trial");
    if (!trial) return;
    if (trial.phase === "queued") await this.#run(trial);
    else if (trial.phase === "running") await this.#end(trial, "failed", "interrupted");
    else if (trial.phase !== "ready") await this.ctx.storage.deleteAll();
    else if ((await this.#current())?.phase === "ready") await this.ctx.storage.setAlarm(trial.expiresAt!);
  }

  async #run(trial: Stored): Promise<void> {
    const sessionKey = this.#sessionKey;
    this.#sessionKey = undefined;
    if (!sessionKey) {
      await this.#end(trial, "failed", "interrupted");
      return;
    }
    trial.phase = "running";
    this.#live = true;
    // On disk before the first request leaves: whatever happens next, a second run never starts, and an alarm is set.
    await Promise.all([this.ctx.storage.put("trial", trial), this.ctx.storage.setAlarm(Date.now() + RUN_LIMIT_MS)]);
    await this.ctx.storage.sync();
    const save = () => this.ctx.storage.put("trial", trial);
    try {
      const deployed = await deployTemplate({
        template: await this.#template(trial.template),
        timing: this.timing,
        mayCreate: () => trialsOn(this.env),
        step: async (id, run) => {
          const step = trial.steps.find((s) => s.id === id)!;
          Object.assign(step, { status: "running", startedAt: Date.now() });
          await save();
          try {
            const value = await run();
            Object.assign(step, { status: "done", finishedAt: Date.now() });
            await save();
            return value;
          } catch (error) {
            Object.assign(step, { status: "failed", finishedAt: Date.now() });
            const { status, codes } = error instanceof TrialFailure ? error : {};
            log("step_failed", { trial: this.#label(), step: id, ...(status === undefined ? {} : { status }), ...(codes ? { codes } : {}) });
            throw error;
          }
        },
      });
      const { expiresAt, ...secrets } = deployed;
      const sealed = await sealJson(secrets, this.#seal(sessionKey));
      // Together again: the secrets are never on disk without the alarm that deletes them.
      await Promise.all([
        this.ctx.storage.put("trial", { ...trial, phase: "ready", expiresAt, sealed } satisfies Stored),
        this.ctx.storage.setAlarm(expiresAt),
      ]);
      this.#live = false;
      log("ready", { trial: this.#label() });
    } catch (error) {
      await this.#end(trial, "failed", error instanceof TrialFailure ? error.code : "deploy_failed");
    }
  }

  async #template(id: TemplateId): Promise<Template> {
    const response = await this.env.TEMPLATES.fetch(new Request(`https://templates.invalid/${id}.json`));
    if (!response.ok) throw new TrialFailure("deploy_failed");
    return (await response.json()) as Template;
  }

  /** The stored trial, ended first when its time is over or its run has died (an alarm can be late). */
  async #current(): Promise<Stored | undefined> {
    const trial = await this.ctx.storage.get<Stored>("trial");
    if (trial?.phase === "running" && !this.#live) return this.#end(trial, "failed", "interrupted");
    if (trial?.phase !== "ready" || Date.now() < trial.expiresAt!) return trial;
    return this.#end(trial, "expired");
  }

  /** Ends a trial: what stays is that it ended and why. The address, claim link and key are overwritten. */
  async #end(trial: Stored, phase: "failed" | "expired" | "claimed", error?: FailureCode): Promise<Stored> {
    this.#live = false;
    // A run that died left its step "running".
    const steps = trial.steps.map((step) => (step.status === "running" ? { ...step, status: "failed" as const, finishedAt: Date.now() } : step));
    const ended: Stored = { phase, template: trial.template, createdAt: trial.createdAt, steps, ...(error ? { error } : {}) };
    await Promise.all([this.ctx.storage.put("trial", ended), this.ctx.storage.setAlarm(Date.now() + ENDED_KEPT_MS)]);
    log("ended", { trial: this.#label(), reason: error ?? phase });
    return ended;
  }

  /**
   * Both keys are needed to open a trial's secrets. Durable Objects keep 30 days of history for recovery, so deleting is
   * not enough by itself: without the visitor's session key, which is stored nowhere, old copies cannot be opened.
   */
  #seal(sessionKey: string) {
    return {
      keyMaterial: `${this.env.TRIAL_SEAL_KEY}:${sessionKey}`,
      keyName: "TRIAL_SEAL_KEY",
      domain: "tangebricks-trial-v1",
      associatedData: this.ctx.id.toString(),
    };
  }

  async #open(sealed: string, sessionKey: string): Promise<Secrets | null> {
    return unsealJson<Secrets>(sealed, this.#seal(sessionKey)).catch(() => null);
  }

  #label(): string {
    return this.ctx.id.toString().slice(0, 12);
  }
}
