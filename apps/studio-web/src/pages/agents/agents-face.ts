import type { AgentScope, AgentTokenSummary } from "../../api.ts";
import { AGENTS_COPY, AGENT_SCOPES } from "../../copy/agents.ts";
import type { AgentsShow } from "../../navigation.ts";
import type { StudioOrgRole } from "../../types.ts";
import type { Status } from "../../ui/tag.tsx";
import { relativeAge } from "../../copy/time.ts";

// Story 11.13: what the Agents page shows of each agent, from the token list. Pure, so the rules are tested alone: which
// agents a filter shows, the facts that place an agent, and each scope switch with why it can't change.

/** The agents a filter shows: active (not revoked), or revoked. */
export function agentsShown(agents: readonly AgentTokenSummary[], show: AgentsShow): AgentTokenSummary[] {
  return agents.filter((agent) => (show === "revoked" ? agent.revokedAt !== null : agent.revokedAt === null));
}

interface ScopeView {
  scope: AgentScope;
  label: string;
  description: string;
  checked: boolean;
  /** Why this switch can't change now, or null. */
  disabledReason: string | null;
}

export interface AgentView {
  id: string;
  name: string;
  status: { status: Status; word: string };
  facts: string[];
  /** The switches; null for a revoked agent (nothing to change). */
  scopes: ScopeView[] | null;
  /** The scopes it holds, as words (a revoked agent's card). */
  held: string[];
  revocable: boolean;
}

export interface AgentViewContext {
  /** The viewer's role in the org (the server is the authority; this only words what it would refuse). */
  viewerRole: StudioOrgRole | null;
  /** A change to this agent is on its way: its switches wait. */
  saving: boolean;
  now: number;
}

/** One agent, as its card shows it. */
export function agentView(agent: AgentTokenSummary, ctx: AgentViewContext): AgentView {
  const revoked = agent.revokedAt !== null;
  const facts = [
    AGENTS_COPY.project(agent.projectId ?? ""),
    agent.userName ? AGENTS_COPY.actsFor(agent.userName) : AGENTS_COPY.actsForUnknown,
    revoked
      ? AGENTS_COPY.revokedAt(relativeAge(agent.revokedAt!, ctx.now))
      : agent.lastUsedAt
        ? AGENTS_COPY.lastSeen(relativeAge(agent.lastUsedAt, ctx.now))
        : AGENTS_COPY.neverSeen,
  ];
  const held = AGENT_SCOPES.filter((scope) => agent.scopes.includes(scope)).map((scope) => AGENTS_COPY.scopes[scope].label);
  if (revoked) {
    return {
      id: agent.id,
      name: agent.clientName,
      status: { status: "neutral", word: AGENTS_COPY.words.revoked },
      facts,
      scopes: null,
      held,
      revocable: false,
    };
  }
  // The 11.15 rule the API keeps: only an owner adds scopes to an agent that acts for an owner.
  const ownerOnly = agent.userRole === "owner" && ctx.viewerRole !== "owner";
  const scopes = AGENT_SCOPES.map((scope): ScopeView => {
    const checked = agent.scopes.includes(scope);
    const reason = ctx.saving
      ? AGENTS_COPY.saving
      : checked && agent.scopes.length === 1
        ? AGENTS_COPY.lastScope
        : !checked && ownerOnly
          ? AGENTS_COPY.ownerOnly
          : null;
    return { scope, label: AGENTS_COPY.scopes[scope].label, description: AGENTS_COPY.scopes[scope].description, checked, disabledReason: reason };
  });
  return { id: agent.id, name: agent.clientName, status: { status: "info", word: AGENTS_COPY.words.active }, facts, scopes, held, revocable: true };
}

/** The scopes after one switch moves, in the API's order. */
export function nextScopes(current: readonly AgentScope[], scope: AgentScope, on: boolean): AgentScope[] {
  return AGENT_SCOPES.filter((candidate) => (candidate === scope ? on : current.includes(candidate)));
}
