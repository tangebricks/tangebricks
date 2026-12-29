import type { D1Like } from "@tangebricks/sdk";

// Story 16.2: counts the round trips a request makes to a D1 database. Each `run`, `first`, `all`, `raw` or `exec` is one
// round trip, and so is one `batch` or one `withSession` batch, however many statements it holds.

interface CountedStatement {
  bind(...values: unknown[]): CountedStatement;
}

export interface CountedDb {
  db: D1Like;
  /** The SQL of each round trip so far, in order. A batch is one entry. */
  trips: string[];
  reset(): void;
}

const EXECUTE = new Set(["run", "first", "all", "raw"]);

export function countRoundTrips(real: D1Like): CountedDb {
  const trips: string[] = [];
  const inner = new WeakMap<object, { statement: object; sql: string }>();
  const short = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 140);

  const wrapStatement = (statement: object, sql: string): CountedStatement => {
    const proxy = new Proxy(statement, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        if (key === "bind") return (...args: unknown[]) => wrapStatement(value.apply(target, args) as object, sql);
        return (...args: unknown[]) => {
          if (EXECUTE.has(String(key))) trips.push(short(sql));
          return value.apply(target, args) as unknown;
        };
      },
    });
    inner.set(proxy, { statement, sql });
    return proxy as unknown as CountedStatement;
  };

  const db = new Proxy(real as object, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      if (key === "prepare") return (sql: string) => wrapStatement(value.call(target, sql) as object, sql);
      if (key === "batch") {
        return (statements: object[]) => {
          const parts = statements.map((s) => inner.get(s) ?? { statement: s, sql: "?" });
          trips.push(`BATCH(${parts.length}) ${short(parts[0]?.sql ?? "")}`);
          return value.call(
            target,
            parts.map((p) => p.statement),
          ) as unknown;
        };
      }
      return (...args: unknown[]) => {
        if (key === "exec") trips.push(`EXEC ${short(String(args[0]))}`);
        return value.apply(target, args) as unknown;
      };
    },
  }) as unknown as D1Like;

  return { db, trips, reset: () => void (trips.length = 0) };
}
