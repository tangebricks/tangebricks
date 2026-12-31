import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { requireNotSuspended, requireWorkspaceId, workspaceMiddleware } from "@tangebricks/multi-workspace/middleware";
import type { WorkspaceEnv } from "@tangebricks/multi-workspace/middleware";

/** `identity` is yours: it verifies the session or token and sets `user` to `{ uid }`. */
export function createApp(identity: MiddlewareHandler<WorkspaceEnv>): Hono<WorkspaceEnv> {
  const app = new Hono<WorkspaceEnv>();
  // The order matters: who is calling, then whether they are a member, then whether the workspace may work.
  app.use("/v1/notes", identity, workspaceMiddleware, requireNotSuspended);

  app.get("/v1/notes", async (c) => {
    const workspace = requireWorkspaceId(c);
    if ("failure" in workspace) return workspace.failure;
    const { results } = await c.env.DB.prepare("SELECT id, text FROM notes WHERE workspace_id = ? ORDER BY id")
      .bind(workspace.workspaceId)
      .all<{ id: string; text: string }>();
    return c.json({ notes: results });
  });
  return app;
}
