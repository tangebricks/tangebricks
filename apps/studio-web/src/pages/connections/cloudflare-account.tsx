import { ArrowsClockwiseIcon, CloudIcon, PlugsConnectedIcon } from "@phosphor-icons/react";
import type { CloudflareTokenMetadataSummary } from "../../api.ts";
import { CLOUDFLARE_SIGN_IN_COPY } from "../../copy/cloudflare-sign-in.ts";
import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import type { DescribedError } from "../../copy/errors.ts";
import type { Permission } from "../../data/permissions.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Card } from "../../ui/card.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Tag } from "../../ui/tag.tsx";
import { relativeAge } from "../../copy/time.ts";
import { CloudflareAccessLeft } from "./access-left.tsx";
import { cloudflareFace } from "./secret-face.ts";

// Story 11.10 (EXPERIENCE.md Connections): the Cloudflare account the project deploys to, from the environments answer's
// active token: the account's name and id, the token's last 4 characters and its status. Re-check asks Cloudflare
// again; Replace token and Connect Cloudflare open the Connect Cloudflare sheet (story 11.11); Disconnect asks first. All
// four ask the role helper for `manage_connections`. Story 11.11: the token's last check shows too (passed, or what it
// was missing), from the token's stored last check.

interface CloudflareRead {
  token: CloudflareTokenMetadataSummary | null;
  isPending: boolean;
  isError: boolean;
  error: DescribedError | null;
  isFetching: boolean;
  refetch: () => void;
}

export interface CloudflareAccountSectionProps {
  read: CloudflareRead;
  gate: Permission;
  now: number;
  rechecking: boolean;
  recheckFailure: DescribedError | null;
  /** The last disconnect ended the access in Studio, but Cloudflare did not confirm it. */
  accessLeft: boolean;
  onConnect: () => void;
  onRecheck: (token: CloudflareTokenMetadataSummary) => void;
  onReplace: (token: CloudflareTokenMetadataSummary) => void;
  onDisconnect: (token: CloudflareTokenMetadataSummary) => void;
}

export function CloudflareAccountSection({
  read,
  gate,
  now,
  rechecking,
  recheckFailure,
  accessLeft,
  onConnect,
  onRecheck,
  onReplace,
  onDisconnect,
}: CloudflareAccountSectionProps) {
  const copy = CONNECTIONS_COPY.cloudflare;
  if (read.isPending) {
    return (
      <section aria-label={copy.heading} data-testid="cloudflare-account" data-state="loading" className="flex min-w-0 flex-col">
        <Card title={copy.heading} loading headingLevel={2} />
      </section>
    );
  }
  if (read.isError) {
    return (
      <section aria-labelledby="connections-cloudflare-heading" data-testid="cloudflare-account" data-state="error" className="flex min-w-0 flex-col gap-3">
        <h2 id="connections-cloudflare-heading" className="type-h2 text-text-primary">
          {copy.heading}
        </h2>
        <div className="rounded-md elev-sunk px-4 py-6">
          <ErrorState
            sentence={read.error?.text ?? ""}
            onRetry={read.refetch}
            retrying={read.isFetching}
            {...(read.error?.details ? { details: read.error.details } : {})}
          />
        </div>
      </section>
    );
  }

  const token = read.token;
  const face = cloudflareFace(token);
  const checked = token ? relativeAge(token.lastVerifiedAt, now) : "";
  return (
    <section
      aria-labelledby="connections-cloudflare-heading"
      data-testid="cloudflare-account"
      data-state={token ? "connected" : "not-connected"}
      className="flex min-w-0 flex-col gap-4 rounded-md p-4 elev-1"
    >
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <CloudIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
            <h2 id="connections-cloudflare-heading" className="truncate type-h2 text-text-primary">
              {copy.heading}
            </h2>
            <span data-testid="cloudflare-connection-status" className="flex shrink-0">
              <Tag status={face.status}>{face.word}</Tag>
            </span>
          </div>
          <p className="type-body text-text-secondary">{token ? copy.intro : `${copy.intro} ${copy.notConnectedBody}`}</p>
        </div>
        {gate.allowed ? (
          token ? (
            <div className="flex shrink-0 items-center gap-2">
              <Button data-testid="cloudflare-recheck-button" icon={ArrowsClockwiseIcon} loading={rechecking} onClick={() => onRecheck(token)}>
                {copy.recheck}
              </Button>
              <Button data-testid="cloudflare-replace-token-button" onClick={() => onReplace(token)}>
                {token.signedIn ? CLOUDFLARE_SIGN_IN_COPY.again : copy.replace}
              </Button>
              <Button variant="ghost" data-testid="cloudflare-disconnect-button" onClick={() => onDisconnect(token)}>
                {copy.disconnect}
              </Button>
            </div>
          ) : (
            <Button variant="primary" data-testid="connect-cloudflare-button" icon={PlugsConnectedIcon} onClick={onConnect}>
              {copy.connect}
            </Button>
          )
        ) : null}
      </div>
      {token ? (
        <dl className="grid min-w-0 grid-cols-3 gap-4 rounded elev-sunk p-3">
          <div className="flex min-w-0 flex-col gap-1">
            <dt className="type-caption text-text-muted">{copy.account}</dt>
            <dd data-testid="cloudflare-connected-account-name" className="truncate type-body text-text-primary">
              {token.accountName}
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt className="type-caption text-text-muted">{copy.accountId}</dt>
            <dd data-testid="cloudflare-connected-account-id" className="truncate type-mono text-text-primary">
              {token.accountId}
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt className="type-caption text-text-muted">{token.signedIn ? CLOUDFLARE_SIGN_IN_COPY.method : copy.token}</dt>
            <dd className="flex min-w-0 flex-wrap items-baseline gap-x-3 text-text-primary">
              <span data-testid="cloudflare-connected-token-hint" className={token.signedIn ? "type-body" : "type-mono"}>
                {token.signedIn ? CLOUDFLARE_SIGN_IN_COPY.signedIn : token.tokenLast4 ? `••••${token.tokenLast4}` : copy.tokenHidden}
              </span>
              {checked ? <span className="type-caption text-text-secondary tabular-nums">{CONNECTIONS_COPY.checked(checked)}</span> : null}
            </dd>
          </div>
          {token.lastCheck ? (
            <div className="col-span-3 flex min-w-0 flex-col gap-1">
              <dt className="type-caption text-text-muted">{copy.lastCheck}</dt>
              <dd
                data-testid="cloudflare-last-check"
                data-ok={token.lastCheck.ok ? "true" : "false"}
                className="flex min-w-0 flex-wrap items-center gap-2 type-body"
              >
                <Tag status={token.lastCheck.ok ? "ok" : "danger"}>
                  {token.lastCheck.ok
                    ? copy.lastCheckPassed
                    : token.lastCheck.missingPermissions.length > 0
                      ? copy.lastCheckMissing(token.lastCheck.missingPermissions)
                      : token.signedIn
                        ? CLOUDFLARE_SIGN_IN_COPY.lastCheckFailed
                        : copy.lastCheckFailed}
                </Tag>
                <span className="type-caption text-text-secondary tabular-nums">{relativeAge(token.lastCheck.at, now)}</span>
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {accessLeft && !token ? <CloudflareAccessLeft>{CLOUDFLARE_SIGN_IN_COPY.leftAfterDisconnect}</CloudflareAccessLeft> : null}
      {recheckFailure ? (
        <div role="alert" data-testid="cloudflare-recheck-error">
          <Callout
            variant="danger"
            title={token?.signedIn ? CLOUDFLARE_SIGN_IN_COPY.recheckFailed : copy.recheckFailed}
            {...(recheckFailure.details ? { details: recheckFailure.details } : {})}
          >
            {recheckFailure.text}
          </Callout>
        </div>
      ) : null}
    </section>
  );
}
