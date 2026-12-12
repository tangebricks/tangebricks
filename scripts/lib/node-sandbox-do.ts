import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { SandboxDO } from "../../apps/studio-api/src/sandbox-do.ts";

// Story 8.15: Studio's SANDBOX_DO namespace for an in-process run under Node (the e2e backend, scripts/lib/studio-node-env.ts):
// the real SandboxDO class over node:sqlite (its SQL storage) and a Map (its key-value storage). Calls reach the object
// directly, as RPC does in workerd. Alarms are recorded, never fired: a local run ends long before a sandbox expires.

/**
 * A real Durable Object's `sql.exec` refuses transaction control and attaching databases (transactions go through
 * `ctx.storage.transactionSync`); this stand-in refuses them too, so code that works here works on Cloudflare.
 */
const REFUSED_SQL = /^(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|ATTACH|DETACH)\b/i;

function leadingKeywordOf(query: string): string {
  return query.replace(/^(?:\s+|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)*/, "");
}

export interface NodeSandboxNamespaceOptions {
  /** Called on every key-value write (put) and delete of any object's storage: tests count writes with it. */
  onStorageWrite?: (objectName: string, key: string, kind: "put" | "delete") => void;
}

interface NodeSandboxObject {
  instance: SandboxDO;
  sqlite: DatabaseSync;
}

export function createNodeSandboxDurableObjectNamespace(options: NodeSandboxNamespaceOptions = {}): {
  namespace: DurableObjectNamespace;
  closeAll(): void;
} {
  const objects = new Map<string, NodeSandboxObject>();

  const objectFor = (name: string): SandboxDO => {
    const existing = objects.get(name);
    if (existing) return existing.instance;
    const sqlite = new DatabaseSync(":memory:");
    const kv = new Map<string, unknown>();
    let alarm: number | null = null;
    let txDepth = 0;
    const sql = {
      exec(query: string, ...bindings: unknown[]) {
        if (REFUSED_SQL.test(leadingKeywordOf(query))) {
          throw new Error(`not authorized: a Durable Object's sql.exec refuses "${leadingKeywordOf(query).split(/\s/)[0]}" (use ctx.storage.transactionSync)`);
        }
        const rows = sqlite
          .prepare(query)
          .all(...(bindings as SQLInputValue[]))
          .map((row) => ({ ...row }));
        return { toArray: () => rows };
      },
      get databaseSize(): number {
        const pages = sqlite.prepare("PRAGMA page_count").get() as { page_count: number };
        const size = sqlite.prepare("PRAGMA page_size").get() as { page_size: number };
        return Number(pages.page_count) * Number(size.page_size);
      },
    };
    const ctx = {
      id: { toString: () => name, equals: (other: { toString(): string }) => other.toString() === name, name },
      storage: {
        sql,
        transactionSync<T>(closure: () => T): T {
          const outer = txDepth === 0;
          if (outer) sqlite.exec("BEGIN");
          txDepth += 1;
          try {
            const result = closure();
            txDepth -= 1;
            if (outer) sqlite.exec("COMMIT");
            return result;
          } catch (error) {
            txDepth -= 1;
            if (outer) sqlite.exec("ROLLBACK");
            throw error;
          }
        },
        async get<T>(key: string): Promise<T | undefined> {
          return kv.has(key) ? (structuredClone(kv.get(key)) as T) : undefined;
        },
        async put(key: string, value: unknown): Promise<void> {
          options.onStorageWrite?.(name, key, "put");
          kv.set(key, structuredClone(value));
        },
        async delete(key: string): Promise<boolean> {
          options.onStorageWrite?.(name, key, "delete");
          return kv.delete(key);
        },
        async deleteAll(): Promise<void> {
          kv.clear();
          const schema = sqlite.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('view', 'table') AND name NOT LIKE 'sqlite_%'").all() as Array<{
            type: string;
            name: string;
          }>;
          for (const item of schema.filter((s) => s.type === "view")) sqlite.exec(`DROP VIEW IF EXISTS "${item.name}"`);
          for (const item of schema.filter((s) => s.type === "table")) sqlite.exec(`DROP TABLE IF EXISTS "${item.name}"`);
        },
        async getAlarm(): Promise<number | null> {
          return alarm;
        },
        async setAlarm(when: number | Date): Promise<void> {
          alarm = typeof when === "number" ? when : when.getTime();
        },
        async deleteAlarm(): Promise<void> {
          alarm = null;
        },
      },
      blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
      acceptWebSocket() {},
      getWebSockets: () => [],
    } as unknown as DurableObjectState;
    const instance = new SandboxDO(ctx, {});
    objects.set(name, { instance, sqlite });
    return instance;
  };

  const namespace = {
    idFromName: (name: string) =>
      ({ toString: () => name, equals: (other: { toString(): string }) => other.toString() === name, name }) as unknown as DurableObjectId,
    get: (id: DurableObjectId) => objectFor((id as unknown as { name?: string }).name ?? id.toString()) as unknown as DurableObjectStub,
  } as unknown as DurableObjectNamespace;

  return {
    namespace,
    closeAll() {
      for (const { sqlite } of objects.values()) sqlite.close();
      objects.clear();
    },
  };
}
