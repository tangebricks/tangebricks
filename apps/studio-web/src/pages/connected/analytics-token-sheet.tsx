import { useId, useState } from "react";
import type { CloudflareTokenMetadataSummary } from "../../api.ts";
import { CONNECTED_COPY } from "../../copy/connected.ts";
import { describeError } from "../../copy/errors.ts";
import { useSaveAnalyticsToken } from "../../data/connected.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { analyticsTokenErrors } from "./connected-face.ts";

// Story 11.19 (story 2.14 behaviour): saves a least-privilege analytics token (Account Analytics: Read) in the org's
// vault with the plain token route. It does not verify deploy permissions and connects no deploy environment. The token
// is write-only: it lives only in this sheet, is cleared as soon as it is sent, and goes when the sheet closes.

export interface AnalyticsTokenSheetProps {
  orgId: string;
  onSaved: (token: CloudflareTokenMetadataSummary) => void;
  onClose: () => void;
}

export function AnalyticsTokenSheet({ orgId, onSaved, onClose }: AnalyticsTokenSheetProps) {
  const formId = useId();
  const saveToken = useSaveAnalyticsToken(orgId);
  const [accountId, setAccountId] = useState("");
  const [accountName, setAccountName] = useState("");
  const [token, setToken] = useState("");
  const [tried, setTried] = useState(false);
  const errors = analyticsTokenErrors({ accountId, token });
  const failure = saveToken.error ? describeError(saveToken.error) : null;

  const save = async () => {
    setTried(true);
    if (saveToken.pending || errors.accountId || errors.token) return;
    const value = token.trim();
    // Write-only: the token leaves the form as it is sent.
    setToken("");
    const saved = await saveToken.send({ accountId: accountId.trim(), accountName: accountName.trim() || undefined, token: value });
    if (saved) onSaved(saved);
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={CONNECTED_COPY.tokenTitle}
      description={CONNECTED_COPY.tokenDescription}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {CONNECTED_COPY.cancel}
          </Button>
          <Button variant="primary" type="submit" form={formId} data-testid="connected-token-submit" loading={saveToken.pending}>
            {CONNECTED_COPY.saveToken}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        data-testid="connected-token-form"
        aria-label={CONNECTED_COPY.tokenTitle}
        className="contents"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {failure ? (
          <div role="alert" data-testid="connected-token-error">
            <Callout variant="danger" title={CONNECTED_COPY.tokenFailed} {...(failure.details ? { details: failure.details } : {})}>
              {failure.text}
            </Callout>
          </div>
        ) : null}
        <SheetSection title={CONNECTED_COPY.tokenValue}>
          <div className="flex min-w-0 flex-col gap-4">
            <Field label={CONNECTED_COPY.accountId} helper={CONNECTED_COPY.accountIdHelper} error={errors.accountId} showError={tried}>
              <Input
                mono
                data-testid="connected-token-account-id"
                autoComplete="off"
                spellCheck={false}
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
              />
            </Field>
            <Field label={CONNECTED_COPY.accountName}>
              <Input
                data-testid="connected-token-account-name"
                autoComplete="off"
                maxLength={120}
                value={accountName}
                onChange={(e) => setAccountName(e.target.value)}
              />
            </Field>
            <Field label={CONNECTED_COPY.tokenValue} helper={CONNECTED_COPY.tokenValueHelper} error={errors.token} showError={tried}>
              <Input
                mono
                type="password"
                data-testid="connected-token-value"
                autoComplete="new-password"
                data-1p-ignore="true"
                data-lpignore="true"
                spellCheck={false}
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            </Field>
          </div>
        </SheetSection>
      </form>
    </Sheet>
  );
}
