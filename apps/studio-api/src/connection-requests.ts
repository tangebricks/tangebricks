// Issue #218: a project's connection requests, closed when a secret is sealed or bound.
import type { D1Like } from "@tangebricks/sdk";

/** Marks the project's pending connection requests for these apps connected. A request keeps its app in lower case. */
export async function resolveConnectionRequests(db: D1Like, project: string, apps: readonly string[], nowIso: string): Promise<void> {
  for (const app of new Set(apps.map((name) => name.trim().toLowerCase()))) {
    await db
      .prepare(
        "UPDATE studio_connection_requests SET status = 'connected', resolved_at = ? WHERE project_id = ? AND app = ? AND status = 'pending_user_consent'",
      )
      .bind(nowIso, project, app)
      .run();
  }
}
