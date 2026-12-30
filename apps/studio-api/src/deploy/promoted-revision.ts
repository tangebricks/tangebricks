// Story 14.43: a promotion ships a build that already runs somewhere (on Preview, or in the sandbox). What else its plan
// needs (entities, crons, queues, secrets, workflows, graphs) comes from the revision that build was made from, never from
// the draft, which may have moved on.
import type { D1Like } from "@tangebricks/sdk";
import { computeBlueprintCodeHash, computeBlueprintGraphHash } from "@tangebricks/blueprint";
import type { ProjectStatePayload } from "../blueprint-do.ts";

/** The build a promotion ships, and the revision recorded where it runs now. */
export interface PromotedBuild {
  from: "preview" | "sandbox";
  buildHash: string;
  revision: number | null;
}

interface PromotionRefused {
  ok: false;
  status: 409;
  error: { code: "PROMOTED_REVISION_UNREADABLE"; message: string; remediation: string };
}

/** What Preview runs, or null when nothing was deployed there. */
export const promotedFromPreview = (preview: { buildHash?: string | null; deployedRev?: number | null } | null | undefined): PromotedBuild | null =>
  preview?.buildHash ? { from: "preview", buildHash: preview.buildHash, revision: preview.deployedRev ?? null } : null;

const placeOf = (from: PromotedBuild["from"]) => (from === "preview" ? "Preview" : "the sandbox");

function unreadable({ from, revision }: PromotedBuild, why: string): PromotionRefused {
  const place = placeOf(from);
  const remediation = from === "preview" ? "Deploy Preview again, then promote it." : "Deploy the sandbox again, then move it.";
  return {
    ok: false,
    status: 409,
    error: {
      code: "PROMOTED_REVISION_UNREADABLE",
      message: `Studio can't tell what ${place} runs${revision === null ? "" : ` (revision ${revision})`}: ${why}. Nothing was deployed. ${remediation}`,
      remediation,
    },
  };
}

type Stub = { fetch(url: string, init?: RequestInit): Promise<Response> };

/** A kept revision, or null when it is not kept or can't be replayed. */
async function keptRevision(stub: Stub, project: string, revision: number, head: ProjectStatePayload): Promise<ProjectStatePayload | null> {
  if (revision === head.revision) return head;
  try {
    const res = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}&revision=${revision}`, { method: "GET" });
    return res.ok ? ((await res.json()) as ProjectStatePayload) : null;
  } catch (cause) {
    console.error(`revision ${revision} of ${project} can't be read:`, cause instanceof Error ? cause.message : cause);
    return null;
  }
}

/** Everything a plan reads from a blueprint: bricks, entities, identity, secret refs and integrations, and the graphs. */
const samePlanInputs = (a: ProjectStatePayload, b: ProjectStatePayload) =>
  computeBlueprintCodeHash(a.state) === computeBlueprintCodeHash(b.state) && computeBlueprintGraphHash(a.state) === computeBlueprintGraphHash(b.state);

/**
 * The blueprint a promoted build was made from: the revision recorded where the build runs, held against the content
 * recorded with the build. When a later revision gave the same build, the build's row names that one: then both are read
 * and must say the same. Anything else is refused; the draft never stands in.
 */
export async function promotedRevision(
  db: D1Like,
  stub: Stub,
  project: string,
  promoted: PromotedBuild,
  head: ProjectStatePayload,
): Promise<{ ok: true; current: ProjectStatePayload } | PromotionRefused> {
  if (promoted.revision === null) return unreadable(promoted, "no revision is on record for it");
  const row = await db
    .prepare("SELECT revision, semantic_hash FROM builds WHERE build_hash = ? AND project_id = ? LIMIT 1")
    .bind(promoted.buildHash, project)
    .first<{ revision: number; semantic_hash: string }>();
  if (!row) return unreadable(promoted, "its build is no longer kept");
  const current = await keptRevision(stub, project, promoted.revision, head);
  if (!current) return unreadable(promoted, "that revision can't be read any more");
  if (current.semanticHash === row.semantic_hash) return { ok: true, current };
  const builtFrom = Number(row.revision) === promoted.revision ? null : await keptRevision(stub, project, Number(row.revision), head);
  if (builtFrom?.semanticHash === row.semantic_hash && samePlanInputs(current, builtFrom)) return { ok: true, current };
  return unreadable(promoted, "its build was made from other content than that revision has now");
}
