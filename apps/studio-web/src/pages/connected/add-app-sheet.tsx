import { PlusIcon } from "@phosphor-icons/react";
import { useEffect, useId, useState } from "react";
import type { CloudflareTokenMetadataSummary, ConnectedProjectSummary } from "../../api.ts";
import { CONNECTED_COPY } from "../../copy/connected.ts";
import { describeError } from "../../copy/errors.ts";
import { useConnectApp } from "../../data/connected.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Select } from "../../ui/select.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { addAppErrors, addTokenOptions } from "./connected-face.ts";

// Story 11.19 (story 2.14 behaviour): connecting an existing app. Name, base URL, status key, Analytics Engine dataset
// and a Cloudflare token from the vault (the first active one is chosen). The status key is write-only: it lives only
// in this sheet, is cleared as soon as it is sent, and goes when the sheet closes. With no active token the sheet says
// to save an analytics token first, which opens its own sheet; the name, URL and dataset wait in the page meanwhile.

/** The add form's fields that are not secret, kept by the page while the analytics token sheet is open. */
export interface AddAppDraft {
  name: string;
  baseUrl: string;
  dataset: string;
  tokenRef: string;
}

export const EMPTY_ADD_DRAFT: AddAppDraft = { name: "", baseUrl: "", dataset: "", tokenRef: "" };

export interface AddAppSheetProps {
  orgId: string;
  tokens: CloudflareTokenMetadataSummary[] | undefined;
  tokensLoading: boolean;
  draft: AddAppDraft;
  onDraftChange: (draft: AddAppDraft) => void;
  onAddToken: () => void;
  onAdded: (app: ConnectedProjectSummary) => void;
  onClose: () => void;
}

export function AddAppSheet({ orgId, tokens, tokensLoading, draft, onDraftChange, onAddToken, onAdded, onClose }: AddAppSheetProps) {
  const formId = useId();
  const connect = useConnectApp(orgId);
  const [statusKey, setStatusKey] = useState("");
  const [tried, setTried] = useState(false);
  const options = addTokenOptions(tokens);
  const noTokens = !tokensLoading && options.length === 0;
  const firstTokenRef = options[0]?.value ?? "";
  const tokenRef = draft.tokenRef && options.some((o) => o.value === draft.tokenRef) ? draft.tokenRef : firstTokenRef;
  const set = (patch: Partial<AddAppDraft>) => onDraftChange({ ...draft, ...patch });

  // The first active token is chosen, as the old form did, once the vault's tokens arrive.
  useEffect(() => {
    if (!tokensLoading && tokenRef !== draft.tokenRef) onDraftChange({ ...draft, tokenRef });
  }, [tokensLoading, tokenRef, draft, onDraftChange]);

  const errors = addAppErrors({ ...draft, statusKey, tokenRef });
  const failure = connect.error ? describeError(connect.error) : null;

  const save = async () => {
    setTried(true);
    if (connect.pending || Object.values(errors).some(Boolean)) return;
    const key = statusKey;
    // Write-only: the key leaves the form as it is sent.
    setStatusKey("");
    const app = await connect.send({ name: draft.name.trim(), baseUrl: draft.baseUrl.trim(), statusKey: key, tokenRef, dataset: draft.dataset.trim() });
    if (app) onAdded(app);
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={CONNECTED_COPY.addTitle}
      description={CONNECTED_COPY.addDescription}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {CONNECTED_COPY.cancel}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            data-testid="connected-add-submit"
            loading={connect.pending}
            disabled={!tokenRef}
            disabledReason={CONNECTED_COPY.tokenMissing}
          >
            {CONNECTED_COPY.connect}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        data-testid="connected-add-form"
        aria-label={CONNECTED_COPY.addTitle}
        className="contents"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {failure ? (
          <div role="alert" data-testid="connected-add-error">
            <Callout variant="danger" title={CONNECTED_COPY.addFailed} {...(failure.details ? { details: failure.details } : {})}>
              {failure.text}
            </Callout>
          </div>
        ) : null}
        <SheetSection title={CONNECTED_COPY.addSection}>
          <div className="flex min-w-0 flex-col gap-4">
            <Field label={CONNECTED_COPY.name} error={errors.name} showError={tried}>
              <Input data-testid="connected-input-name" autoComplete="off" maxLength={120} value={draft.name} onChange={(e) => set({ name: e.target.value })} />
            </Field>
            <Field label={CONNECTED_COPY.baseUrl} helper={CONNECTED_COPY.baseUrlHelper} error={errors.baseUrl} showError={tried}>
              <Input
                data-testid="connected-input-base-url"
                type="url"
                autoComplete="off"
                placeholder="https://app.example"
                value={draft.baseUrl}
                onChange={(e) => set({ baseUrl: e.target.value })}
              />
            </Field>
            <Field label={CONNECTED_COPY.dataset} helper={CONNECTED_COPY.datasetHelper} error={errors.dataset} showError={tried}>
              <Input
                mono
                data-testid="connected-input-dataset"
                autoComplete="off"
                spellCheck={false}
                value={draft.dataset}
                onChange={(e) => set({ dataset: e.target.value })}
              />
            </Field>
          </div>
        </SheetSection>
        <SheetSection title={CONNECTED_COPY.secretsSection}>
          <div className="flex min-w-0 flex-col gap-4">
            <Field label={CONNECTED_COPY.statusKey} helper={CONNECTED_COPY.statusKeyHelper} error={errors.statusKey} showError={tried}>
              <Input
                mono
                type="password"
                data-testid="connected-input-status-key"
                autoComplete="new-password"
                data-1p-ignore="true"
                data-lpignore="true"
                spellCheck={false}
                value={statusKey}
                onChange={(e) => setStatusKey(e.target.value)}
              />
            </Field>
            {noTokens ? (
              <div data-testid="connected-no-tokens">
                <Callout variant="warn" title={CONNECTED_COPY.noTokenTitle} action={{ label: CONNECTED_COPY.addToken, icon: PlusIcon, onClick: onAddToken }}>
                  {CONNECTED_COPY.noTokenBody}
                </Callout>
              </div>
            ) : (
              <>
                <Field label={CONNECTED_COPY.token} helper={CONNECTED_COPY.tokenHelper} error={errors.tokenRef} showError={tried}>
                  <div data-testid="connected-input-token" data-value={tokenRef} className="min-w-0">
                    <Select options={options} value={tokenRef || null} loading={tokensLoading} onValueChange={(next) => set({ tokenRef: next ?? "" })} />
                  </div>
                </Field>
                <div>
                  <Button size="dense" variant="ghost" icon={PlusIcon} data-testid="connected-token-toggle" onClick={onAddToken}>
                    {CONNECTED_COPY.addToken}
                  </Button>
                </div>
              </>
            )}
          </div>
        </SheetSection>
      </form>
    </Sheet>
  );
}
