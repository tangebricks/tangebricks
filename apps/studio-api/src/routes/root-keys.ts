// Story 16.10: where an operator (PX_PLATFORM_OPERATORS) sees whether an older root key is still needed, and moves what is
// sealed with it to the new one. What to do in which order is in docs/running-a-studio.md, "Keys". Answers hold counts and
// the names of settings, never a key or a value.
import { Hono } from "hono";
import { studioAuditLogStatements } from "../auth.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { asOperator, OPERATOR_LOG } from "../operator-log.ts";
import { appsToDeployAgain } from "../project-signing.ts";
import { oldKeysInUse, oldKeysSet, resealStoredValues } from "../root-keys.ts";
import type { ResealReport } from "../root-keys.ts";

async function answer(env: StudioApiEnv, report: ResealReport) {
  const appsToDeploy = await appsToDeployAgain(env);
  const sameAsNew = oldKeysInUse(env);
  const needed = [...report.stillNeeded, ...(appsToDeploy ? ["PX_TELEMETRY_SECRET_OLD"] : [])];
  const set = [...oldKeysSet(env), ...(appsToDeploy === null ? [] : ["PX_TELEMETRY_SECRET_OLD"])];
  return {
    ...report,
    stillNeeded: needed,
    /** Older keys that are set and that nothing uses any more. */
    notNeeded: set.filter((name) => !needed.includes(name) && !sameAsNew.includes(name)),
    /** The key under this name is still the current one: the new one is not set yet. */
    ...(sameAsNew.length > 0 ? { notReplacedYet: sameAsNew } : {}),
    ...(appsToDeploy === null ? {} : { appsToDeploy }),
  };
}

export function createKeyRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/admin/keys", (c) => asOperator(c, async () => c.json(await answer(c.env, await resealStoredValues(c.env, 0)))));

  router.post("/api/admin/keys/reseal", (c) =>
    asOperator(c, async (caller) => {
      const log = async (status: string, details: Record<string, unknown>) => {
        const entry = {
          orgId: OPERATOR_LOG,
          actorType: "human",
          actorId: caller.userId,
          action: "operator.reseal",
          status,
          request: c.req.raw,
          details,
        } as const;
        await c.env.STUDIO_DB.batch(await studioAuditLogStatements(c.env.STUDIO_DB, entry));
      };
      // It writes in many steps, so the log says first that it began: a run that is cut off is in it too.
      await log("started", {});
      const report = await resealStoredValues(c.env);
      await log("succeeded", { moved: report.moved, left: report.left, unreadable: report.unreadable });
      return c.json(await answer(c.env, report));
    }),
  );

  return router;
}
