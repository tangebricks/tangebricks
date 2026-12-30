import { KeyIcon, TrashIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import { describeError } from "../../copy/errors.ts";
import { useDeleteOAuthClient, useSaveOAuthClient } from "../../data/oauth-clients.ts";
import type { OAuthClientApp } from "../../data/oauth-clients.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { CodeBlock } from "../../ui/code-block.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { SheetSection } from "../../ui/sheet.tsx";

// Story 14.41: what signing in to an app needs, in the connect sheet: the callback address to register with the provider,
// and, for an owner or admin, the client id and secret the provider gave. Everybody else reads who can add them. The secret
// is write-only: it leaves the form as it is sent.

export interface OAuthClientFormProps {
  orgId: string | null;
  name: string;
  client: OAuthClientApp;
  canManage: boolean;
  /** The sign-in that waited for the client is starting. */
  starting: boolean;
  onBack: () => void;
  onSaved: () => void;
  onDeleted: () => void;
  onSaveKey: () => void;
}

export function OAuthClientForm({ orgId, name, client, canManage, starting, onBack, onSaved, onDeleted, onSaveKey }: OAuthClientFormProps) {
  const copy = CONNECTIONS_COPY.oauthClient;
  const save = useSaveOAuthClient(orgId);
  const remove = useDeleteOAuthClient(orgId);
  const [clientId, setClientId] = useState(client.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [tried, setTried] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const busy = save.isPending || remove.isPending;
  const failure = save.error
    ? { title: copy.saveFailed, error: describeError(save.error) }
    : remove.error
      ? { title: copy.deleteFailed, error: describeError(remove.error) }
      : null;

  const submit = () => {
    setTried(true);
    if (!clientId.trim() || !clientSecret.trim() || busy) return;
    remove.reset();
    setClientSecret("");
    setTried(false);
    save.mutate({ app: client.app, clientId: clientId.trim(), clientSecret: clientSecret.trim() }, { onSuccess: onSaved });
  };

  return (
    <SheetSection title={client.configured ? copy.changeTitle(name) : copy.addTitle(name)}>
      <form
        data-testid="oauth-client-form"
        className="flex min-w-0 flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="type-body text-text-secondary">{canManage ? copy.body(name) : copy.askOwner(name)}</p>
        <div className="flex min-w-0 flex-col gap-1">
          <p className="type-label text-text-primary">{copy.callback}</p>
          <CodeBlock label={copy.callback} code={client.callbackUrl} />
          <p className="type-caption text-text-secondary">{copy.callbackHelper(name)}</p>
        </div>
        {failure ? (
          <div role="alert" data-testid="oauth-client-error">
            <Callout variant="danger" title={failure.title} {...(failure.error.details ? { details: failure.error.details } : {})}>
              {failure.error.text}
            </Callout>
          </div>
        ) : null}
        {canManage ? (
          <>
            <Field label={copy.clientId} error={clientId.trim() ? null : copy.clientIdMissing} showError={tried}>
              <Input
                mono
                data-testid="oauth-client-id"
                autoComplete="off"
                spellCheck={false}
                value={clientId}
                onChange={(event) => setClientId(event.target.value)}
              />
            </Field>
            <Field
              label={copy.clientSecret}
              helper={client.app === "stripe" ? copy.clientSecretStripe : copy.clientSecretHelper}
              error={clientSecret.trim() ? null : copy.clientSecretMissing}
              showError={tried}
            >
              <Input
                mono
                type="password"
                data-testid="oauth-client-secret"
                autoComplete="new-password"
                value={clientSecret}
                onChange={(event) => setClientSecret(event.target.value)}
              />
            </Field>
          </>
        ) : null}
        {confirming ? (
          <div role="alert" data-testid="oauth-client-delete-warning">
            <Callout variant="warn" title={copy.deleteTitle(name)}>
              {copy.deleteBody}
            </Callout>
          </div>
        ) : null}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {canManage ? (
            <Button type="submit" variant="primary" data-testid="oauth-client-save" loading={save.isPending || starting}>
              {client.configured ? copy.replace : copy.save}
            </Button>
          ) : null}
          {canManage && client.configured ? (
            <Button
              variant="ghost"
              ref={deleteButton}
              data-testid="oauth-client-delete"
              icon={TrashIcon}
              loading={remove.isPending}
              onClick={() => {
                if (!confirming) setConfirming(true);
                else if (!busy) {
                  save.reset();
                  remove.mutate(client.app, { onSuccess: onDeleted });
                }
              }}
            >
              {confirming ? copy.deleteConfirm : copy.delete}
            </Button>
          ) : null}
          {confirming ? (
            <Button
              variant="ghost"
              data-testid="oauth-client-keep"
              onClick={() => {
                // This button goes away: the focus goes back to where it came from.
                deleteButton.current?.focus();
                setConfirming(false);
              }}
            >
              {copy.keep}
            </Button>
          ) : null}
          <Button variant="ghost" data-testid="oauth-client-back" onClick={onBack}>
            {copy.back}
          </Button>
          <Button variant="ghost" data-testid="oauth-client-save-key" icon={KeyIcon} onClick={onSaveKey}>
            {copy.saveKey}
          </Button>
        </div>
      </form>
    </SheetSection>
  );
}
