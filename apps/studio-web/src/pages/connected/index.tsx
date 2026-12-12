import { KeyIcon, PlusIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { CONNECTED_COPY } from "../../copy/connected.ts";
import { describeError } from "../../copy/errors.ts";
import { useCloudflareTokens } from "../../data/cloudflare-tokens.ts";
import { useConnectedApps, useRemoveConnectedApp } from "../../data/connected.ts";
import { useCan } from "../../data/permissions.ts";
import type { ConnectedWindow } from "../../navigation.ts";
import { getActiveOrg, useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ConfirmDialog } from "../../ui/dialog.tsx";
import type { ConfirmRequest } from "../../ui/dialog.tsx";
import { List } from "../../ui/list-row.tsx";
import type { ListSelectHow } from "../../ui/list-row.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { failureToast } from "../../shell/error-toast.ts";
import { toast } from "../../ui/toast.tsx";
import { AddAppSheet, EMPTY_ADD_DRAFT } from "./add-app-sheet.tsx";
import type { AddAppDraft } from "./add-app-sheet.tsx";
import { AnalyticsTokenSheet } from "./analytics-token-sheet.tsx";
import { AppDetail, NoAppSelected } from "./app-detail.tsx";
import { ReplaceKeySheet } from "./replace-key-sheet.tsx";

// Story 11.19 (EXPERIENCE.md List + detail; AD-2, AD-7, AD-10, AD-13; story 2.14 and 3.10 behaviour unchanged): the
// Connected apps page at /o/$org/connected. Existing apps that run bricks, as a list; the selected one (`app`, in the
// URL) shows its migration timeline in a traffic window (`window`). Adding an app, saving an analytics token and
// replacing a key or token open sheets, and removing asks first; all follow `can('manage_connections')`, which the API
// enforces too. Anyone else sees the list and why they can't change it, with no write actions and no overview. The
// browser never calls the app, and never receives the status key or the Cloudflare token.

type Sheet = { kind: "add" } | { kind: "token"; thenAdd: boolean } | { kind: "replace"; appId: string } | null;

type ViewState = "loading" | "error" | "empty" | "ready";

export function ConnectedAppsPage() {
  const orgs = useStudioStore((s) => s.orgs);
  const activeOrgId = useStudioStore((s) => s.activeOrgId);
  const selectedId = useStudioStore((s) => s.view.connectedApp);
  const window = useStudioStore((s) => s.view.connectedWindow);
  const setView = useStudioStore((s) => s.setView);
  const org = getActiveOrg({ orgs, activeOrgId });
  const orgId = org?.id ?? "";
  // AD-13: connecting, replacing and removing outside apps, and their overview, follow the role helper.
  const connectGate = useCan("manage_connections");
  const canConnect = connectGate.allowed;

  const list = useConnectedApps(orgId || null);
  const tokens = useCloudflareTokens(orgId || null, canConnect);
  const remove = useRemoveConnectedApp(orgId || null);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [draft, setDraft] = useState<AddAppDraft>(EMPTY_ADD_DRAFT);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  if (!orgId) {
    return (
      <div data-testid="view-connected" data-state="no-org" className="flex min-w-0 flex-col gap-6">
        <PageHeader title={CONNECTED_COPY.title} description={CONNECTED_COPY.description} />
        <p className="rounded-md elev-sunk px-4 py-6 type-body text-text-secondary">{CONNECTED_COPY.noOrg}</p>
      </div>
    );
  }

  const apps = list.data ?? [];
  const selected = apps.find((app) => app.id === selectedId) ?? null;
  const select = (id: string, how: ListSelectHow) => setView({ connectedApp: id }, { replace: how === "move" && selectedId !== "" });
  const setWindow = (next: ConnectedWindow) => setView({ connectedWindow: next }, { replace: true });
  const closeSheet = () => setSheet(null);

  const askRemove = (id: string) => {
    const app = apps.find((a) => a.id === id);
    if (!app || !canConnect) return;
    setConfirm({
      title: CONNECTED_COPY.removeTitle(app.name),
      consequence: CONNECTED_COPY.removeBody(app.name),
      confirmLabel: CONNECTED_COPY.removeConfirm(app.name),
      tone: "danger",
      objectName: app.name,
      onConfirm: () => {
        setConfirm(null);
        const send = () =>
          remove.mutate(app.id, {
            onSuccess: () => {
              if (useStudioStore.getState().view.connectedApp === app.id) setView({ connectedApp: "" }, { replace: true });
              void toast(CONNECTED_COPY.removed(app.name));
            },
            onError: (error) => void failureToast(error, { retry: send }),
          });
        send();
      },
    });
  };

  const actions = canConnect ? (
    <>
      <Button icon={KeyIcon} data-testid="connected-add-token" onClick={() => setSheet({ kind: "token", thenAdd: false })}>
        {CONNECTED_COPY.addToken}
      </Button>
      <Button variant="primary" icon={PlusIcon} data-testid="connected-add" onClick={() => setSheet({ kind: "add" })}>
        {CONNECTED_COPY.add}
      </Button>
    </>
  ) : null;

  const failure = list.isError ? describeError(list.error) : null;
  const state: ViewState = list.isPending ? "loading" : failure ? "error" : apps.length === 0 ? "empty" : "ready";
  const showDetail = state === "ready";

  let detail: ReactNode = null;
  if (showDetail) {
    detail = selected ? (
      <AppDetail
        key={selected.id}
        orgId={orgId}
        app={selected}
        window={window}
        onWindowChange={setWindow}
        canConnect={canConnect}
        deniedReason={connectGate.reason}
        onReplace={() => setSheet({ kind: "replace", appId: selected.id })}
        onRemove={() => askRemove(selected.id)}
        removing={remove.isPending && remove.variables === selected.id}
      />
    ) : (
      <NoAppSelected gone={selectedId !== ""} />
    );
  }

  const replacing = sheet?.kind === "replace" ? (apps.find((app) => app.id === sheet.appId) ?? null) : null;

  return (
    <div data-testid="view-connected" data-state={state} data-app={selected?.id ?? ""} className="flex min-h-0 min-w-0 flex-col gap-6 overflow-y-auto pr-2">
      <PageHeader title={CONNECTED_COPY.title} description={CONNECTED_COPY.description} actions={actions} />
      {!canConnect ? (
        <div data-testid="connected-readonly-reason">
          <Callout variant="info" title={CONNECTED_COPY.readOnlyTitle}>
            {connectGate.reason ?? ""}
          </Callout>
        </div>
      ) : null}
      <div className="flex min-w-0 items-start gap-6">
        <section aria-label={CONNECTED_COPY.listLabel} data-testid="connected-list" className={showDetail ? "w-inspector-width shrink-0" : "flex-1"}>
          <List
            label={CONNECTED_COPY.listLabel}
            items={apps.map((app) => ({ id: app.id, title: app.name, secondary: CONNECTED_COPY.secondary(app) }))}
            density="two-line"
            selectedId={selected?.id ?? null}
            onSelect={select}
            loading={list.isPending}
            error={
              failure
                ? {
                    sentence: failure.text,
                    ...(failure.details ? { details: failure.details } : {}),
                    onRetry: () => void list.refetch(),
                    retrying: list.isFetching,
                  }
                : undefined
            }
            empty={
              canConnect
                ? {
                    title: CONNECTED_COPY.emptyTitle,
                    body: CONNECTED_COPY.emptyBody,
                    action: { label: CONNECTED_COPY.add, icon: PlusIcon, onClick: () => setSheet({ kind: "add" }) },
                  }
                : {
                    title: CONNECTED_COPY.emptyTitle,
                    body: CONNECTED_COPY.emptyReadOnlyBody,
                    action: { label: CONNECTED_COPY.add, icon: PlusIcon, onClick: () => undefined, disabledReason: connectGate.reason ?? "" },
                  }
            }
          />
        </section>
        {showDetail ? (
          <section aria-label={selected ? selected.name : CONNECTED_COPY.pickTitle} className="flex min-w-0 flex-1 flex-col gap-4">
            {detail}
          </section>
        ) : null}
      </div>

      {canConnect && sheet?.kind === "add" ? (
        <AddAppSheet
          orgId={orgId}
          tokens={tokens.data}
          tokensLoading={tokens.isPending}
          draft={draft}
          onDraftChange={setDraft}
          onAddToken={() => setSheet({ kind: "token", thenAdd: true })}
          onAdded={(app) => {
            setDraft(EMPTY_ADD_DRAFT);
            closeSheet();
            void toast(CONNECTED_COPY.added(app.name));
            // The new app opens on its timeline.
            setView({ connectedApp: app.id });
          }}
          onClose={() => {
            setDraft(EMPTY_ADD_DRAFT);
            closeSheet();
          }}
        />
      ) : null}
      {canConnect && sheet?.kind === "token" ? (
        <AnalyticsTokenSheet
          orgId={orgId}
          onSaved={(saved) => {
            void toast(CONNECTED_COPY.tokenSaved(saved.accountName));
            if (sheet.thenAdd) {
              setDraft((current) => ({ ...current, tokenRef: saved.tokenRef }));
              setSheet({ kind: "add" });
            } else closeSheet();
          }}
          onClose={() => setSheet(sheet.thenAdd ? { kind: "add" } : null)}
        />
      ) : null}
      {canConnect && replacing ? (
        <ReplaceKeySheet
          key={replacing.id}
          orgId={orgId}
          app={replacing}
          tokens={tokens.data}
          tokensLoading={tokens.isPending}
          tokensError={tokens.isError ? describeError(tokens.error) : null}
          onClose={closeSheet}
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
