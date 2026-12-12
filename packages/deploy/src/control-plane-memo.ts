// Story 11.26: reads one HTTP control-plane client keeps for its own lifetime, so one deploy does not ask Cloudflare the same
// thing twice. Only on when the client is made for one request (HttpControlPlaneOptions.keepReads; Studio makes one client per
// deploy, rollback or drift check), so nothing here outlives the request; off, every read goes to Cloudflare. What is kept, and
// what forgets it:
// - the account's workers.dev subdomain (account-wide, changed only in the dashboard);
// - the account's D1 databases as last listed in full, plus every database this client found or created by id, updated by
//   this client's own creates and deletes;
// - the account's queues as last listed, updated by this client's own creates and dropped on a delete;
// - a Worker's version list, dropped by every write this client makes to that Worker (upload, secret put or delete, delete).
// Only this client's own writes change what it keeps: a change made elsewhere during the same request is not seen, which is
// the same window the old code had between its read and its write.

interface MemoDatabase {
  uuid: string;
  name: string;
}
interface MemoQueue {
  id: string;
  name: string;
}

export interface ControlPlaneMemo {
  subdomain(accountId: string, read: () => Promise<string | null>): Promise<string | null>;
  /** The full database list this client last read for the account, or undefined. */
  databases(accountId: string): MemoDatabase[] | undefined;
  setDatabases(accountId: string, list: readonly MemoDatabase[]): void;
  /** A database this client found or created, by its id. */
  databaseById(accountId: string, uuid: string): MemoDatabase | undefined;
  rememberDatabase(accountId: string, db: MemoDatabase): void;
  forgetDatabase(accountId: string, uuid: string): void;
  queues(accountId: string): MemoQueue[] | undefined;
  setQueues(accountId: string, list: readonly MemoQueue[]): void;
  addQueue(accountId: string, queue: MemoQueue): void;
  forgetQueues(accountId: string): void;
  versions<T>(accountId: string, scriptName: string, read: () => Promise<T>): Promise<T>;
  forgetScript(accountId: string, scriptName: string): void;
}

/** Keeps nothing: every read goes to Cloudflare (a long-lived client). */
const PASS_THROUGH: ControlPlaneMemo = {
  subdomain: (_accountId, read) => read(),
  databases: () => undefined,
  setDatabases: () => {},
  databaseById: () => undefined,
  rememberDatabase: () => {},
  forgetDatabase: () => {},
  queues: () => undefined,
  setQueues: () => {},
  addQueue: () => {},
  forgetQueues: () => {},
  versions: (_accountId, _scriptName, read) => read(),
  forgetScript: () => {},
};

export function createControlPlaneMemo(options: { enabled: boolean }): ControlPlaneMemo {
  if (!options.enabled) return PASS_THROUGH;
  const subdomains = new Map<string, Promise<string | null>>();
  const databaseLists = new Map<string, MemoDatabase[]>();
  const databaseIds = new Map<string, MemoDatabase>();
  const queueLists = new Map<string, MemoQueue[]>();
  const versionLists = new Map<string, Promise<unknown>>();
  const key = (...parts: string[]) => parts.join("\u0000");

  return {
    subdomain(accountId, read) {
      let kept = subdomains.get(accountId);
      if (!kept) {
        kept = read();
        subdomains.set(accountId, kept);
        kept.catch(() => subdomains.delete(accountId)); // a failed read is asked again
      }
      return kept;
    },
    databases: (accountId) => databaseLists.get(accountId),
    setDatabases(accountId, list) {
      databaseLists.set(
        accountId,
        list.map((d) => ({ uuid: d.uuid, name: d.name })),
      );
      for (const d of list) databaseIds.set(key(accountId, d.uuid), { uuid: d.uuid, name: d.name });
    },
    databaseById: (accountId, uuid) => databaseIds.get(key(accountId, uuid)),
    rememberDatabase(accountId, db) {
      databaseIds.set(key(accountId, db.uuid), { uuid: db.uuid, name: db.name });
      const list = databaseLists.get(accountId);
      if (list && !list.some((d) => d.uuid === db.uuid)) list.push({ uuid: db.uuid, name: db.name });
    },
    forgetDatabase(accountId, uuid) {
      databaseIds.delete(key(accountId, uuid));
      const list = databaseLists.get(accountId);
      if (list)
        databaseLists.set(
          accountId,
          list.filter((d) => d.uuid !== uuid),
        );
    },
    queues: (accountId) => queueLists.get(accountId),
    setQueues(accountId, list) {
      queueLists.set(
        accountId,
        list.map((q) => ({ id: q.id, name: q.name })),
      );
    },
    addQueue(accountId, queue) {
      queueLists.get(accountId)?.push({ id: queue.id, name: queue.name });
    },
    forgetQueues(accountId) {
      queueLists.delete(accountId);
    },
    versions<T>(accountId: string, scriptName: string, read: () => Promise<T>): Promise<T> {
      const k = key(accountId, scriptName);
      let kept = versionLists.get(k) as Promise<T> | undefined;
      if (!kept) {
        kept = read();
        versionLists.set(k, kept);
        kept.catch(() => versionLists.delete(k));
      }
      return kept;
    },
    forgetScript(accountId, scriptName) {
      versionLists.delete(key(accountId, scriptName));
    },
  };
}
