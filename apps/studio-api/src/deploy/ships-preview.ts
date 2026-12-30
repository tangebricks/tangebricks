// Story 14.15: Production gets what Preview runs. Its plan shows Preview's build, so a request that would put anything
// else live is refused instead of shipping what nobody was shown.
import type { D1Like } from "@tangebricks/sdk";
import { listProjectDeployEnvironments } from "../security/token-vault.ts";
import { promotedFromPreview } from "./promoted-revision.ts";
import type { PromotedBuild } from "./promoted-revision.ts";

interface Refused {
  ok: false;
  status: 409;
  error: { code: "NOTHING_ON_PREVIEW" | "PRODUCTION_SHIPS_PREVIEW"; message: string; remediation: string };
}

/** The build Preview runs, or null when nothing was deployed there. */
export async function previewBuild(db: D1Like, orgId: string, projectId: string): Promise<PromotedBuild | null> {
  return promotedFromPreview((await listProjectDeployEnvironments(db, { orgId, projectId })).find((e) => e.envName === "preview"));
}

/** A promotion's plan, refused when Preview has nothing to promote. */
export function fromPreviewOnly<Planned extends { ok: boolean }>(preview: PromotedBuild | null, planned: Planned): Planned | Refused {
  if (!planned.ok || preview) return planned;
  const remediation = "Deploy Preview first, then promote it.";
  return {
    ok: false,
    status: 409,
    error: { code: "NOTHING_ON_PREVIEW", message: `Nothing is on Preview yet, so there is nothing to promote. ${remediation}`, remediation },
  };
}

/**
 * A direct deploy to Production, refused when the draft would build something else than Preview runs. With nothing on Preview
 * the plan shows the draft, and the draft ships.
 */
export function sameAsPreview<Planned extends { ok: true; buildHash: string } | { ok: false }>(
  preview: PromotedBuild | null,
  planned: Planned,
): Planned | Refused {
  if (!planned.ok || !preview || planned.buildHash === preview.buildHash) return planned;
  const remediation = "Deploy Preview first, then Production.";
  return {
    ok: false,
    status: 409,
    error: {
      code: "PRODUCTION_SHIPS_PREVIEW",
      message: `Production gets what Preview runs, and the project's draft is not what Preview runs. Nothing was deployed. ${remediation}`,
      remediation,
    },
  };
}
