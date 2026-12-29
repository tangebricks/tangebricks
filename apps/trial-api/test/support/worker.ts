// The real Worker and Durable Objects with short waits, and a door for the tests to look inside and to crash a trial.
import worker, { TrialDO as RealTrialDO, TrialGateDO as RealGateDO } from "../../src/worker.ts";
import { solve } from "../../src/pow.ts";

export class TrialDO extends RealTrialDO {
  protected override timing = {
    settleMs: 5_000,
    retryMs: 20,
    quietMs: 400,
    pollMs: 20,
    readyWithinMs: 4_000,
    runWithinMs: Number((this.env as { TEST_RUN_MS?: string }).TEST_RUN_MS ?? 60_000),
  };
  async peek() {
    return { stored: await this.ctx.storage.get("trial"), alarm: await this.ctx.storage.getAlarm() };
  }
  /** Moves a ready trial's expiry into the past, and leaves the alarm as it is or runs it now. */
  async expire(runAlarm: boolean) {
    const trial = (await this.ctx.storage.get<Record<string, unknown>>("trial"))!;
    await this.ctx.storage.put("trial", { ...trial, expiresAt: Date.now() - 1 });
    if (runAlarm) await this.ctx.storage.setAlarm(Date.now());
  }
  async alarmNow() {
    await this.ctx.storage.setAlarm(Date.now());
  }
  async crash() {
    (this.ctx as unknown as { abort(reason: string): void }).abort("test crash");
  }
}
export class TrialGateDO extends RealGateDO {
  async rows() {
    const { sql } = this.ctx.storage;
    return {
      slots: sql.exec("SELECT * FROM slots").toArray(),
      acceptances: sql.exec("SELECT * FROM acceptances").toArray(),
      alarm: await this.ctx.storage.getAlarm(),
    };
  }
  async alarmNow() {
    await this.alarm();
  }
  async age(ms: number) {
    this.ctx.storage.sql.exec("UPDATE slots SET at = at - ?", ms);
    this.ctx.storage.sql.exec("UPDATE acceptances SET at = at - ?", ms);
    await this.alarm();
  }
}

export default {
  async fetch(request: Request, env: never): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__solve") return Response.json({ checkpoints: await solve((await request.json()) as never) });
    if (url.pathname.startsWith("/__do/")) {
      const [, , binding, method] = url.pathname.split("/");
      const { name, args = [] } = (await request.json()) as { name: string; args?: unknown[] };
      const ns = (env as Record<string, { idFromName(n: string): unknown; get(id: unknown): Record<string, (...a: unknown[]) => Promise<unknown>> }>)[
        binding!
      ]!;
      const answer = await ns.get(ns.idFromName(name))[method!]!(...args).catch((e: Error) => ({ threw: e.message }));
      return Response.json(answer ?? null);
    }
    return worker.fetch(request, env);
  },
};
