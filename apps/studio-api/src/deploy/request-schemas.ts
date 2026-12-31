// Issue #218: parts of a request body that several deploy routes read (plan, deploy, promote, rollback, the move), moved from index.ts.
import { z } from "zod";

const fieldsOf = (issues: ReadonlyArray<z.core.$ZodIssue>) => [...new Set(issues.map((i) => i.path.join(".") || "body"))];

/** Story 6.1: the major brick upgrades a deploy acknowledges, as `<brick>@<major>` (or the exact `<brick>@<x.y.z>`). */
export const AcknowledgeUpgradesSchema = z
  .array(
    z
      .string()
      .max(140)
      .regex(/^[a-z][a-z0-9-]*@\d+(\.\d+\.\d+)?$/),
  )
  .max(64);

export const ConfirmTimedJobsSchema = z.array(z.string().max(300)).max(200).optional(); // story 14.54, deploy/timed-jobs.ts

/** The answer to a body that does not fit: it names the fields. `did` says that nothing was done. */
export function refusedBody(code: string, issues: ReadonlyArray<z.core.$ZodIssue>, did: string) {
  const what = issues.map((i) => `${i.path.join(".") || "body"} (${i.message})`).join(", ");
  return { error: { code, message: `Studio could not read this in the request: ${what}. ${did}`, fields: fieldsOf(issues), issues } };
}

/**
 * Story 14.55: the body of a plan, deploy or promotion. No body is fine; one that does not fit is refused, never left out: the
 * request would go ahead without what it was sent. Answer `refused` only after the access check, which `orgId` is for.
 */
export async function readDeployBody<T>(req: { text(): Promise<string> }, schema: z.ZodType<T>) {
  const text = await req.text().catch(() => null);
  let raw: unknown;
  let broken = text === null;
  try {
    if (text?.trim()) raw = JSON.parse(text) ?? undefined; // `null` says nothing, like no body
  } catch {
    broken = true;
  }
  const parsed = schema.safeParse(raw);
  const issues = broken ? [{ code: "custom" as const, path: [], message: "not valid JSON", input: undefined }] : (parsed.error?.issues ?? []);
  const named = (raw as { orgId?: unknown } | undefined)?.orgId;
  return {
    raw,
    data: parsed.data,
    orgId: typeof named === "string" && named ? named : undefined,
    refused: issues.length > 0 ? refusedBody("INVALID_DEPLOY_BODY", issues, "Nothing was planned or deployed.") : null,
  };
}
