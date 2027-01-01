import { DurableObject } from "cloudflare:workers";
import { limitOf } from "./env.ts";
import type { TrialEnv } from "./env.ts";

const HOUR_MS = 3_600_000;
/** How long the record of an acceptance is kept. */
const ACCEPTANCE_KEPT_MS = 90 * 24 * HOUR_MS;

export interface Reservation {
  /** A keyed hash of the visitor's address: the address itself is never stored. */
  address: string;
  /** The trial the acceptance belongs to (its public id). */
  trial: string;
  termsOfService: string;
  privacyPolicy: string;
  /** The version of our own terms. */
  trialTerms: string;
}

/**
 * The one counter of new trials. There is a single object, and `reserve` reads, decides and writes in one synchronous
 * transaction, so requests that arrive together are counted one after another. The visitor's acceptance of our terms
 * and Cloudflare's is written in the same transaction: no slot, and so no account, exists without it. A slot is never given back.
 */
export class TrialGateDO extends DurableObject<TrialEnv> {
  constructor(ctx: DurableObjectState, env: TrialEnv) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS slots (at INTEGER NOT NULL, address TEXT NOT NULL)");
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS acceptances (trial TEXT PRIMARY KEY, at INTEGER NOT NULL, terms_of_service TEXT NOT NULL, privacy_policy TEXT NOT NULL, trial_terms TEXT NOT NULL)",
    );
  }

  async reserve(input: Reservation): Promise<"ok" | "address_limit" | "hourly_limit" | "key_used"> {
    const perHour = limitOf(this.env.TRIALS_PER_HOUR);
    const perAddress = limitOf(this.env.TRIALS_PER_ADDRESS_PER_HOUR);
    if (perHour === null || perAddress === null || !input.address) return "hourly_limit";
    const { sql } = this.ctx.storage;
    const now = Date.now();
    const answer = this.ctx.storage.transactionSync(() => {
      this.#sweep(now);
      const count = (where: string, ...values: unknown[]) => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM slots ${where}`, ...values).one().n;
      // A trial that already had its slot never gets a second one, even when nothing else is left of it.
      if (sql.exec("SELECT 1 FROM acceptances WHERE trial = ?", input.trial).toArray().length > 0) return "key_used" as const;
      if (count("WHERE address = ?", input.address) >= perAddress) return "address_limit" as const;
      if (count("") >= perHour) return "hourly_limit" as const;
      sql.exec("INSERT INTO slots (at, address) VALUES (?, ?)", now, input.address);
      sql.exec(
        "INSERT INTO acceptances (trial, at, terms_of_service, privacy_policy, trial_terms) VALUES (?, ?, ?, ?, ?)",
        input.trial,
        now,
        input.termsOfService,
        input.privacyPolicy,
        input.trialTerms,
      );
      return "ok" as const;
    });
    // The alarm may be waiting for an acceptance to age, months away: this slot's hash must go in an hour.
    if (answer === "ok" && ((await this.ctx.storage.getAlarm()) ?? Infinity) > now + HOUR_MS) await this.ctx.storage.setAlarm(now + HOUR_MS);
    return answer;
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.#sweep(now);
    const next = this.ctx.storage.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(at) AS at FROM (SELECT at + ? AS at FROM slots UNION ALL SELECT at + ? FROM acceptances)",
        HOUR_MS,
        ACCEPTANCE_KEPT_MS,
      )
      .one().at;
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, now + 60_000));
  }

  #sweep(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM slots WHERE at <= ?", now - HOUR_MS);
    this.ctx.storage.sql.exec("DELETE FROM acceptances WHERE at <= ?", now - ACCEPTANCE_KEPT_MS);
  }
}
