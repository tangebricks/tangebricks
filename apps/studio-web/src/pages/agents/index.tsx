import { PlugsConnectedIcon, ProhibitIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { AgentScope, AgentTokenSummary } from "../../api.ts";
import { AGENTS_COPY } from "../../copy/agents.ts";
import { describeError } from "../../copy/errors.ts";
import { useAgents, useRevokeAgent, useUpdateAgentScopes } from "../../data/agents.ts";
import { activeRoleOf, can, useCan } from "../../data/permissions.ts";
import { AGENTS_SHOWS } from "../../navigation.ts";
import { useStudioStore } from "../../store.ts";
import type { StudioOrgRole } from "../../types.ts";
import { AgentCard } from "../../ui/agent-card.tsx";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ConfirmDialog } from "../../ui/dialog.tsx";
import type { ConfirmRequest } from "../../ui/dialog.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { ChipGroup, FilterChip } from "../../ui/filter-chip.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { toast } from "../../ui/toast.tsx";
import { failureToast } from "../../shell/error-toast.ts";
import { agentView, agentsShown, nextScopes } from "./agents-face.ts";
import { grantableScopes } from "./connect-commands.ts";
import { ConnectAgentSheet } from "./connect-sheet.tsx";

// Story 11.13 (EXPERIENCE.md Agents; AD-2, AD-7, AD-10, AD-13; epic R11, R17, R18): the Agents page. The coding agents
// connected to this project (the org's MCP tokens bound to it), each with its tile, name, project, the member it acts
// for, last seen, and its scopes as plain switches. A switch asks first, naming the effect, then saves through the
// mcp-tokens API; Revoke asks in a dialog naming the agent. `show=revoked` lists the revoked ones. Only owners and admins
// manage agents (`can('manage_agents')`, which the API also enforces): anyone else sees why, and no list loads.
// "Connect an agent" (story 11.14) opens the connect sheet (`connect=1`, so Overview and the empty Inbox open it too).

type ViewState = "loading" | "error" | "ready" | "empty" | "read-only";

/** Ticks once a minute, so "5 min ago" stays true while the page is open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

export function AgentsPage() {
  const projectId = useStudioStore((s) => s.activeProjectId);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const show = useStudioStore((s) => s.view.agentsShow);
  const connecting = useStudioStore((s) => s.view.agentsConnect);
  const setView = useStudioStore((s) => s.setView);
  const role = useStudioStore((s) => activeRoleOf(s));
  const viewerRole: StudioOrgRole | null = role === "owner" || role === "admin" || role === "builder" || role === "viewer" ? role : null;
  const now = useNow();
  // AD-13: every action here asks; the API refuses anyone else as well.
  const manage = useCan("manage_agents");

  const agents = useAgents(orgId, projectId, manage.allowed);
  const update = useUpdateAgentScopes(orgId, projectId);
  const revoke = useRevokeAgent(orgId, projectId);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const ask = (request: ConfirmRequest) => {
    if (!manage.allowed) return;
    setConfirm(request);
  };

  const changeScope = (agent: AgentTokenSummary, scope: AgentScope, on: boolean) => {
    const words = on ? AGENTS_COPY.confirmOn(agent.clientName, scope) : AGENTS_COPY.confirmOff(agent.clientName, scope);
    ask({
      title: words.title,
      consequence: words.consequence,
      confirmLabel: words.confirmLabel,
      onConfirm: () => {
        setConfirm(null);
        if (!manage.allowed) return;
        const send = () =>
          update.mutate(
            { tokenId: agent.id, scopes: nextScopes(agent.scopes, scope, on) },
            {
              onSuccess: () => void toast(AGENTS_COPY.changed(agent.clientName)),
              onError: (error) => void failureToast(error, { retry: send }),
            },
          );
        send();
      },
    });
  };

  const askRevoke = (agent: AgentTokenSummary) => {
    ask({
      title: AGENTS_COPY.revokeTitle(agent.clientName),
      consequence: AGENTS_COPY.revokeBody(agent.clientName, agent.projectId ?? projectId ?? ""),
      confirmLabel: AGENTS_COPY.revokeConfirm(agent.clientName),
      tone: "danger",
      objectName: agent.clientName,
      onConfirm: () => {
        setConfirm(null);
        if (!manage.allowed) return;
        const send = () =>
          revoke.mutate(agent.id, {
            onSuccess: () => void toast(AGENTS_COPY.revoked(agent.clientName)),
            onError: (error) => void failureToast(error, { retry: send }),
          });
        send();
      },
    });
  };

  // Story 11.14: the sheet is in the URL (`connect=1`); closing it replaces the entry, so Back doesn't reopen it.
  const openConnect = () => {
    if (!manage.allowed) return;
    setView({ agentsConnect: true });
  };
  const closeConnect = () => setView({ agentsConnect: false }, { replace: true });
  const connect = (
    <Button
      icon={PlugsConnectedIcon}
      data-testid="agents-connect"
      {...(manage.allowed ? { onClick: openConnect } : { disabled: true, disabledReason: manage.reason ?? "" })}
    >
      {AGENTS_COPY.connect}
    </Button>
  );

  const filter = manage.allowed ? (
    <ChipGroup label={AGENTS_COPY.filterLabel}>
      {AGENTS_SHOWS.map((value) => (
        <FilterChip key={value} pressed={show === value} data-testid={`agents-show-${value}`} onClick={() => setView({ agentsShow: value })}>
          {AGENTS_COPY.filters[value]}
        </FilterChip>
      ))}
    </ChipGroup>
  ) : null;

  let state: ViewState;
  let body: ReactNode;
  if (!manage.allowed) {
    state = "read-only";
    body = (
      <div data-testid="agents-read-only">
        <Callout variant="info" title={AGENTS_COPY.readOnlyTitle}>
          {manage.reason ?? ""}
        </Callout>
      </div>
    );
  } else if (agents.isPending) {
    state = "loading";
    body = (
      <Loading label={AGENTS_COPY.loading}>
        <div className="flex min-w-0 flex-col gap-3">
          <Skeleton className="h-row-height-two-line w-full" />
          <Skeleton className="h-row-height-two-line w-full" />
        </div>
      </Loading>
    );
  } else if (agents.isError) {
    state = "error";
    const described = describeError(agents.error);
    body = (
      <div data-testid="agents-error" className="rounded-md p-4 elev-1">
        <ErrorState
          sentence={described.text}
          onRetry={() => void agents.refetch()}
          retrying={agents.isFetching}
          {...(described.details ? { details: described.details } : {})}
        />
      </div>
    );
  } else {
    const shown = agentsShown(agents.data, show);
    if (shown.length === 0) {
      state = "empty";
      body = (
        <div data-testid="agents-empty" className="rounded-md elev-1">
          {show === "revoked" ? (
            <EmptyState
              title={AGENTS_COPY.emptyRevokedTitle}
              body={AGENTS_COPY.emptyRevokedBody}
              action={{ label: AGENTS_COPY.filters.active, onClick: () => setView({ agentsShow: "active" }) }}
            />
          ) : (
            <EmptyState
              title={AGENTS_COPY.emptyTitle}
              body={AGENTS_COPY.emptyBody}
              action={{ label: AGENTS_COPY.connect, icon: PlugsConnectedIcon, onClick: openConnect }}
            />
          )}
        </div>
      );
    } else {
      state = "ready";
      body = (
        <ul aria-label={AGENTS_COPY.listLabel} className="flex min-w-0 flex-col gap-3">
          {shown.map((agent) => {
            const saving = (update.isPending && update.variables?.tokenId === agent.id) || (revoke.isPending && revoke.variables === agent.id);
            const view = agentView(agent, { viewerRole, saving, now });
            return (
              <li key={agent.id} className="min-w-0">
                <AgentCard
                  testId={`agent-${agent.id}`}
                  name={view.name}
                  status={view.status}
                  facts={view.facts}
                  scopesLabel={AGENTS_COPY.scopesLabel(view.name)}
                  heldScopes={view.held}
                  scopes={
                    view.scopes?.map((scope) => ({
                      id: scope.scope,
                      label: scope.label,
                      description: scope.description,
                      checked: scope.checked,
                      disabledReason: scope.disabledReason,
                      onCheckedChange: (on: boolean) => changeScope(agent, scope.scope, on),
                    })) ?? null
                  }
                  action={
                    view.revocable
                      ? {
                          label: AGENTS_COPY.revoke,
                          icon: ProhibitIcon,
                          onClick: () => askRevoke(agent),
                          disabledReason: saving ? AGENTS_COPY.saving : null,
                          testId: `agent-revoke-${agent.id}`,
                        }
                      : null
                  }
                />
              </li>
            );
          })}
        </ul>
      );
    }
  }

  return (
    <div data-testid="view-agents" data-state={state} data-show={show} className="flex min-h-0 min-w-0 flex-col gap-6 overflow-y-auto pr-2">
      <PageHeader title={AGENTS_COPY.title} description={AGENTS_COPY.description} actions={connect} />
      {filter}
      {body}
      {connecting && manage.allowed && orgId && projectId ? (
        <ConnectAgentSheet
          orgId={orgId}
          projectId={projectId}
          grantable={grantableScopes(viewerRole)}
          agents={agents.data}
          allowed={() => can("manage_agents", activeRoleOf(useStudioStore.getState())).allowed}
          onIssued={() => void agents.refetch()}
          onClose={closeConnect}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          {...confirm}
          open
          onOpenChange={(open) => {
            if (!open) setConfirm(null);
          }}
        />
      ) : null}
    </div>
  );
}
