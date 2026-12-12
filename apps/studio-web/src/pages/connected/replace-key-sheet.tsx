import { useId, useState } from "react";
import type { CloudflareTokenMetadataSummary, ConnectedProjectSummary } from "../../api.ts";
import { CONNECTED_COPY } from "../../copy/connected.ts";
import { describeError } from "../../copy/errors.ts";
import type { DescribedError } from "../../copy/errors.ts";
import { useReplaceAppSecrets } from "../../data/connected.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Select } from "../../ui/select.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { replaceTokenOptions } from "./connected-face.ts";

// Story 11.19 (story 3.10 behaviour): replaces an app's status key and/or its analytics token in place, so the app
// keeps its saved flip dates. Both are write-only: the key on file is never shown, only its hint; a field left empty
// keeps what is on file. The sheet says plainly that the replaced key stops being used at once. The new key lives only
// in this sheet: it is cleared as soon as it is sent, and goes when the sheet closes.

export interface ReplaceKeySheetProps {
  orgId: string;
  app: ConnectedProjectSummary;
  tokens: CloudflareTokenMetadataSummary[] | undefined;
  tokensLoading: boolean;
  tokensError: DescribedError | null;
  onClose: () => void;
}

export function ReplaceKeySheet({ orgId, app, tokens, tokensLoading, tokensError, onClose }: ReplaceKeySheetProps) {
  const formId = useId();
  const replace = useReplaceAppSecrets(orgId, app.id);
  const [statusKey, setStatusKey] = useState("");
  const [tokenRef, setTokenRef] = useState("");
  const [emptyError, setEmptyError] = useState(false);
  const [savedHint, setSavedHint] = useState<string | null>(null);
  const failure = replace.error ? describeError(replace.error) : null;

  const save = async () => {
    setSavedHint(null);
    const body = { ...(statusKey ? { statusKey } : {}), ...(tokenRef ? { tokenRef } : {}) };
    if (!body.statusKey && !body.tokenRef) {
      setEmptyError(true);
      return;
    }
    setEmptyError(false);
    // Write-only: the key leaves the form as it is sent.
    setStatusKey("");
    setTokenRef("");
    const updated = await replace.send(body);
    if (updated) setSavedHint(updated.statusKeyHint);
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={CONNECTED_COPY.replaceTitle(app.name)}
      description={CONNECTED_COPY.replaceDescription}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {CONNECTED_COPY.close}
          </Button>
          <Button variant="primary" type="submit" form={formId} data-testid={`connected-replace-submit-${app.id}`} loading={replace.pending}>
            {CONNECTED_COPY.replaceSubmit}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        data-testid={`connected-replace-form-${app.id}`}
        aria-label={CONNECTED_COPY.replaceTitle(app.name)}
        className="contents"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {emptyError ? (
          <div role="alert" data-testid={`connected-replace-empty-${app.id}`}>
            <Callout variant="warn" title={CONNECTED_COPY.replaceEmpty} />
          </div>
        ) : null}
        {failure ? (
          <div role="alert" data-testid={`connected-replace-error-${app.id}`}>
            <Callout variant="danger" title={CONNECTED_COPY.replaceFailed} {...(failure.details ? { details: failure.details } : {})}>
              {failure.text}
            </Callout>
          </div>
        ) : null}
        <SheetSection title={CONNECTED_COPY.replaceKeySection}>
          <div className="flex min-w-0 flex-col gap-4">
            <Field label={CONNECTED_COPY.newStatusKey} helper={CONNECTED_COPY.keyOnFile(app.statusKeyHint)}>
              <Input
                mono
                type="password"
                data-testid={`connected-replace-status-key-${app.id}`}
                autoComplete="new-password"
                data-1p-ignore="true"
                data-lpignore="true"
                spellCheck={false}
                value={statusKey}
                onChange={(e) => {
                  setStatusKey(e.target.value);
                  setEmptyError(false);
                }}
              />
            </Field>
            <div data-testid={`connected-replace-warning-${app.id}`}>
              <Callout variant="info" title={CONNECTED_COPY.replaceKeyWarning} />
            </div>
          </div>
        </SheetSection>
        <SheetSection title={CONNECTED_COPY.replaceTokenSection}>
          <div className="flex min-w-0 flex-col gap-4">
            <Field label={CONNECTED_COPY.replaceToken} helper={CONNECTED_COPY.replaceTokenHelper}>
              <div data-testid={`connected-replace-token-${app.id}`} data-value={tokenRef} className="min-w-0">
                <Select
                  options={replaceTokenOptions(tokens, app.tokenRef)}
                  value={tokenRef}
                  loading={tokensLoading}
                  onValueChange={(next) => {
                    setTokenRef(next ?? "");
                    setEmptyError(false);
                  }}
                />
              </div>
            </Field>
            {tokensError ? (
              <div role="alert" data-testid={`connected-replace-tokens-error-${app.id}`}>
                <Callout variant="danger" title={CONNECTED_COPY.tokensFailed} {...(tokensError.details ? { details: tokensError.details } : {})}>
                  {tokensError.text}
                </Callout>
              </div>
            ) : null}
          </div>
        </SheetSection>
        <p role="status" data-testid={`connected-replace-saved-${app.id}`} className="type-body text-text-secondary">
          {savedHint ? CONNECTED_COPY.replaced(savedHint) : ""}
        </p>
      </form>
    </Sheet>
  );
}
