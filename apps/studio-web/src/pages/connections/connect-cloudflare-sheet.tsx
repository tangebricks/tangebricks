import { ArrowsClockwiseIcon, CloudIcon, PlugsConnectedIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { StudioApiError, connectLeftovers } from "../../api.ts";
import type { CloudflareAccountChoice, CloudflareConnectLeftovers, CloudflarePermissionStatusRow } from "../../api.ts";
import { useRouter } from "@tanstack/react-router";
import { CLOUDFLARE_SIGN_IN_COPY as signInCopy, cloudflareReturnText } from "../../copy/cloudflare-sign-in.ts";
import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import { describeError } from "../../copy/errors.ts";
import type { DescribedError } from "../../copy/errors.ts";
import {
  discardPendingCloudflareToken,
  recordCloudflareFunnelStep,
  useCloudflareTemplateUrl,
  useRecheckPendingCloudflareToken,
  useVerifyCloudflareToken,
} from "../../data/cloudflare-account.ts";
import { startCloudflareSignIn } from "../../data/cloudflare-sign-in.ts";
import type { CloudflareReplacing } from "../../data/cloudflare-sign-in.ts";
import { useCloudflareSignInOffered } from "../../data/cloudflare-tokens.ts";
import { useCan } from "../../data/permissions.ts";
import { safeHref } from "../../safe-href.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { CheckList } from "../../ui/check-list.tsx";
import type { CheckListItem } from "../../ui/check-list.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { ExternalLink } from "../../ui/link.tsx";
import { Select } from "../../ui/select.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { CloudflareAccessLeft, CloudflareAuthorizationsLink } from "./access-left.tsx";
import { ConnectLeftovers } from "./choose-cloudflare-account.tsx";
import { EnvironmentRepairButton } from "./environment-repair.tsx";

// Story 11.11 (EXPERIENCE.md Connections; component-specs 12, 22; AD-7, AD-10, AD-13): connecting the Cloudflare account,
// or replacing its token, in three steps. 1. Create a token: Cloudflare's token page opens with Studio's four permissions
// chosen (the link carries no account id). 2. Paste it, with the account id when the token reaches more than one account.
// 3. The permissions: what Cloudflare says the token has, each missing one with its "Fix in Cloudflare" link.
//
// The token is a secret. It is typed into a masked field, sent once and cleared from the form as it is sent; it is never
// put in the query cache (the check is not a react-query mutation), the store, storage or any error text. A working token
// that only lacks a permission is saved pending on the server: Re-check then asks Cloudflare again with that stored token,
// so the person fixes the token in Cloudflare and never pastes it twice. A pending token left behind (the sheet closed
// before a check passed) is deleted.
//
// Story 16.6: when this Studio has a Cloudflare sign-in, that is the way the sheet opens with, and the token is the second
// one. The browser leaves for Cloudflare's page; the choice of the account follows in choose-cloudflare-account.tsx.
//
// The sheet opens behind can('manage_connections') and asks again inside.

type PermissionId = CloudflarePermissionStatusRow["id"];
const PERMISSION_IDS: PermissionId[] = ["account_settings_read", "workers_scripts_edit", "d1_edit", "queues_edit"];

export interface ConnectCloudflareSheetProps {
  projectId: string | null;
  orgId: string | null;
  /** The token Replace token replaces; null to connect an account. */
  replacing: CloudflareReplacing | null;
  /** Why a sign-in at Cloudflare came back without an account to choose. */
  returned?: { code: string | null; accessLeft: boolean };
  /** An earlier sign-in was ended, but nobody confirmed that its access at Cloudflare ended too. */
  accessLeft?: boolean;
  /** Where a sign-in at Cloudflare brings the person back to; the page they are on when absent. */
  returnTo?: string | null;
  onClose: () => void;
  /** Closes the sheet and opens the repair, when connecting is refused because of deploy settings of another organization. */
  onRepair: () => void;
}

export function ConnectCloudflareSheet({
  projectId,
  orgId,
  replacing,
  returned,
  accessLeft: endedUnsure = false,
  returnTo = null,
  onClose,
  onRepair,
}: ConnectCloudflareSheetProps) {
  const copy = CONNECTIONS_COPY.cloudflareSheet;
  const gate = useCan("manage_connections");
  const templateUrl = useCloudflareTemplateUrl(orgId);
  const { verify, pending: verifying } = useVerifyCloudflareToken(projectId, orgId);
  const recheck = useRecheckPendingCloudflareToken(projectId, orgId);

  const [token, setToken] = useState("");
  const [tried, setTried] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [accounts, setAccounts] = useState<CloudflareAccountChoice[]>([]);
  const [rows, setRows] = useState<CloudflarePermissionStatusRow[] | null>(null);
  const [failure, setFailure] = useState<{ title: string; error: DescribedError; repair?: boolean } | null>(
    returned
      ? {
          title: signInCopy.returnFailed,
          error: { text: cloudflareReturnText(returned.code), serverMessage: null, details: null },
          repair: returned.code === "ENVIRONMENT_ORG_CONFLICT",
        }
      : null,
  );
  const accessLeft = returned?.accessLeft === true || endedUnsure;
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | null;
  const offered = useCloudflareSignInOffered(orgId);
  const [byToken, setByToken] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const switched = useRef(false);
  const otherWay = useRef<HTMLButtonElement>(null);
  const way = offered.isPending && orgId ? "loading" : offered.data === true && !byToken ? "sign-in" : "token";
  const [pendingRef, setPendingRef] = useState<string | null>(null);
  const [connected, setConnected] = useState<string | null>(null);
  const [leftovers, setLeftovers] = useState<CloudflareConnectLeftovers | null>(null);

  // A pending token the sheet leaves unfinished is deleted when it closes (or unmounts: another project, a role change).
  const pendingRefNow = useRef<string | null>(null);
  pendingRefNow.current = pendingRef;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    recordCloudflareFunnelStep(orgId, projectId, "wizard_opened");
    return () => {
      mounted.current = false;
      if (pendingRefNow.current) discardPendingCloudflareToken(orgId, pendingRefNow.current);
    };
    // Once per sheet: the org and project don't change while it is open (the page closes it on a project change).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The browser's Back from Cloudflare's page can show this page as it was left: the button works again.
  useEffect(() => {
    const onShow = () => setLeaving(false);
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  const signIn = async () => {
    if (!gate.allowed || leaving || !router) return;
    setLeaving(true);
    setFailure(null);
    try {
      const url = await startCloudflareSignIn({ projectId, orgId, replacing }, returnTo ?? router.state.location.href);
      if (mounted.current) await router.navigate({ href: url });
    } catch (error) {
      if (!mounted.current) return;
      setLeaving(false);
      const code = error instanceof StudioApiError ? error.code : null;
      // It was turned off meanwhile: the token is the way that is left.
      if (code === "CLOUDFLARE_SIGN_IN_NOT_SET_UP") setByToken(true);
      setFailure({ title: signInCopy.startFailed, error: describeError(error), repair: code === "ENVIRONMENT_ORG_CONFLICT" });
    }
  };

  const tokenError = token.trim() ? null : copy.tokenMissing;
  const busy = verifying || recheck.isPending;

  const forgetPending = () => {
    if (pendingRef) discardPendingCloudflareToken(orgId, pendingRef);
    pendingRefNow.current = null;
    setPendingRef(null);
  };

  const check = async () => {
    setTried(true);
    if (!gate.allowed || busy || tokenError) return;
    const sent = token.trim();
    // Write-only: the token leaves the form as it is sent.
    setToken("");
    setTried(false);
    setFailure(null);
    forgetPending();
    const answer = await verify({
      token: sent,
      ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
      ...(replacing ? { replaceTokenRef: replacing.tokenRef } : {}),
    });
    // Closed while the check ran: a token it saved pending is deleted as soon as the answer names it.
    if (!mounted.current) {
      if (!("thrown" in answer) && !answer.ok && answer.pendingTokenRef) discardPendingCloudflareToken(orgId, answer.pendingTokenRef);
      return;
    }
    if ("thrown" in answer) {
      setFailure({ title: copy.failed, error: describeError(answer.thrown) });
      return;
    }
    if (answer.ok) {
      setRows(answer.verification.permissions);
      setLeftovers(answer.leftovers);
      setConnected(answer.accountName);
      return;
    }
    const found = answer.error.permissions ?? answer.verification?.permissions ?? null;
    if (found) setRows(found);
    if (answer.verification?.accounts && answer.verification.accounts.length > 1) setAccounts(answer.verification.accounts);
    if (answer.pendingTokenRef) setPendingRef(answer.pendingTokenRef);
    setFailure({
      title: copy.failed,
      error: describeError(new StudioApiError(answer.status, answer.error.code, answer.error.message)),
      repair: answer.error.code === "ENVIRONMENT_ORG_CONFLICT",
    });
  };

  const runRecheck = () => {
    if (!gate.allowed || busy || !pendingRef) return;
    setFailure(null);
    recheck.mutate(
      { tokenRef: pendingRef, ...(replacing ? { replaceTokenRef: replacing.tokenRef } : {}) },
      {
        onSuccess: (answer) => {
          setRows(answer.verification.permissions);
          if (answer.ok) {
            // Connected now: the token is the org's, not a pending one to delete.
            setPendingRef(null);
            setLeftovers(connectLeftovers(answer));
            setConnected(answer.token.accountName);
            return;
          }
          setFailure({
            title: copy.stillMissing,
            error: describeError(new StudioApiError(200, "MISSING_REQUIRED_PERMISSIONS", answer.verification.summaryMessage)),
          });
        },
        onError: (error) =>
          setFailure({
            title: copy.failed,
            error: describeError(error),
            repair: error instanceof StudioApiError && error.code === "ENVIRONMENT_ORG_CONFLICT",
          }),
      },
    );
  };

  const switchWay = (toToken: boolean) => {
    forgetPending();
    setToken("");
    setTried(false);
    setRows(null);
    setFailure(null);
    setByToken(toToken);
    switched.current = true;
  };
  // The button that was pressed is gone: its counterpart gets the focus.
  useEffect(() => {
    if (switched.current) otherWay.current?.focus();
    switched.current = false;
  }, [byToken]);

  const close = () => {
    forgetPending();
    setToken("");
    onClose();
  };

  const checklist: CheckListItem[] = PERMISSION_IDS.map((id) => {
    const row = rows?.find((r) => r.id === id) ?? null;
    const label = row?.label ?? copy.permissionLabels[id];
    if (!row) return { id, status: "neutral", word: copy.notChecked, sentence: label, testId: `cf-perm-row-${id}` };
    if (row.granted) return { id, status: "ok", word: copy.granted, sentence: label, testId: `cf-perm-row-${id}` };
    const href = safeHref(row.remediationUrl) ?? safeHref(templateUrl);
    return {
      id,
      status: "danger",
      word: copy.missing,
      sentence: label,
      ...(row.plainError ? { meta: row.plainError } : {}),
      ...(href
        ? {
            fix: (
              <ExternalLink href={href} data-testid={`cf-fix-link-${id}`} onClick={() => recordCloudflareFunnelStep(orgId, projectId, "template_link_clicked")}>
                {copy.fix}
              </ExternalLink>
            ),
          }
        : {}),
      testId: `cf-perm-row-${id}`,
    };
  });

  const createHref = safeHref(templateUrl);
  const roleReason = gate.allowed ? null : (gate.reason ?? "");
  const state = connected ? "connected" : busy ? "checking" : pendingRef ? "needs-permissions" : failure ? "failed" : rows ? "checked" : "ready";

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        // Esc and the overlay wait for a running Re-check: closing would delete the token it may be connecting.
        if (!next && !recheck.isPending) close();
      }}
      title={
        !replacing
          ? copy.title
          : replacing.ended || offered.data === true || !replacing.accountName
            ? signInCopy.againTitle(replacing.accountName)
            : copy.replaceTitle(replacing.accountName)
      }
      description={copy.description}
      footer={
        connected ? (
          <Button variant="primary" data-testid="cf-done-button" onClick={close}>
            {copy.done}
          </Button>
        ) : (
          <>
            <Button data-testid="cf-cancel-button" disabled={recheck.isPending} disabledReason={recheck.isPending ? copy.recheckRunning : ""} onClick={close}>
              {copy.cancel}
            </Button>
            {way === "sign-in" ? (
              <Button
                variant="primary"
                icon={CloudIcon}
                data-testid="cf-sign-in-button"
                loading={leaving}
                disabled={roleReason !== null}
                disabledReason={roleReason ?? ""}
                onClick={() => void signIn()}
              >
                {signInCopy.signIn}
              </Button>
            ) : null}
            {way === "token" ? (
              <Button
                variant="primary"
                icon={PlugsConnectedIcon}
                data-testid="cf-verify-submit-button"
                loading={verifying}
                disabled={roleReason !== null}
                disabledReason={roleReason ?? ""}
                onClick={() => void check()}
              >
                {copy.check}
              </Button>
            ) : null}
          </>
        )
      }
    >
      <form
        data-testid="connect-cloudflare-sheet"
        data-state={state}
        className="contents"
        onSubmit={(event) => {
          event.preventDefault();
          if (way === "token") void check();
        }}
      >
        {connected ? (
          <div role="status" data-testid="cf-connected">
            <Callout variant="success" title={copy.connected(connected)}>
              {leftovers && leftovers.notConnected.length > 0 ? copy.notConnected(leftovers.notConnected) : copy.connectedBody}
            </Callout>
            {leftovers ? <ConnectLeftovers leftovers={leftovers} /> : null}
          </div>
        ) : null}
        {failure ? (
          <div role="alert" data-testid="cf-verification-error">
            <Callout variant="danger" title={failure.title} {...(failure.error.details ? { details: failure.error.details } : {})}>
              <div className="flex min-w-0 flex-col gap-2">
                <p>{failure.error.text}</p>
                {failure.repair ? (
                  <EnvironmentRepairButton
                    onOpen={() => {
                      close();
                      onRepair();
                    }}
                  />
                ) : null}
              </div>
            </Callout>
          </div>
        ) : null}

        {accessLeft && !connected ? <CloudflareAccessLeft>{signInCopy.leftAfterReturn}</CloudflareAccessLeft> : null}

        {way === "loading" ? (
          <Loading label={signInCopy.loading}>
            <Skeleton shape="row" className="w-full" />
            <Skeleton shape="row" className="w-full" />
          </Loading>
        ) : null}
        {way === "sign-in" ? (
          <SheetSection title={signInCopy.heading}>
            <div data-testid="cf-sign-in-way" className="flex min-w-0 flex-col items-start gap-3">
              <p className="type-body text-text-secondary">{signInCopy.body}</p>
              {replacing ? <p className="type-body text-text-secondary">{signInCopy.replaces}</p> : null}
              {replacing?.ended ? (
                <p className="type-body text-text-secondary">
                  {signInCopy.endedFirst} <CloudflareAuthorizationsLink />
                </p>
              ) : null}
              <div className="flex min-w-0 flex-col gap-1">
                <p className="type-body text-text-secondary">{signInCopy.rightsLead}</p>
                <ul className="flex min-w-0 list-disc flex-col gap-1 pl-4 type-body text-text-primary">
                  {PERMISSION_IDS.map((id) => (
                    <li key={id}>{copy.permissionLabels[id]}</li>
                  ))}
                </ul>
              </div>
              <Button
                ref={otherWay}
                variant="ghost"
                className="-ml-3"
                data-testid="cf-use-token-button"
                disabled={leaving}
                disabledReason=""
                onClick={() => switchWay(true)}
              >
                {signInCopy.useToken}
              </Button>
            </div>
          </SheetSection>
        ) : null}
        {way === "token" ? (
          <>
            {offered.data === true && !connected ? (
              <Button
                ref={otherWay}
                variant="ghost"
                className="-ml-3 self-start"
                data-testid="cf-use-sign-in-button"
                disabled={busy}
                disabledReason=""
                onClick={() => switchWay(false)}
              >
                {signInCopy.useSignIn}
              </Button>
            ) : null}
            <SheetSection title={copy.createTitle}>
              <div className="flex min-w-0 flex-col gap-2">
                <p className="type-body text-text-secondary">{copy.createBody}</p>
                {createHref ? (
                  <ExternalLink
                    href={createHref}
                    data-testid="cf-create-token-link"
                    onClick={() => recordCloudflareFunnelStep(orgId, projectId, "template_link_clicked")}
                  >
                    {copy.createLink}
                  </ExternalLink>
                ) : null}
              </div>
            </SheetSection>

            <SheetSection title={copy.pasteTitle}>
              <div className="flex min-w-0 flex-col gap-4">
                <Field
                  label={copy.token}
                  helper={copy.tokenHelper}
                  error={tokenError}
                  showError={tried}
                  {...(roleReason ? { disabledReason: roleReason } : {})}
                >
                  <Input
                    mono
                    type="password"
                    data-testid="cf-token-input"
                    autoComplete="off"
                    spellCheck={false}
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                  />
                </Field>
                {accounts.length > 1 ? (
                  <Field label={copy.account}>
                    <Select
                      options={accounts.map((a) => ({ value: a.id, label: `${a.name} (${a.id})` }))}
                      value={accountId || null}
                      onValueChange={(next) => setAccountId(next ?? "")}
                    />
                  </Field>
                ) : (
                  <Field label={copy.accountId} helper={copy.accountIdHelper} {...(roleReason ? { disabledReason: roleReason } : {})}>
                    <Input
                      mono
                      data-testid="cf-account-id-input"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={copy.accountIdPlaceholder}
                      value={accountId}
                      onChange={(event) => setAccountId(event.target.value)}
                    />
                  </Field>
                )}
              </div>
            </SheetSection>

            <SheetSection title={copy.permissionsTitle}>
              <div data-testid="cf-permissions-checklist" className="flex min-w-0 flex-col gap-3">
                <p className="type-body text-text-secondary">{copy.permissionsBody}</p>
                <CheckList label={copy.permissionsTitle} items={checklist} />
                {pendingRef && !connected ? (
                  <div className="flex min-w-0 flex-wrap items-center gap-3">
                    <Button
                      icon={ArrowsClockwiseIcon}
                      data-testid="cf-recheck-button"
                      loading={recheck.isPending}
                      disabled={roleReason !== null}
                      disabledReason={roleReason ?? ""}
                      onClick={runRecheck}
                    >
                      {copy.recheck}
                    </Button>
                    <p className="min-w-0 type-caption text-text-secondary">{copy.recheckHelper}</p>
                  </div>
                ) : null}
              </div>
            </SheetSection>
          </>
        ) : null}
      </form>
    </Sheet>
  );
}
