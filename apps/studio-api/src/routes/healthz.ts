// Story 16.10: whether Studio works, for a check from outside (docs/running-a-studio.md). Open to everybody, so it says one
// word and nothing about why.
//
// It asks the database, but at most once in ASK_EVERY_MS in each running copy of the Worker: in between it gives the last
// answer. Requests may not wait for each other's database call in Workers, so those that come during the very first one ask
// too.
import { Hono } from "hono";
import type { StudioApiEnv } from "../blueprint-do.ts";

const ASK_EVERY_MS = 5_000;
const GIVE_UP_MS = 5_000;

export function createHealthzRoutes(now: () => number = Date.now, giveUpMs = GIVE_UP_MS) {
  const last = new WeakMap<object, { at: number; works: boolean | null }>();

  const databaseAnswers = async (db: StudioApiEnv["STUDIO_DB"]): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // sqlite_master is there in every database, also in one that has no tables yet.
      const asked = db
        .prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM sqlite_master LIMIT 1)")
        .first()
        .then((row) => row !== null);
      return await Promise.race([asked, new Promise<boolean>((resolve) => void (timer = setTimeout(() => resolve(false), giveUpMs)))]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  const router = new Hono<{ Bindings: StudioApiEnv }>();
  router.get("/healthz", async (c) => {
    const db = c.env.STUDIO_DB;
    const before = last.get(db);
    let works = before?.works ?? null;
    if (!before || works === null || now() - before.at >= ASK_EVERY_MS) {
      last.set(db, { at: now(), works }); // those that come now get the answer from before
      works = await databaseAnswers(db);
      last.set(db, { at: now(), works });
      if (!works) console.error("health check: the database does not answer");
    }
    return c.json({ status: works ? "ok" : "failing" }, works ? 200 : 503, { "cache-control": "no-store" });
  });
  return router;
}
