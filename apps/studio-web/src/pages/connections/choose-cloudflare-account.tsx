import { PlugsConnectedIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { CloudflareAccountChoice, CloudflareConnectLeftovers, CloudflarePermissionStatusRow } from "../../api.ts";
import { CLOUDFLARE_SIGN_IN_COPY as copy } from "../../copy/cloudflare-sign-in.ts";
import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import { describeError, errorCodeOf } from "../../copy/errors.ts";
import { useCloudflareChanged } from "../../data/cloudflare-account.ts";
import { chooseCloudflareAccount, useUnfinishedCloudflareSignIn } from "../../data/cloudflare-sign-in.ts";
import type { UnfinishedCloudflareSignIn } from "../../data/cloudflare-sign-in.ts";
import { useCan } from "../../data/permissions.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { CheckList } from "../../ui/check-list.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { RadioGroup } from "../../ui/radio-group.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { CloudflareAccessLeft } from "./access-left.tsx";
import { EnvironmentRepairButton } from "./environment-repair.tsx";

// Story 16.6: the person signed in at Cloudflare and now chooses the account Studio deploys to. Nothing is connected
// before Studio checked the chosen account's rights. The sheet never ends the sign-in itself: `onStop` and `onSignInAgain`
// do (the host), because a reload must bring the choice back.

/** From this many accounts on, the list can be searched. */
const SEARCH_FROM = 8;
/** Studio's API lists no more than these (copy.firstOnly names the number). */
const MAX_ACCOUNTS = 200;

export interface ChooseCloudflareAccountSheetProps {
  tokenRef: string;
  projectId: string | null;
  /** The sign-in loaded: its organization and project. */
  onFound: (signIn: UnfinishedCloudflareSignIn) => void;
  /** Ends the unfinished sign-in and closes. */
  onStop: () => void;
  /** Ends the unfinished sign-in and opens the connect sheet. */
  onSignInAgain: () => void;
  /** The account is connected: the sign-in is not unfinished any more. */
  onConnected: () => void;
  onClose: () => void;
  /** Ends the sign-in and opens the repair of deploy settings of another organization. */
  onRepair: () => void;
}

interface Failure {
  accountId: string;
  code: string;
  title: string;
  text: string;
  details: string | null;
  permissions: CloudflarePermissionStatusRow[] | null;
}

export function ChooseCloudflareAccountSheet({
  tokenRef,
  projectId,
  onFound,
  onStop,
  onSignInAgain,
  onConnected,
  onClose,
  onRepair,
}: ChooseCloudflareAccountSheetProps) {
  const gate = useCan("manage_connections");
  const signIn = useUnfinishedCloudflareSignIn(tokenRef);
  const changed = useCloudflareChanged(signIn.data?.projectId ?? projectId);
  const [picked, setPicked] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [tried, setTried] = useState(false);
  const [checking, setChecking] = useState<CloudflareAccountChoice | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [connected, setConnected] = useState<{ accountName: string; leftovers: CloudflareConnectLeftovers } | null>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const found = signIn.data ?? null;
  const onFoundNow = useRef(onFound);
  onFoundNow.current = onFound;
  useEffect(() => {
    if (found) onFoundNow.current(found);
  }, [found]);
  // The button that was pressed is gone once the account is connected: focus goes to the one that is left.
  useEffect(() => {
    if (connected) doneRef.current?.focus();
  }, [connected]);

  const accounts = found?.accounts ?? [];
  const chosenId = picked ?? (accounts.length === 1 ? accounts[0]!.id : null);
  const chosen = accounts.find((account) => account.id === chosenId) ?? null;
  const words = search.trim().toLowerCase();
  // The chosen account always stays in the list, so what is confirmed is always in view.
  const shown = accounts.filter((account) => account.id === chosenId || `${account.name} ${account.id}`.toLowerCase().includes(words));
  // The sign-in ended (used, stopped in another tab, too old): only a new one helps.
  const loadError = signIn.isError ? describeError(signIn.error) : null;
  const loadCode = errorCodeOf(signIn.error);
  const over = loadCode === "CLOUDFLARE_SIGN_IN_NOT_FOUND" || failure?.code === "CLOUDFLARE_SIGN_IN_NOT_FOUND";
  const roleReason = gate.allowed ? null : (gate.reason ?? "");

  const connect = async () => {
    setTried(true);
    if (!chosen || checking || !gate.allowed) return;
    setFailure(null);
    setChecking(chosen);
    const answer = await chooseCloudflareAccount(tokenRef, chosen.id);
    // The answer counts also when the person went to another page meanwhile.
    if (answer.ok || answer.error.code === "CLOUDFLARE_SIGN_IN_NOT_FOUND") changed();
    if (!mounted.current) return;
    setChecking(null);
    if (answer.ok) {
      setConnected({ accountName: answer.accountName, leftovers: answer.leftovers });
      onConnected();
      return;
    }
    const { error, permissions } = answer;
    const described = describeError(error);
    const missing = error.code === "MISSING_REQUIRED_PERMISSIONS";
    setFailure({
      accountId: chosen.id,
      code: error.code,
      title: missing ? copy.missingTitle(chosen.name) : error.code === "CLOUDFLARE_SIGN_IN_NOT_FOUND" ? copy.ended : copy.connectFailed,
      text: missing ? (accounts.length > 1 ? copy.missingBody : copy.missingBodyOne) : error.status === 0 ? copy.noAnswer : described.text,
      details: missing || error.status === 0 ? null : described.details,
      permissions: missing ? permissions : null,
    });
  };

  const state = connected ? "connected" : checking ? "checking" : over ? "ended" : signIn.isError ? "error" : !found ? "loading" : failure ? "failed" : "ready";

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (next || checking) return;
        if (connected) onClose();
        else onStop();
      }}
      title={copy.chooseTitle}
      description={copy.chooseDescription}
      footer={
        connected ? (
          <Button ref={doneRef} variant="primary" data-testid="cf-done-button" onClick={onClose}>
            {CONNECTIONS_COPY.cloudflareSheet.done}
          </Button>
        ) : (
          <>
            <Button data-testid="cf-stop-button" disabled={checking !== null} disabledReason={checking ? copy.checkingReason : ""} onClick={onStop}>
              {copy.stop}
            </Button>
            {over ? (
              <Button variant="primary" data-testid="cf-sign-in-again-button" onClick={onSignInAgain}>
                {copy.signInAgain}
              </Button>
            ) : found ? (
              <Button
                variant="primary"
                icon={PlugsConnectedIcon}
                data-testid="cf-connect-account-button"
                loading={checking !== null}
                disabled={roleReason !== null}
                disabledReason={roleReason ?? ""}
                onClick={() => void connect()}
              >
                {copy.connect}
              </Button>
            ) : null}
          </>
        )
      }
    >
      <form
        data-testid="choose-cloudflare-account-sheet"
        data-state={state}
        className="contents"
        onSubmit={(event) => {
          event.preventDefault();
          void connect();
        }}
      >
        {connected ? (
          <>
            <div role="status" data-testid="cf-connected">
              <Callout variant="success" title={CONNECTIONS_COPY.cloudflareSheet.connected(connected.accountName)}>
                {connected.leftovers.notConnected.length > 0
                  ? CONNECTIONS_COPY.cloudflareSheet.notConnected(connected.leftovers.notConnected)
                  : copy.connectedBody}
              </Callout>
            </div>
            <ConnectLeftovers leftovers={connected.leftovers} />
          </>
        ) : signIn.isError && !over ? (
          <div role="alert" data-testid="cf-accounts-error">
            <ErrorState
              sentence={loadError?.text ?? copy.loadFailed}
              onRetry={() => void signIn.refetch()}
              retrying={signIn.isFetching}
              {...(loadError?.details ? { details: loadError.details } : {})}
            />
          </div>
        ) : over ? (
          <div role="alert" data-testid="cf-sign-in-over">
            <Callout variant="warn" title={copy.ended}>
              {failure?.text ?? loadError?.text}
            </Callout>
          </div>
        ) : !found ? (
          <Loading label={copy.chooseLoading}>
            <Skeleton shape="row" className="w-full" />
            <Skeleton shape="row" className="w-full" />
          </Loading>
        ) : (
          <>
            <p role="status" data-testid="cf-checking" className={checking ? "type-body text-text-secondary" : "sr-only"}>
              {checking ? copy.checking(checking.name) : ""}
            </p>
            {failure ? (
              <div role="alert" data-testid="cf-choose-error">
                <Callout variant="danger" title={failure.title} {...(failure.details ? { details: failure.details } : {})}>
                  <div className="flex min-w-0 flex-col items-start gap-2">
                    <p>{failure.text}</p>
                    {failure.code === "ENVIRONMENT_ORG_CONFLICT" ? <EnvironmentRepairButton onOpen={onRepair} /> : null}
                    {failure.permissions ? (
                      <Button size="dense" data-testid="cf-sign-in-again-button" onClick={onSignInAgain}>
                        {copy.signInAgain}
                      </Button>
                    ) : null}
                  </div>
                </Callout>
              </div>
            ) : null}
            {failure?.permissions ? (
              <SheetSection title={copy.rights}>
                <CheckList
                  label={copy.rights}
                  items={failure.permissions.map((row) => ({
                    id: row.id,
                    status: row.granted ? "ok" : "danger",
                    word: row.granted ? copy.granted : copy.missing,
                    sentence: row.label,
                    testId: `cf-right-${row.id}`,
                  }))}
                />
              </SheetSection>
            ) : null}
            {accounts.length >= SEARCH_FROM ? (
              <Field label={copy.search} helper={copy.searchHelper(shown.length, accounts.length)}>
                <Input
                  type="search"
                  data-testid="cf-account-search"
                  autoComplete="off"
                  spellCheck={false}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </Field>
            ) : null}
            {accounts.length >= MAX_ACCOUNTS ? <p className="type-body text-text-secondary">{copy.firstOnly}</p> : null}
            {shown.length > 0 ? (
              <RadioGroup
                label={copy.accountsLabel}
                // The parent decides the value: "" is no choice yet.
                value={chosenId ?? ""}
                onValueChange={(next) => {
                  setPicked(next);
                  setFailure(null);
                }}
                error={chosen ? null : copy.chooseFirst}
                showError={tried}
                {...(checking ? { disabledReason: copy.checkingReason } : roleReason ? { disabledReason: roleReason } : {})}
                options={shown.map((account) => ({
                  value: account.id,
                  label: <span className="break-words">{account.name}</span>,
                  description: <span className="type-mono break-all">{account.id}</span>,
                }))}
              />
            ) : (
              <p role="status" data-testid="cf-no-account-match" className="type-body text-text-secondary">
                {copy.noMatch}
              </p>
            )}
          </>
        )}
      </form>
    </Sheet>
  );
}

/** What connecting could not do about the connection it replaced. */
export function ConnectLeftovers({ leftovers }: { leftovers: CloudflareConnectLeftovers }) {
  return (
    <>
      {leftovers.oldTokenKept ? (
        <Callout variant="warn" title={CONNECTIONS_COPY.cloudflareSheet.oldTokenKeptTitle}>
          {CONNECTIONS_COPY.cloudflareSheet.oldTokenKept}
        </Callout>
      ) : null}
      {leftovers.oldAccessLeft ? (
        <CloudflareAccessLeft>
          {copy.leftAfterReplace} {copy.leftAfterReplaceNew}
        </CloudflareAccessLeft>
      ) : null}
    </>
  );
}
