// Story 14.15: what a person confirmed is what ships. A plan answers `shown`: the build, its revision, the account it goes to
// and the migrations it runs. The deploy that follows sends it back, and is refused when it would do something else.
import { sha256Hex } from "@tangebricks/assembler";
import { z } from "zod";
import { summarizePlanMigrations } from "../approvals.ts";

const ShownPlanSchema = z.object({
  buildHash: z.string().min(1),
  revision: z.number().int().nullable().optional(),
  accountId: z.string().optional(),
  /** One hash over the name and the SQL of every migration. */
  migrations: z.string().optional(),
});
type ShownPlan = z.infer<typeof ShownPlanSchema>;

interface Planned {
  ok: true;
  buildHash: string;
  current: { revision: number };
  envRecord: { target: { accountId: string } };
  plan: { d1: { pendingMigrations: string[]; pendingMigrationSql: Record<string, string>; destructiveWarnings: ReadonlyArray<{ migrationName: string }> } };
}

interface Refused {
  ok: false;
  status: 409;
  error: { code: "PLAN_OUTDATED"; message: string; remediation: string };
}

/** What a plan shows, for the request that carries it out. */
export async function shownPlanOf({
  buildHash,
  current,
  envRecord,
  plan,
}: Planned): Promise<{ buildHash: string; revision: number; accountId: string; migrations: string }> {
  const migrations = await summarizePlanMigrations({
    pendingMigrations: plan.d1.pendingMigrations,
    pendingMigrationSql: plan.d1.pendingMigrationSql,
    destructiveNames: plan.d1.destructiveWarnings.map((w) => w.migrationName),
  });
  return { buildHash, revision: current.revision, accountId: envRecord.target.accountId, migrations: await sha256Hex(JSON.stringify(migrations)) };
}

const CHANGED: Record<keyof ShownPlan, string> = {
  buildHash: "another build would go live now",
  revision: "another revision would go live now",
  accountId: "it would go to another Cloudflare account now",
  migrations: "its database changes are not the same any more",
};

/**
 * A refusal when the request (its body as it came) says what was shown and that is not what would happen. A request that says
 * nothing passes: older clients send none, and an agent's is held to its approval. One that can't be read is refused.
 */
function refuseUnseen(body: unknown, now: ShownPlan, again: { what: string; how: string }): Refused | null {
  if (typeof body !== "object" || body === null || !("shown" in body)) return null;
  const shown = ShownPlanSchema.safeParse(body.shown);
  const changed = shown.success ? (Object.keys(CHANGED) as Array<keyof ShownPlan>).find((k) => shown.data[k] !== undefined && shown.data[k] !== now[k]) : null;
  if (changed === undefined) return null;
  const why = changed === null ? "the request does not say what was shown in a way Studio can read" : CHANGED[changed];
  const message = `This is not what ${again.what}: ${why}. Nothing was changed. ${again.how}`;
  return { ok: false, status: 409, error: { code: "PLAN_OUTDATED", message, remediation: again.how } };
}

/** A deploy's or promotion's plan, refused when it is not the one the request was made for. */
export async function asShown<P extends Planned | { ok: false }>(body: unknown, planned: P): Promise<P | Refused> {
  if (!planned.ok) return planned;
  const again = { what: "the plan showed", how: "Look at the new plan, then deploy." };
  return refuseUnseen(body, await shownPlanOf(planned as Extract<P, Planned>), again) ?? planned;
}

/** The answer to a move whose sandbox does not run what it ran when the move was opened; null when it does. */
export function refuseUnseenMove(body: unknown, sandbox: { buildHash: string; revision: number | null }): Response | null {
  const refused = refuseUnseen(body, sandbox, { what: "the sandbox ran when you opened the move", how: "Look at the sandbox, then move it." });
  return refused && Response.json({ ok: false, error: refused.error }, { status: refused.status });
}
