// Story 11.20 (R16): what the "moved to your account" banner may say after a sandbox → BYOC promote, from the promote
// answer only. A field the answer leaves out is unknown: the banner says "unknown" or leaves the claim out, and never
// shows success (or failure) the answer did not report.

export interface PromotedByocFacts {
  buildHash: string;
  sandboxBuildHash: string;
  byocBuildHash: string;
  url: string;
  /** null: the answer did not say. */
  oldSandboxDestroyed: boolean | null;
  /** null: the answer did not say. */
  assembleCalledDuringPromote: boolean | null;
  /** The move worked, but not everything Studio keeps about it could be saved. */
  notRecorded?: true;
}

const said = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

export function promotedByocFacts(answer: {
  buildHash: string;
  sandboxBuildHash: string;
  byocBuildHash?: string | undefined;
  byocDeploy?: { url?: string | undefined } | null | undefined;
  oldSandboxDestroyed?: unknown;
  assembleCalledDuringPromote?: unknown;
  notRecorded?: unknown;
}): PromotedByocFacts {
  return {
    buildHash: answer.buildHash,
    sandboxBuildHash: answer.sandboxBuildHash,
    byocBuildHash: answer.byocBuildHash ?? answer.buildHash,
    url: answer.byocDeploy?.url ?? "",
    oldSandboxDestroyed: said(answer.oldSandboxDestroyed),
    assembleCalledDuringPromote: said(answer.assembleCalledDuringPromote),
    ...(answer.notRecorded === true ? { notRecorded: true as const } : {}),
  };
}

/** The banner's word for whether the old sandbox is gone. */
export function sandboxDestroyedWord(facts: Pick<PromotedByocFacts, "oldSandboxDestroyed">): "true" | "false" | "unknown" {
  return facts.oldSandboxDestroyed === null ? "unknown" : facts.oldSandboxDestroyed ? "true" : "false";
}

/** Whether the promote built again ("rebuilt"), reused the sandbox's build ("reused"), or did not say (null: no claim). */
export function promotedBuildClaim(facts: Pick<PromotedByocFacts, "assembleCalledDuringPromote">): "rebuilt" | "reused" | null {
  return facts.assembleCalledDuringPromote === null ? null : facts.assembleCalledDuringPromote ? "rebuilt" : "reused";
}
