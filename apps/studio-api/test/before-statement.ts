// A Studio whose database does something else at a chosen moment of a request: what another request would do meanwhile.
import { env } from "cloudflare:workers";
import type { StudioApiEnv } from "../src/index.ts";

const studioEnv = env as unknown as StudioApiEnv;

/** The Studio with `then` run just before the first statement whose SQL matches is run, or just after a batch with one. */
export function before(match: RegExp, then: () => Promise<unknown>, skip = 0, after = false): StudioApiEnv {
  let left = skip;
  let done = false;
  const bare = new WeakMap<object, unknown>();
  const reach = async () => {
    if (done || left-- !== 0) return;
    done = true;
    await then();
  };
  const wrap = (statement: any): any => {
    const proxy = new Proxy(statement, {
      get(target, key) {
        const value = target[key];
        if (typeof value !== "function") return value;
        if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args));
        return async (...args: unknown[]) => {
          if (["run", "all", "first"].includes(String(key))) await reach();
          return value.apply(target, args);
        };
      },
    });
    bare.set(proxy, statement);
    return proxy;
  };
  const wrapped = new Proxy(studioEnv.STUDIO_DB as any, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => (match.test(sql) ? wrap(target.prepare(sql)) : target.prepare(sql));
      if (key === "batch")
        return async (statements: object[]) => {
          const matched = statements.some((s) => bare.has(s));
          if (matched && !after) await reach();
          const answer = await target.batch(statements.map((s) => bare.get(s) ?? s));
          if (matched && after) await reach();
          return answer;
        };
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...studioEnv, STUDIO_DB: wrapped };
}
