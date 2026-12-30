import { DownloadSimpleIcon, LockSimpleIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { StudioApiError, downloadProjectOpenApiSpec, getProjectOpenApiUrl } from "../../api.ts";
import type { CloudflareTokenMetadataSummary, UpsertSecretInput } from "../../api.ts";
import { CLOUDFLARE_SIGN_IN_COPY } from "../../copy/cloudflare-sign-in.ts";
import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import { describeError } from "../../copy/errors.ts";
import type { DescribedError } from "../../copy/errors.ts";
import {
  OPEN_CONNECT_CLOUDFLARE_EVENT,
  clearConnectCloudflareRequest,
  connectCloudflareRequested,
  connectCloudflareReturnTo,
  useDisconnectCloudflare,
  useRecheckCloudflareToken,
} from "../../data/cloudflare-account.ts";
import { useCloudflareSignInOffered } from "../../data/cloudflare-tokens.ts";
import { useAppConnections, useDeleteConnection, useReauthorizeConnection, useStartOAuth, useTestConnection } from "../../data/connections.ts";
import { useEnvironments } from "../../data/environments.ts";
import { useOAuthClients } from "../../data/oauth-clients.ts";
import { activeRoleOf, can, useCan } from "../../data/permissions.ts";
import { useDeleteSecret, useSaveSecret, useSecrets, useTestSecret } from "../../data/secrets.ts";
import { useStudioStore } from "../../store.ts";
import type { StudioConnectionRequest, StudioSecretMetadata, StudioSecretUsedByTarget } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { CloudflareAuthorizationsLink } from "./access-left.tsx";
import { AppConnectionsSection } from "./app-connections.tsx";
import { bindOptions, oauthApps } from "./bind-options.ts";
import { CloudflareAccountSection } from "./cloudflare-account.tsx";
import { ConnectionsConfirm } from "./confirm-dialog.tsx";
import { ConnectCloudflareSheet } from "./connect-cloudflare-sheet.tsx";
import { EnvironmentRepairDialog, EnvironmentRepairNotice } from "./environment-repair.tsx";
import { ConnectAppSheet } from "./connect-app-sheet.tsx";
import type { ConnectStep } from "./connect-app-sheet.tsx";
import { appName as catalogAppName } from "./secret-face.ts";
import { SecretSheet } from "./secret-sheet.tsx";
import type { SecretSheetMode } from "./secret-sheet.tsx";
import { SecretsSection } from "./secrets.tsx";

// Story 11.10 (EXPERIENCE.md Connections, State Patterns; AD-1, AD-5, AD-7, AD-10, AD-13; epic R9, R16-R18): the
// Connections page on the new shell. Three sections, each loading on its own: the Cloudflare account the project deploys
// to (the environments answer's active token), the secrets Studio keeps sealed (`useSecrets`) and the app connections an
// OAuth sign-in made, with the agents' requests (`useAppConnections`). A section that fails shows its own error with
// Retry while the others show, and a callout names it. Every action asks the role helper, and every sheet and dialog
// asks again where it opens; a viewer sees the lock and the reason under the header and nothing that changes anything.
// Deploys owns the environment cards and the deploy history (story 11.1); the simulated "Case B" widget is gone.

/** Ticks once a minute, so "Checked 5 min ago" stays true while the page is open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

function described(error: unknown): DescribedError | null {
  return error ? describeError(error) : null;
}

/** Asks the role helper at an open site, from the store as it is now (a role can change while the page is open). */
function allowedNow(action: "manage_secrets" | "manage_connections"): boolean {
  return can(action, activeRoleOf(useStudioStore.getState())).allowed;
}

const needsClient = (error: unknown) => error instanceof StudioApiError && error.code === "OAUTH_CLIENT_MISSING";

type Confirming =
  | { kind: "secret"; secret: StudioSecretMetadata }
  | { kind: "connection"; connection: StudioSecretMetadata }
  | { kind: "cloudflare"; token: CloudflareTokenMetadataSummary };

export function ConnectionsPage() {
  const projectId = useStudioStore((s) => s.activeProjectId);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const projectState = useStudioStore((s) => s.projectState);
  const catalog = useStudioStore((s) => s.catalog);
  const integrations = useStudioStore((s) => s.integrations);
  const selectItem = useStudioStore((s) => s.selectItem);
  const orgProjects = useStudioStore((s) => s.projects);
  const now = useNow();

  // AD-13: what the page offers; every sheet and dialog asks again where it opens.
  const secretsGate = useCan("manage_secrets");
  const connectGate = useCan("manage_connections");

  const environments = useEnvironments(projectId, orgId);
  const secrets = useSecrets(projectId);
  const connections = useAppConnections(projectId);
  const [connectStep, setConnectStep] = useState<ConnectStep | null>(null);

  // Story 14.41: which apps the organization has a client for; asked for when the connect sheet opens.
  const oauthClients = useOAuthClients(connectStep ? orgId : null);

  const saveSecret = useSaveSecret(projectId);
  const deleteSecret = useDeleteSecret(projectId);
  const testSecret = useTestSecret(projectId);
  const startOAuth = useStartOAuth(projectId, orgId);
  const reauthorize = useReauthorizeConnection(projectId);
  const testConnection = useTestConnection(projectId);
  const deleteConnection = useDeleteConnection(projectId);
  const recheck = useRecheckCloudflareToken(projectId, orgId);
  const disconnect = useDisconnectCloudflare(projectId, orgId);

  const [secretSheet, setSecretSheet] = useState<SecretSheetMode | null>(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [secretErrors, setSecretErrors] = useState<Record<string, DescribedError>>({});
  const [connectionErrors, setConnectionErrors] = useState<Record<string, { title: string; error: DescribedError }>>({});
  const [connectFailure, setConnectFailure] = useState<{ title: string; error: DescribedError } | null>(null);
  const [checking, setChecking] = useState(false);
  // Story 11.11: the Connect Cloudflare sheet; `replacing` is the token Replace token replaces.
  const [cloudflareSheet, setCloudflareSheet] = useState<{ replacing: CloudflareTokenMetadataSummary | null } | null>(null);

  // Story 16.6: the project on whose page a disconnect was not confirmed by Cloudflare.
  const [accessLeft, setAccessLeft] = useState<string | null>(null);
  // The sheet then knows at once whether this Studio offers to sign in.
  useCloudflareSignInOffered(orgId, connectGate.allowed);

  // Story 14.30: the repair of deploy settings recorded under another organization. A dialog never opens on a sheet, so
  // the sheet's way into it waits until the sheet is gone.
  const [repair, setRepair] = useState<"closed" | "after-sheet" | "open">("closed");
  useEffect(() => {
    if (repair === "after-sheet" && !cloudflareSheet) setRepair("open");
  }, [repair, cloudflareSheet]);

  // The shell's "Connect my Cloudflare account" choice opens the sheet here; the role helper is asked first (AD-13).
  useEffect(() => {
    const onOpen = () => {
      if (allowedNow("manage_connections")) setCloudflareSheet({ replacing: null });
    };
    window.addEventListener(OPEN_CONNECT_CLOUDFLARE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_CONNECT_CLOUDFLARE_EVENT, onOpen);
  }, []);

  // A sheet or dialog opened for one project never stays open on another. Story 13.2: then a request made before this
  // page mounted (the deploy sheet's Connect Cloudflare) opens the sheet.
  useEffect(() => {
    setSecretSheet(null);
    setConnectStep(null);
    setConfirming(null);
    setRepair("closed");
    setCloudflareSheet(connectCloudflareRequested(projectId) && allowedNow("manage_connections") ? { replacing: null } : null);
    setSecretErrors({});
    setConnectionErrors({});
  }, [projectId]);

  const binds = useMemo(() => bindOptions(projectState, catalog), [projectState, catalog]);
  const apps = useMemo(() => oauthApps(integrations), [integrations]);
  const appName = (app: string) => catalogAppName(integrations, app);
  const stepLabel = (nodeId: string, workflowId?: string) => {
    for (const workflow of projectState?.workflows ?? []) {
      if (workflowId !== undefined && workflow.id !== workflowId) continue;
      const node = workflow.nodes.find((n) => n.id === nodeId);
      if (node) return node.label ?? node.id;
    }
    return nodeId;
  };

  // ---- Secrets

  const openAddSecret = (app?: string) => {
    if (!allowedNow("manage_secrets")) return;
    saveSecret.reset();
    setSecretSheet({ kind: "add", ...(app ? { app } : {}) });
  };
  const openRotate = (secret: StudioSecretMetadata) => {
    if (!allowedNow("manage_secrets")) return;
    saveSecret.reset();
    setSecretSheet({ kind: "rotate", secret });
  };
  const submitSecret = (input: UpsertSecretInput) => {
    if (!allowedNow("manage_secrets")) return;
    saveSecret.mutate(input, {
      onSuccess: () => {
        setSecretSheet(null);
        saveSecret.reset();
      },
    });
  };
  const runSecretTest = (secret: StudioSecretMetadata) => {
    if (!allowedNow("manage_secrets")) return;
    setSecretErrors(({ [secret.ref]: _cleared, ...rest }) => rest);
    testSecret.mutate(secret.ref, {
      onError: (error) => setSecretErrors((prev) => ({ ...prev, [secret.ref]: describeError(error) })),
    });
  };
  const openTarget = (target: StudioSecretUsedByTarget) => {
    if (target.targetKind === "brick") {
      selectItem({ kind: "brick", id: target.targetId }, "bricks");
      return;
    }
    const workflow = projectState?.workflows.find((wf) => (target.workflowId ?? wf.id) === wf.id && wf.nodes.some((n) => n.id === target.targetId));
    selectItem({ kind: "node", id: target.targetId, workflowId: workflow?.id ?? projectState?.workflows[0]?.id }, "workflows");
  };

  // ---- App connections

  const openConnect = () => {
    if (!allowedNow("manage_connections")) return;
    setConnectFailure(null);
    setConnectStep({ kind: "pick" });
  };
  const beginSignIn = (app: string, ref?: string) => {
    if (!allowedNow("manage_connections")) return;
    setConnectFailure(null);
    startOAuth.mutate(
      { app, ...(ref ? { ref } : {}) },
      {
        onSuccess: (started) => {
          // The app counts as connected only once the API records a sign-in after this one began (see checkAgain).
          setConnectStep({
            kind: "waiting",
            app,
            ref: started.ref,
            authorizeUrl: started.authorizeUrl,
            reauthorize: false,
            checked: "no",
            startedAt: started.serverTime,
          });
        },
        onError: (error) => {
          // No client for the app: the sheet says what it needs, and goes on with this sign-in once one is saved.
          if (needsClient(error)) setConnectStep({ kind: "client", app, resume: ref ? { ref } : {} });
          else setConnectFailure({ title: CONNECTIONS_COPY.connectSheet.startFailed, error: describeError(error) });
        },
      },
    );
  };
  const connectRequest = (request: StudioConnectionRequest) => {
    if (!allowedNow("manage_connections")) return;
    setConnectStep({ kind: "pick" });
    beginSignIn(request.app, request.suggestedRef || undefined);
  };
  const checkAgain = async () => {
    if (connectStep?.kind !== "waiting") return;
    const waitingFor = connectStep.ref;
    setChecking(true);
    try {
      const result = await connections.refetch();
      if (result.isError) {
        setConnectFailure({ title: CONNECTIONS_COPY.connectSheet.checkFailed, error: describeError(result.error) });
        return;
      }
      setConnectFailure(null);
      const row = result.data?.connections.find((c) => c.ref === waitingFor);
      const done = row !== undefined && (row.status === "connected" || row.status === "valid") && signedInSince(row, connectStep.startedAt);
      setConnectStep((step) => (step?.kind === "waiting" && step.ref === waitingFor ? { ...step, checked: done ? "connected" : "waiting" } : step));
    } finally {
      setChecking(false);
    }
  };
  const runConnectionTest = (connection: StudioSecretMetadata) => {
    if (!allowedNow("manage_connections")) return;
    setConnectionErrors(({ [connection.ref]: _cleared, ...rest }) => rest);
    testConnection.mutate(connection.ref, {
      onError: (error) =>
        setConnectionErrors((prev) => ({ ...prev, [connection.ref]: { title: CONNECTIONS_COPY.apps.testFailed, error: describeError(error) } })),
    });
  };
  const runReauthorize = (connection: StudioSecretMetadata) => {
    if (!allowedNow("manage_connections")) return;
    setConnectionErrors(({ [connection.ref]: _cleared, ...rest }) => rest);
    reauthorize.mutate(connection.ref, {
      onSuccess: (answer) => {
        if (!answer.authorizeUrl || !answer.serverTime) {
          // Nothing to sign in at, or no time to check a new sign-in against: say so on the row instead of doing nothing.
          setConnectionErrors((prev) => ({
            ...prev,
            [connection.ref]: {
              title: CONNECTIONS_COPY.apps.reauthorizeFailed,
              error: describeError(new StudioApiError(0, "REQUEST_FAILED", CONNECTIONS_COPY.apps.reauthorizeNoUrl)),
            },
          }));
          return;
        }
        setConnectFailure(null);
        setConnectStep({
          kind: "waiting",
          app: connection.app || connection.appOrBrick,
          ref: connection.ref,
          authorizeUrl: answer.authorizeUrl,
          reauthorize: true,
          checked: "no",
          startedAt: answer.serverTime,
        });
      },
      onError: (error) => {
        if (needsClient(error)) {
          setConnectFailure(null);
          setConnectStep({ kind: "client", app: connection.app || connection.appOrBrick, resume: { ref: connection.ref } });
          return;
        }
        setConnectionErrors((prev) => ({ ...prev, [connection.ref]: { title: CONNECTIONS_COPY.apps.reauthorizeFailed, error: describeError(error) } }));
      },
    });
  };

  // ---- Confirms (delete a secret, delete a connection, disconnect Cloudflare)

  const askToConfirm = (next: Confirming) => {
    const action = next.kind === "secret" ? "manage_secrets" : "manage_connections";
    if (!allowedNow(action)) return;
    deleteSecret.reset();
    deleteConnection.reset();
    disconnect.reset();
    setConfirming(next);
  };
  const confirmPending = deleteSecret.isPending || deleteConnection.isPending || disconnect.isPending;
  const confirm = () => {
    if (!confirming) return;
    const close = { onSuccess: () => setConfirming(null) };
    if (confirming.kind === "secret") {
      if (allowedNow("manage_secrets")) deleteSecret.mutate(confirming.secret.ref, close);
    } else if (confirming.kind === "connection") {
      if (allowedNow("manage_connections")) deleteConnection.mutate(confirming.connection.ref, close);
    } else if (allowedNow("manage_connections")) {
      const { token } = confirming;
      disconnect.mutate(token.tokenRef, {
        onSuccess: (answer) => {
          setConfirming(null);
          // Said unless Cloudflare confirmed it: a second try after a lost answer does not know either.
          setAccessLeft(token.signedIn && answer.revokedAtCloudflare !== true ? projectId : null);
        },
      });
    }
  };

  // ---- Page

  const readOnly = secretsGate.allowed ? null : secretsGate.reason;
  const failed = (
    [
      environments.isError ? CONNECTIONS_COPY.sectionNames.cloudflare : null,
      secrets.isError ? CONNECTIONS_COPY.sectionNames.secrets : null,
      connections.isError ? CONNECTIONS_COPY.sectionNames.apps : null,
    ] as Array<string | null>
  ).filter((name): name is string => name !== null);
  const projectSlug = projectId ?? "";
  const openApiUrl = getProjectOpenApiUrl(projectSlug || "default", currentRevision);

  return (
    <div data-testid="view-connections" className="flex min-h-0 min-w-0 flex-col gap-8 overflow-y-auto pr-2">
      <div className="flex min-w-0 flex-col gap-3">
        <PageHeader
          title={CONNECTIONS_COPY.title}
          description={CONNECTIONS_COPY.description}
          actions={
            <Button
              data-testid="download-openapi-btn"
              data-openapi-url={openApiUrl}
              icon={DownloadSimpleIcon}
              onClick={() => void downloadProjectOpenApiSpec(projectSlug || "default", currentRevision)}
            >
              {CONNECTIONS_COPY.downloadOpenApi}
            </Button>
          }
        />
        {readOnly ? (
          <p data-testid="connections-read-only" className="inline-flex min-w-0 items-center gap-1.5 type-caption text-text-secondary">
            <LockSimpleIcon size={14} aria-hidden="true" className="shrink-0" />
            <span>{readOnly}</span>
          </p>
        ) : null}
      </div>

      {failed.length > 0 && failed.length < 3 ? (
        <div data-testid="connections-partial">
          <Callout variant="warn" title={CONNECTIONS_COPY.partialTitle(failed)}>
            {CONNECTIONS_COPY.partialBody}
          </Callout>
        </div>
      ) : null}

      <EnvironmentRepairNotice environments={environments.data?.environmentsToRepair ?? []} onOpen={() => setRepair("open")} />
      <CloudflareAccountSection
        read={{
          token: environments.data?.activeToken ?? null,
          isPending: environments.isPending,
          isError: environments.isError,
          error: described(environments.error),
          isFetching: environments.isFetching,
          refetch: () => void environments.refetch(),
        }}
        gate={connectGate}
        now={now}
        rechecking={recheck.isPending}
        recheckFailure={described(recheck.error)}
        accessLeft={accessLeft === projectId}
        onConnect={() => {
          clearConnectCloudflareRequest();
          if (allowedNow("manage_connections")) setCloudflareSheet({ replacing: null });
        }}
        onRecheck={(token) => {
          if (allowedNow("manage_connections")) recheck.mutate(token.tokenRef);
        }}
        onReplace={(token) => {
          clearConnectCloudflareRequest();
          if (allowedNow("manage_connections")) setCloudflareSheet({ replacing: token });
        }}
        onDisconnect={(token) => askToConfirm({ kind: "cloudflare", token })}
      />

      <SecretsSection
        read={{
          ...(secrets.data ? { data: secrets.data } : {}),
          isPending: secrets.isPending,
          isError: secrets.isError,
          error: described(secrets.error),
          isFetching: secrets.isFetching,
          refetch: () => void secrets.refetch(),
        }}
        gate={secretsGate}
        now={now}
        stepLabel={stepLabel}
        testing={testSecret.isPending ? (testSecret.variables ?? null) : null}
        rowErrors={secretErrors}
        onAdd={() => openAddSecret()}
        onTest={runSecretTest}
        onRotate={openRotate}
        onDelete={(secret) => askToConfirm({ kind: "secret", secret })}
        onOpenTarget={openTarget}
      />

      <AppConnectionsSection
        read={{
          ...(connections.data ? { data: connections.data } : {}),
          isPending: connections.isPending,
          isError: connections.isError,
          error: described(connections.error),
          isFetching: connections.isFetching,
          refetch: () => void connections.refetch(),
        }}
        gate={connectGate}
        now={now}
        appName={appName}
        busy={
          testConnection.isPending && testConnection.variables
            ? { ref: testConnection.variables, action: "test" }
            : reauthorize.isPending && reauthorize.variables
              ? { ref: reauthorize.variables, action: "reauthorize" }
              : null
        }
        rowErrors={connectionErrors}
        onConnect={openConnect}
        onConnectRequest={connectRequest}
        onTest={runConnectionTest}
        onReauthorize={runReauthorize}
        onDelete={(connection) => askToConfirm({ kind: "connection", connection })}
      />

      {secretSheet && secretsGate.allowed ? (
        <SecretSheet
          key={secretSheet.kind === "rotate" ? secretSheet.secret.ref : "add"}
          mode={secretSheet}
          bindOptions={binds}
          saving={saveSecret.isPending}
          failure={described(saveSecret.error)}
          onSave={submitSecret}
          onClose={() => {
            setSecretSheet(null);
            saveSecret.reset();
          }}
        />
      ) : null}

      {connectStep && connectGate.allowed ? (
        <ConnectAppSheet
          step={connectStep}
          apps={apps}
          appName={appName}
          starting={startOAuth.isPending ? (startOAuth.variables?.app ?? null) : null}
          checking={checking}
          failure={connectFailure}
          orgId={orgId}
          clients={{
            data: oauthClients.data ?? null,
            error: described(oauthClients.error),
            retrying: oauthClients.isFetching,
            retry: () => void oauthClients.refetch(),
          }}
          onPick={(app, ref) => beginSignIn(app, ref)}
          onStep={(step) => {
            setConnectFailure(null);
            setConnectStep(step);
          }}
          onSaveKey={(app) => {
            setConnectStep(null);
            openAddSecret(app);
          }}
          onCheckAgain={() => void checkAgain()}
          onClose={() => setConnectStep(null)}
        />
      ) : null}

      <ConnectionsConfirm
        open={confirming !== null && (confirming.kind === "secret" ? secretsGate.allowed : connectGate.allowed)}
        testId={
          confirming?.kind === "secret"
            ? "delete-secret-dialog"
            : confirming?.kind === "connection"
              ? "delete-connection-dialog"
              : "cloudflare-disconnect-dialog"
        }
        confirmTestId={
          confirming?.kind === "secret"
            ? "confirm-delete-secret"
            : confirming?.kind === "connection"
              ? "confirm-delete-connection"
              : "cloudflare-confirm-disconnect-button"
        }
        {...confirmText(confirming, appName)}
        pending={confirmPending}
        failure={described(confirming?.kind === "secret" ? deleteSecret.error : confirming?.kind === "connection" ? deleteConnection.error : disconnect.error)}
        onConfirm={confirm}
        onClose={() => setConfirming(null)}
      >
        {confirming?.kind === "secret" && confirming.secret.usedBy.length > 0 ? (
          <div data-testid="delete-secret-impact" className="flex min-w-0 flex-col gap-2">
            <p className="type-body text-text-secondary">{CONNECTIONS_COPY.secrets.deleteBound(confirming.secret.usedBy.length)}</p>
            <ul className="flex min-w-0 flex-col gap-1">
              {confirming.secret.usedBy.map((target) => (
                <li key={`${target.targetKind}:${target.workflowId ?? ""}:${target.targetId}:${target.secretName}`} className="type-mono text-text-primary">
                  {target.targetKind === "brick"
                    ? CONNECTIONS_COPY.secrets.brickChip(target.targetId)
                    : CONNECTIONS_COPY.secrets.stepChip(stepLabel(target.targetId, target.workflowId))}
                  {` (${target.secretName})`}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {confirming?.kind === "cloudflare" && confirming.token.signedIn && disconnect.isError ? (
          <p className="type-body text-text-secondary">
            {CLOUDFLARE_SIGN_IN_COPY.leftUnsure} <CloudflareAuthorizationsLink />
          </p>
        ) : null}
        {confirming?.kind === "cloudflare" ? (
          <CloudflareDisconnectImpact projects={orgProjects.filter((p) => p.orgId === confirming.token.orgId).map((p) => p.project)} />
        ) : null}
      </ConnectionsConfirm>

      {cloudflareSheet && connectGate.allowed ? (
        <ConnectCloudflareSheet
          key={cloudflareSheet.replacing?.tokenRef ?? "connect"}
          projectId={projectId}
          orgId={orgId}
          replacing={cloudflareSheet.replacing}
          returnTo={connectCloudflareReturnTo()}
          onClose={() => {
            clearConnectCloudflareRequest();
            setCloudflareSheet(null);
          }}
          onRepair={() => setRepair("after-sheet")}
        />
      ) : null}
      {repair === "open" ? <EnvironmentRepairDialog key={projectId} projectId={projectId} onClose={() => setRepair("closed")} /> : null}
    </div>
  );
}

/** The organization's projects that deploy with the account (the org's token serves every one of them). */
function CloudflareDisconnectImpact({ projects }: { projects: string[] }) {
  if (projects.length === 0) return null;
  return (
    <div data-testid="cloudflare-disconnect-impact" className="flex min-w-0 flex-col gap-2">
      <p className="type-body text-text-secondary">{CONNECTIONS_COPY.cloudflare.disconnectProjects(projects.length)}</p>
      <ul className="flex min-w-0 flex-col gap-1">
        {projects.map((project) => (
          <li key={project} className="type-mono text-text-primary">
            {project}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Whether the API records a provider sign-in on this connection after `startedAt` (the server's time when this sign-in
 * began). Only the OAuth callback sets `authorizedAt`, so a Test, a rotation or an earlier sign-in never counts.
 */
function signedInSince(row: Pick<StudioSecretMetadata, "authorizedAt">, startedAt: string): boolean {
  const authorized = row.authorizedAt ? Date.parse(row.authorizedAt) : Number.NaN;
  const started = Date.parse(startedAt);
  return Number.isFinite(authorized) && Number.isFinite(started) && authorized > started;
}

function confirmText(
  confirming: Confirming | null,
  appName: (app: string) => string,
): { title: string; consequence: string; confirmLabel: string; failedTitle: string } {
  if (confirming?.kind === "connection") {
    const app = confirming.connection.app || confirming.connection.appOrBrick;
    return {
      title: CONNECTIONS_COPY.apps.deleteTitle(`${appName(app)} (${confirming.connection.ref})`),
      consequence: CONNECTIONS_COPY.apps.deleteBody,
      confirmLabel: CONNECTIONS_COPY.apps.deleteConfirm,
      failedTitle: CONNECTIONS_COPY.apps.deleteFailed,
    };
  }
  if (confirming?.kind === "cloudflare") {
    return {
      title: CONNECTIONS_COPY.cloudflare.disconnectTitle(confirming.token.accountName),
      consequence: confirming.token.signedIn ? CLOUDFLARE_SIGN_IN_COPY.disconnectBody : CONNECTIONS_COPY.cloudflare.disconnectBody,
      confirmLabel: CONNECTIONS_COPY.cloudflare.disconnectConfirm,
      failedTitle: CONNECTIONS_COPY.cloudflare.disconnectFailed,
    };
  }
  return {
    title: CONNECTIONS_COPY.secrets.deleteTitle(confirming?.kind === "secret" ? confirming.secret.ref : ""),
    consequence: CONNECTIONS_COPY.secrets.deleteBody,
    confirmLabel: CONNECTIONS_COPY.secrets.deleteConfirm,
    failedTitle: CONNECTIONS_COPY.secrets.deleteFailed,
  };
}
