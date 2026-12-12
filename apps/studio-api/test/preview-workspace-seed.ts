// Story 1.17: a Studio run, `/run` or Test Step may name only one of the project's own preview workspaces. A named
// workspace counts when the project's data store holds it, or when the project's own runs already name it. A test that
// runs in a named workspace before its data store holds any workspace first records an earlier run of the project there.
import type { D1Like } from "@tangebricks/sdk";
import { upsertRunRecord } from "@tangebricks/telemetry";

export async function seedPreviewWorkspace(studioDb: D1Like, project: string, ...workspaceIds: string[]): Promise<void> {
  for (const workspaceId of workspaceIds) {
    await upsertRunRecord(
      studioDb,
      {
        runId: `run_seed_${project}_${workspaceId}_${crypto.randomUUID().slice(0, 8)}`,
        workflowId: "wf_preview_workspace_seed",
        revision: 0,
        triggerType: "manual",
        workspaceId,
        status: "succeeded",
        durationMs: 0,
        retries: 0,
        startedAt: new Date().toISOString(),
      },
      { projectId: project },
    );
  }
}
