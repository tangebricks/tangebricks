import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { StudioApiError, fetchProjectAgents, revokeAgent, updateAgentScopes } from "../api.ts";
import type { AgentScope, AgentTokenSummary } from "../api.ts";

// Story 11.13 (AD-7; EXPERIENCE.md Agents): the project's agents (the org's MCP tokens bound to it) as server state,
// `GET /api/orgs/:orgId/mcp-tokens?projectId=`, under `['o', orgId, 'agents', projectId]`. Only owners and admins may
// list them, so the page asks `can('manage_agents')` before it loads. A scope change and a revoke are mutations that put
// the server's answer back in the list. Nothing is polled: last seen moves when the page loads again.

function agentsKey(orgId: string, projectId: string) {
  return ["o", orgId, "agents", projectId] as const;
}

/** A failure without a code (the request never reached Studio) becomes REQUEST_FAILED, so copy words it (AD-10). */
function coded(error: unknown, fallback: string): StudioApiError {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

/** The project's agents, active and revoked, newest first (the server's order). */
export function useAgents(orgId: string | null, projectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: agentsKey(orgId ?? "", projectId ?? ""),
    queryFn: async () => {
      try {
        return await fetchProjectAgents(orgId ?? "", projectId ?? "");
      } catch (error) {
        throw coded(error, "Failed to load agents");
      }
    },
    enabled: enabled && Boolean(orgId) && Boolean(projectId),
    retry: false,
    refetchOnWindowFocus: false,
  });
}

function replaceAgent(list: AgentTokenSummary[] | undefined, next: AgentTokenSummary): AgentTokenSummary[] | undefined {
  return list?.map((agent) => (agent.id === next.id ? { ...agent, ...next } : agent));
}

/** Replaces an agent's scopes; the list takes the server's answer. */
export function useUpdateAgentScopes(orgId: string | null, projectId: string | null) {
  const client = useQueryClient();
  const key = agentsKey(orgId ?? "", projectId ?? "");
  return useMutation({
    mutationFn: async ({ tokenId, scopes }: { tokenId: string; scopes: AgentScope[] }) => {
      try {
        return await updateAgentScopes(orgId ?? "", tokenId, scopes);
      } catch (error) {
        throw coded(error, "Failed to change the agent's scopes");
      }
    },
    onSuccess: (agent) => client.setQueryData<AgentTokenSummary[]>(key, (list) => replaceAgent(list, agent)),
    onError: () => void client.invalidateQueries({ queryKey: key }),
  });
}

/** Revokes an agent; the list loads again (the agent moves under Revoked). */
export function useRevokeAgent(orgId: string | null, projectId: string | null) {
  const client = useQueryClient();
  const key = agentsKey(orgId ?? "", projectId ?? "");
  return useMutation({
    mutationFn: async (tokenId: string) => {
      try {
        await revokeAgent(orgId ?? "", tokenId);
      } catch (error) {
        throw coded(error, "Failed to revoke the agent");
      }
    },
    onSettled: () => void client.invalidateQueries({ queryKey: key }),
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 11.14 (story 11.24's frame; AD-7, AD-8): an agent's first connection. The project's socket sends
//   { type: "agent-connected", project, id, name, invalidate: [["o", orgId, "agents", projectId]] }
// once per token, on its first use. useLiveProjectSync hands it here: the Agents list it names loads again, and whoever
// waits for that token (the Connect an agent sheet) hears its name. Nothing polls.

/** The frame as the socket sends it. */
export interface AgentConnectedFrame {
  type: "agent-connected";
  project?: unknown;
  id?: unknown;
  name?: unknown;
  invalidate?: unknown;
}

/** One agent's first connection: its token id and its name. */
export interface AgentConnection {
  id: string;
  name: string;
}

const connectionListeners = new Set<(connection: AgentConnection) => void>();

/** The Agents key a frame carries, when it is one, for this project. */
function framedAgentsKey(frame: AgentConnectedFrame, projectId: string): readonly ["o", string, "agents", string] | null {
  if (!Array.isArray(frame.invalidate)) return null;
  for (const key of frame.invalidate as unknown[]) {
    if (!Array.isArray(key) || key.length !== 4) continue;
    const [o, orgId, agents, project] = key as unknown[];
    if (o === "o" && typeof orgId === "string" && orgId && agents === "agents" && project === projectId) return agentsKey(orgId, projectId);
  }
  return null;
}

/**
 * An agent-connected frame on this project's socket: the Agents list it names loads again, and the token's listeners
 * hear its name. A frame for another project, or without a token id and name, is ignored.
 */
export function applyAgentConnectedFrame(client: QueryClient | null | undefined, projectId: string | null | undefined, frame: AgentConnectedFrame): void {
  if (!projectId || frame.project !== projectId) return;
  const key = framedAgentsKey(frame, projectId);
  if (client && key) void client.invalidateQueries({ queryKey: key });
  if (typeof frame.id !== "string" || !frame.id || typeof frame.name !== "string" || !frame.name) return;
  const connection = { id: frame.id, name: frame.name };
  for (const listener of connectionListeners) listener(connection);
}

/**
 * Whether the agent holding token `tokenId` has connected: its frame arrived while this was mounted, or the Agents list
 * (loaded again by that frame, or by any later load) shows the token used. Only that token counts; null before.
 */
export function useAgentConnection(tokenId: string | null, agents: readonly AgentTokenSummary[] | undefined): AgentConnection | null {
  const [heard, setHeard] = useState<AgentConnection | null>(null);
  useEffect(() => {
    setHeard(null);
    if (!tokenId) return;
    const listener = (connection: AgentConnection) => {
      if (connection.id === tokenId) setHeard(connection);
    };
    connectionListeners.add(listener);
    return () => void connectionListeners.delete(listener);
  }, [tokenId]);
  if (!tokenId) return null;
  if (heard?.id === tokenId) return heard;
  const listed = agents?.find((agent) => agent.id === tokenId);
  return listed?.lastUsedAt ? { id: listed.id, name: listed.clientName } : null;
}
