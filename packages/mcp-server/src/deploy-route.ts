import type { StudioRequestFn } from "./tools.ts";

export interface StudioAnswer {
  ok: boolean;
  body: Record<string, unknown>;
}

/**
 * Story 14.15: runs a deploy the way Studio plans it. Production's plan is of what Preview runs, so a production deploy is a
 * promotion; only then may Production get the secrets Studio made for Preview, and the approval names them. With nothing on
 * Preview the plan is of the draft, and the draft is deployed directly.
 */
export async function runPlannedDeploy(studioRequest: StudioRequestFn, project: string, env: string, body: Record<string, unknown>): Promise<StudioAnswer> {
  const send = async (route: "deploy" | "promote"): Promise<StudioAnswer> => {
    const res = await studioRequest(`/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: res.ok, body: (await res.json()) as Record<string, unknown> };
  };
  if (env !== "production") return send("deploy");
  const promoted = await send("promote");
  const code = (promoted.body.error as { code?: unknown } | undefined)?.code;
  return code === "NOTHING_ON_PREVIEW" ? send("deploy") : promoted;
}
