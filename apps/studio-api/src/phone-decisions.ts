// Story 12.5 (AD-9, AD-12, AD-13; epic 12 Notes, 2026-12-10): a risky Inbox item is reject-only on the phone.
//
// What this enforces, and what it does not. The phone UI marks its own accepts and approves with one request header
// (`x-studio-client: phone`), and studio-api refuses a marked accept of a risky suggested change, or a marked approve of
// a risky approval request, with 403 RISKY_NEEDS_DESKTOP, audited. So the phone UI never accepts or approves a risky
// item, even when its client-side decision bar has a bug. The header is sent by the client, so a request that leaves it
// out is treated as coming from a computer: this is not a security boundary against the signed-in person, who may
// accept or approve the same item on a computer anyway. The rule is about review quality (read the full plan on a big
// screen), not authorization. Authorization stays where it was: the handlers call this after their own sign-in,
// reviewer and role checks, so an MCP token (which can never accept or approve) or a viewer is refused there first.
//
// Reject is never checked. The risk is the server's own (the one the Inbox shows), never the client's. When it can't be
// determined (the blueprint or the deploy environments can't be read, or the stored item has no risk), a marked request
// fails closed: it is refused as risky.

import type { InboxRisk } from "@tangebricks/blueprint";
import type { D1Like } from "@tangebricks/sdk";
import { readApprovalRequest } from "./approvals.ts";
import { recordStudioAuditLog } from "./auth.ts";
import type { AuthorAttribution } from "./blueprint-do.ts";
import { listProjectDeployEnvironments } from "./security/token-vault.ts";

/** The header the phone sets on its accepts and approves (studio-web api.ts). */
const STUDIO_CLIENT_HEADER = "x-studio-client";
/** The header's value from the phone. */
const PHONE_CLIENT = "phone";

const RISKY_NEEDS_DESKTOP = "RISKY_NEEDS_DESKTOP";

export interface PhoneRefusalBody {
  error: { code: typeof RISKY_NEEDS_DESKTOP; message: string; remediation: string; reasons: string[] };
}

/** Whether a request is marked as the phone UI's (a client header, so it marks the UI's requests and proves nothing). */
function isPhoneMarked(request: Request): boolean {
  return request.headers.get(STUDIO_CLIENT_HEADER)?.trim().toLowerCase() === PHONE_CLIENT;
}

interface PhoneCheck {
  db: D1Like;
  request: Request;
  orgId: string;
  project: string;
  actor: AuthorAttribution;
}

function refusal(kind: "suggested change" | "approval request", risk: InboxRisk): PhoneRefusalBody {
  return {
    error: {
      code: RISKY_NEEDS_DESKTOP,
      message: `This ${kind} is risky, so it can only be rejected on the phone.`,
      remediation: "Open the item on a computer to review it in full, or reject it here.",
      reasons: [...risk.reasons],
    },
  };
}

async function audit(check: PhoneCheck, action: string, details: Record<string, unknown>): Promise<void> {
  await recordStudioAuditLog(check.db, {
    orgId: check.orgId,
    projectId: check.project,
    actorType: check.actor.type,
    actorId: check.actor.id,
    action,
    status: "forbidden",
    details: { code: RISKY_NEEDS_DESKTOP, client: PHONE_CLIENT, ...details },
  });
}

/** A Durable Object stub of the project's blueprint (only its fetch is used). */
interface BlueprintReader {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/** The risk used when it can't be determined: a marked request then fails closed. */
const UNKNOWN_RISK: InboxRisk = { level: "risky", reasons: ["Studio couldn't check how risky this is"] };

/** Whether production is live (as the Inbox listing reads it), or null when the environments can't be read. */
async function liveProduction(check: PhoneCheck): Promise<boolean | null> {
  try {
    const environments = await listProjectDeployEnvironments(check.db, { orgId: check.orgId, projectId: check.project });
    return environments.some((e) => e.envName === "production" && e.deployedRev !== null && e.deployedRev !== undefined);
  } catch {
    return null;
  }
}

/** The suggestion's risk as the Inbox shows it; UNKNOWN_RISK when it can't be read; null when there is no such item. */
async function proposalRisk(check: PhoneCheck & { blueprint: BlueprintReader; proposalId: string }): Promise<InboxRisk | null> {
  // The same read as the proposals listing: an item stored before story 8.2 is described with the real live-production
  // answer (and backfilled with it, as the listing does). Without that answer the risk is unknown.
  const live = await liveProduction(check);
  if (live === null) return UNKNOWN_RISK;
  const url = new URL("http://blueprint-do/proposals");
  url.searchParams.set("project", check.project);
  url.searchParams.set("proposalId", check.proposalId);
  url.searchParams.set("liveProduction", live ? "1" : "0");
  try {
    const res = await check.blueprint.fetch(url.toString(), { method: "GET" });
    // No such suggestion: the accept itself answers 404, as it would from a computer.
    if (res.status === 404) return null;
    if (!res.ok) return UNKNOWN_RISK;
    const risk = ((await res.json()) as { proposal?: { risk?: InboxRisk } }).proposal?.risk;
    return risk?.level === "normal" || risk?.level === "risky" ? risk : UNKNOWN_RISK;
  } catch {
    return UNKNOWN_RISK;
  }
}

/**
 * The refusal of a phone-marked accept of a risky suggested change (audited), or null: the request is not marked, the
 * suggestion is normal, or there is no such suggestion. An unknown risk is refused (fails closed).
 */
export async function phoneAcceptRefusal(check: PhoneCheck & { blueprint: BlueprintReader; proposalId: string }): Promise<PhoneRefusalBody | null> {
  if (!isPhoneMarked(check.request)) return null;
  const risk = await proposalRisk(check);
  if (!risk || risk.level === "normal") return null;
  await audit(check, "project.proposal.accept", { proposalId: check.proposalId, ...(risk === UNKNOWN_RISK ? { riskUnknown: true } : {}) });
  return refusal("suggested change", risk);
}

/** The refusal of a phone-marked approve of a risky approval request (audited), or null (see phoneAcceptRefusal). */
export async function phoneApproveRefusal(check: PhoneCheck & { approvalId: string }): Promise<PhoneRefusalBody | null> {
  if (!isPhoneMarked(check.request)) return null;
  let risk: InboxRisk | null;
  try {
    const approval = await readApprovalRequest(check.db, check.orgId, check.project, check.approvalId);
    // No such request: the decision itself answers 404, as it would from a computer.
    risk = approval ? (approval.risk?.level === "normal" || approval.risk?.level === "risky" ? approval.risk : UNKNOWN_RISK) : null;
  } catch {
    risk = UNKNOWN_RISK;
  }
  if (!risk || risk.level === "normal") return null;
  await audit(check, "project.approval.approve", { approvalId: check.approvalId, ...(risk === UNKNOWN_RISK ? { riskUnknown: true } : {}) });
  return refusal("approval request", risk);
}
