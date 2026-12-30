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

const shipsPreview = (what: string, remediation = "Deploy Preview first, then Production."): Refused => {
  const message = `Production gets what Preview runs, and ${what} is not what Preview runs. Nothing was deployed. ${remediation}`;
  return { ok: false, status: 409, error: { code: "PRODUCTION_SHIPS_PREVIEW", message, remediation } };
};

/** A promotion's plan, refused when Preview has nothing to promote, or runs another revision than the request names (`rev`). */
export function fromPreviewOnly<Planned extends { ok: true; current: { revision: number } } | { ok: false }>(
  preview: PromotedBuild | null,
  planned: Planned,
  rev?: number,
): Planned | Refused {
  if (!planned.ok) return planned;
  if (preview)
    return rev === undefined || rev === planned.current.revision
      ? planned
      : shipsPreview(`revision ${rev}`, `Preview runs revision ${planned.current.revision}: name that one, or deploy Preview first.`);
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
  return shipsPreview("the project's draft");
}
