// Issue #218: the blueprint client an MCP tool gets, held to the caller's organization and role, moved from index.ts.
import { createDurableObjectBlueprintClient } from "@tangebricks/mcp-server";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { refusalAsIssues } from "../project-claim.ts";
import type { BlueprintClient } from "@tangebricks/mcp-server";
import type { StudioOrgRole } from "../auth.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";

export function createOrgScopedBlueprintClient(env: StudioApiEnv, orgId: string, role: StudioOrgRole, create: boolean): BlueprintClient {
  const baseClient = createDurableObjectBlueprintClient(env.BLUEPRINT_DO);
  return {
    getProject: (project, revision) => baseClient.getProject(project, revision),
    async applyOps(input) {
      const stub = getBlueprintStub(env, input.project);
      const res = await stub.fetch("http://blueprint-do/ops", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-studio-caller-role": role,
        },
        body: JSON.stringify({
          ...input,
          orgId,
          callerRole: role,
          create,
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status === 200) {
        return {
          ok: true,
          status: 200,
          data: body as unknown as Awaited<ReturnType<BlueprintClient["applyOps"]>> & {
            ok: true;
          } extends { data: infer D }
            ? D
            : never,
        };
      }
      if (res.status === 409 && (body.error as { code?: string } | undefined)?.code === "CONFLICT") {
        return {
          ok: false,
          status: 409,
          error: body.error as never,
        };
      }
      return {
        ok: false,
        status: 422,
        error: refusalAsIssues(body.error) as never,
      };
    },
    async revertToRevision(input) {
      const stub = getBlueprintStub(env, input.project);
      const res = await stub.fetch("http://blueprint-do/revert", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-studio-caller-role": role,
        },
        body: JSON.stringify({
          ...input,
          orgId,
          callerRole: role,
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status === 200) {
        return {
          ok: true,
          status: 200,
          data: body as never,
        };
      }
      if (res.status === 409 && (body.error as { code?: string } | undefined)?.code === "CONFLICT") {
        return {
          ok: false,
          status: 409,
          error: body.error as never,
        };
      }
      return {
        ok: false,
        status: 422,
        error: refusalAsIssues(body.error) as never,
      };
    },
  };
}
