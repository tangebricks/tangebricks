// Story 14.15: Production gets what Preview runs. Its plan shows Preview's build, so a request that would put anything
// else live is refused instead of shipping what nobody was shown.
import type { D1Like } from "@tangebricks/sdk";
import { listProjectDeployEnvironments } from "../security/token-vault.ts";
import { promotedFromPreview } from "./promoted-revision.ts";
import type { PromotedBuild } from "./promoted-revision.ts";

interface Refused {
  ok: false;
  status: 409;
  error: { code: "NOTHING_ON_PREVIEW" | "PRODUCTION_SHIPS_PREVIEW" | "REVISION_NOT_DRAFT"; message: string; remediation: string };
}

/** The build Preview runs, or null when nothing was deployed there. */
export async function previewBuild(db: D1Like, orgId: string, projectId: string): Promise<PromotedBuild | null> {
  return promotedFromPreview((await listProjectDeployEnvironments(db, { orgId, projectId })).find((e) => e.envName === "preview"));
}

const shipsPreview = (what: string, remediation = "Deploy Preview first, then Production."): Refused => {
  const message = `Production gets what Preview runs, and ${what} is not what Preview runs. Nothing was deployed. ${remediation}`;
  return { ok: false, status: 409, error: { code: "PRODUCTION_SHIPS_PREVIEW", message, remediation } };
};

/** The revision a request names, under either of its two names. */
export type NamedRevision = { rev?: number | undefined; revision?: number | undefined } | undefined;

/** Story 14.55: a request that names another revision than would ship is refused; an earlier one is not built again. */
export function refuseOtherRevision(named: NamedRevision, ships: number, fromPreview: boolean): Refused | null {
  const other = [named?.rev, named?.revision].find((r) => r !== undefined && r !== ships);
  if (other === undefined) return null;
  if (fromPreview) return shipsPreview(`revision ${other}`, `Preview runs revision ${ships}: name that one, or deploy Preview first.`);
  const remediation = `Name r${ships} or no revision. To ship an earlier one, restore it in History first, or roll back to its deployment.`;
  const message = `The project's draft is r${ships}, and a deploy ships the draft, not r${other}. Nothing was deployed. ${remediation}`;
  return { ok: false, status: 409, error: { code: "REVISION_NOT_DRAFT", message, remediation } };
}

/** A promotion's plan, refused when Preview has nothing to promote, or runs another revision than the request names. */
export function fromPreviewOnly<Planned extends { ok: true; current: { revision: number } } | { ok: false }>(
  preview: PromotedBuild | null,
  planned: Planned,
  named?: NamedRevision,
): Planned | Refused {
  if (!planned.ok) return planned;
  if (preview) return refuseOtherRevision(named, planned.current.revision, true) ?? planned;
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
