import { AsyncLocalStorage } from "node:async_hooks";
import type { D1Like } from "@tangebricks/sdk";

// Two requests run against each other in every order of their database steps, or one held at a chosen step (story 14.39).

export type Step = (DB: D1Like) => Promise<{ status: number; text: string }>;

/** Where a request stops: before the nth of its steps that `counts`. */
interface Stop {
  nth: number;
  counts: (sql: string) => boolean;
}
const anyStep = () => true;
const aWrite = (sql: string) => /^\s*(insert|update|delete|batch)/i.test(sql);

/** Before every step of one request the whole of the other. */
export const WHOLE = { one: anyStep, two: null };
/** Stopped at every write, one half of each in turn. */
export const HALVES = { one: aWrite, two: aWrite };

/** The tools for the database `db`; `empty` is run before every order. */
export function ordersOf(db: D1Like, empty: () => Promise<void>) {
  /** The database, told before each step (a statement or a batch). */
  function stepping(before: (sql: string) => Promise<void>, after: (sql: string) => Promise<void> = async () => {}): D1Like {
    const plain = (target: any, key: string | symbol) => (typeof target[key] === "function" ? target[key].bind(target) : target[key]);
    const raw = new WeakMap<object, object>();
    const watched = (statement: any, sql: string): any => {
      const proxy = new Proxy(statement, {
        get: (target, key) => {
          if (key === "bind") return (...values: unknown[]) => watched(target.bind(...values), sql);
          if (!["all", "run", "first", "raw"].includes(String(key))) return plain(target, key);
          return async (...args: unknown[]) => {
            await before(sql);
            const result = await target[key](...args);
            await after(sql);
            return result;
          };
        },
      });
      raw.set(proxy, statement);
      return proxy;
    };
    return new Proxy(db as any, {
      get: (target, key) => {
        if (key === "prepare") return (sql: string) => watched(target.prepare(sql), sql);
        if (key !== "batch") return plain(target, key);
        return async (statements: object[]) => {
          await before("batch");
          return target.batch(statements.map((statement) => raw.get(statement) ?? statement));
        };
      },
    });
  }

  /** Holds a request once, right before (or after) the first statement that matches, while `meanwhile` runs. */
  function holding(match: RegExp, meanwhile: () => Promise<unknown>, when: "before" | "after" = "before"): { DB: D1Like; ran: () => boolean } {
    let ran = false;
    // Better Auth keeps a request's state in async storage: the other request must not find this one's.
    const outside = AsyncLocalStorage.snapshot();
    const once = async (sql: string) => {
      if (ran || !match.test(sql)) return;
      ran = true;
      await outside(meanwhile);
    };
    return { DB: when === "before" ? stepping(once) : stepping(async () => {}, once), ran: () => ran };
  }

  /**
   * `one` runs until its stop, then `two` until its own (or its end), then `one` to its end and `two` to its end. Says whether
   * each has that stop.
   */
  async function interleave(one: Step, two: Step, oneStop: Stop, twoStop: Stop | null) {
    const signal = () => {
      let give = () => {};
      const given = new Promise<void>((resolve) => (give = resolve));
      return { given, give };
    };
    const [oneStopped, twoStopped, oneDone] = [signal(), signal(), signal()];
    const reached = [false, false];
    const stopping = (which: 0 | 1, stop: Stop | null, stopped: () => void, resume: Promise<void>) => {
      let steps = 0;
      return stepping(async (sql) => {
        if (!stop?.counts(sql) || ++steps !== stop.nth) return;
        reached[which] = true;
        stopped();
        await resume;
      });
    };
    const first = one(stopping(0, oneStop, oneStopped.give, twoStopped.given)).finally(() => (oneStopped.give(), oneDone.give()));
    await oneStopped.given;
    const second = two(stopping(1, twoStop, twoStopped.give, oneDone.given)).finally(twoStopped.give);
    const [a, b] = await Promise.all([first, second]);
    return { a, b, reached };
  }

  /** Every such order of two requests, either one first. `prepare` starts from an empty database and gives both, and the check. */
  async function everyOrder(
    prepare: () => Promise<{ one: Step; two: Step; check: (one: number, two: number) => Promise<void> }>,
    orderings: Array<{ one: Stop["counts"]; two: Stop["counts"] | null }> = [WHOLE],
  ): Promise<number> {
    let orders = 0;
    for (const swapped of [false, true]) {
      for (const held of orderings) {
        for (let i = 1, more = true; more; i++) {
          for (let j = 1; ; j++) {
            await empty();
            const { one, two, check } = await prepare();
            const stops = [{ nth: i, counts: held.one }, held.two && { nth: j, counts: held.two }] as const;
            const { a, b, reached } = await (swapped ? interleave(two, one, ...stops) : interleave(one, two, ...stops));
            const [first, second] = swapped ? [b, a] : [a, b];
            try {
              await check(first.status, second.status);
            } catch (error) {
              const where = `${swapped ? "two" : "one"} first, held at ${i} and ${held.two ? j : "its end"}`;
              throw new Error(`${where} (${first.status} ${first.text} / ${second.status} ${second.text}): ${String(error)}`, { cause: error });
            }
            orders++;
            more = reached[0]!;
            if (!reached[1] || !more) break;
          }
        }
      }
    }
    return orders;
  }

  return { stepping, holding, everyOrder };
}
