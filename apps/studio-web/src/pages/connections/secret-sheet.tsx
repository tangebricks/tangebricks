import { ofWorkflow } from "@tangebricks/blueprint";
import { useState } from "react";
import type { UpsertSecretInput } from "../../api.ts";
import { CONNECTIONS_COPY, KIND_WORDS } from "../../copy/connections.ts";
import type { DescribedError } from "../../copy/errors.ts";
import type { StudioSecretKind, StudioSecretMetadata } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Select } from "../../ui/select.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import type { BindOption } from "./bind-options.ts";
import { isValidHandle, suggestedHandle } from "./secret-face.ts";

// Story 11.10 (EXPERIENCE.md Connections; component-specs 12): adding a secret, or giving one a new value. Adding asks
// the kind, a name (the handle follows it, `sec_` checked), the app or brick, the value and, optionally, the brick or
// step to bind it to. Rotating keeps the handle (read-only) and asks only the new value. The value is write-only: it is
// cleared from the form as soon as it is sent, and a refusal keeps the sheet open with the reason.

export type SecretSheetMode = { kind: "add"; app?: string } | { kind: "rotate"; secret: StudioSecretMetadata };

const KINDS: Array<Exclude<StudioSecretKind, "oauth2">> = ["api_key", "webhook_secret", "brick_secret"];

export interface SecretSheetProps {
  mode: SecretSheetMode;
  bindOptions: BindOption[];
  saving: boolean;
  failure: DescribedError | null;
  onSave: (input: UpsertSecretInput) => void;
  onClose: () => void;
}

export function SecretSheet({ mode, bindOptions, saving, failure, onSave, onClose }: SecretSheetProps) {
  const rotating = mode.kind === "rotate" ? mode.secret : null;
  const [kind, setKind] = useState<StudioSecretKind>(rotating?.kind === "oauth2" ? "api_key" : (rotating?.kind ?? "api_key"));
  const [name, setName] = useState(rotating ? (rotating.label ?? rotating.ref) : "");
  const [handle, setHandle] = useState(rotating?.ref ?? "sec_");
  const [handleTyped, setHandleTyped] = useState(false);
  const [app, setApp] = useState(rotating?.appOrBrick ?? (mode.kind === "add" ? (mode.app ?? "") : ""));
  const [value, setValue] = useState("");
  const [bind, setBind] = useState<string | null>(null);
  const [tried, setTried] = useState(false);

  const handleError = rotating || isValidHandle(handle) ? null : CONNECTIONS_COPY.sheet.handleInvalid;
  const valueError = value.trim() ? null : CONNECTIONS_COPY.sheet.valueMissing;
  const copy = CONNECTIONS_COPY.sheet;
  const title = !rotating ? copy.addTitle : rotating.status === "missing" ? copy.valueTitle(rotating.ref) : copy.rotateTitle(rotating.label || rotating.ref);

  const save = () => {
    setTried(true);
    if (handleError || valueError || saving) return;
    const ref = handle.trim();
    const chosen = bindOptions.find((option) => option.value === bind);
    const input: UpsertSecretInput = {
      ref,
      kind,
      label: name.trim() || ref,
      appOrBrick: app.trim() || chosen?.appOrBrick || "custom",
      value: value.trim(),
      // A new secret never replaces a saved one: the server refuses a handle in use (SECRET_HANDLE_IN_USE).
      ...(rotating ? {} : { createOnly: true }),
      ...(chosen && !rotating
        ? { bindTarget: { targetKind: chosen.targetKind, targetId: chosen.targetId, secretName: chosen.secretName, ...ofWorkflow(chosen) } }
        : {}),
    };
    // Write-only: the value leaves the form as it is sent.
    setValue("");
    setTried(false);
    onSave(input);
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={title}
      description={copy.description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {CONNECTIONS_COPY.cancel}
          </Button>
          <Button variant="primary" data-testid="secret-sheet-submit" loading={saving} onClick={save}>
            {rotating ? copy.saveValue : copy.save}
          </Button>
        </>
      }
    >
      <form
        data-testid="secret-sheet"
        className="contents"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        {failure ? (
          <div role="alert" data-testid="secret-sheet-error">
            <Callout variant="danger" title={copy.failed} {...(failure.details ? { details: failure.details } : {})}>
              {failure.text}
            </Callout>
          </div>
        ) : null}
        <SheetSection title={rotating ? copy.value : copy.name}>
          <div className="flex min-w-0 flex-col gap-4">
            {rotating ? null : (
              <>
                <Field label={copy.kind}>
                  <Select
                    options={KINDS.map((k) => ({ value: k, label: KIND_WORDS[k] }))}
                    value={kind}
                    onValueChange={(next) => {
                      if (next) setKind(next as StudioSecretKind);
                    }}
                  />
                </Field>
                <Field label={copy.name} helper={copy.nameHelper}>
                  <Input
                    data-testid="secret-label-input"
                    autoComplete="off"
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value);
                      if (!handleTyped) setHandle(suggestedHandle(event.target.value));
                    }}
                  />
                </Field>
              </>
            )}
            <Field
              label={copy.handle}
              helper={copy.handleHelper}
              error={handleError}
              showError={tried}
              {...(rotating ? { disabledReason: copy.handleKept } : {})}
            >
              <Input
                mono
                data-testid="secret-handle-input"
                autoComplete="off"
                spellCheck={false}
                value={handle}
                onChange={(event) => {
                  setHandleTyped(true);
                  setHandle(event.target.value);
                }}
              />
            </Field>
            {rotating ? null : (
              <Field label={copy.app} helper={copy.appHelper}>
                <Input mono data-testid="secret-app-input" autoComplete="off" spellCheck={false} value={app} onChange={(event) => setApp(event.target.value)} />
              </Field>
            )}
            <Field label={copy.value} helper={copy.valueHelper} error={valueError} showError={tried}>
              <Input
                mono
                type="password"
                data-testid="secret-value-input"
                autoComplete="off"
                spellCheck={false}
                value={value}
                onChange={(event) => setValue(event.target.value)}
              />
            </Field>
            {!rotating && bindOptions.length > 0 ? (
              <Field label={copy.bind} helper={copy.bindHelper}>
                <Select
                  options={[{ value: "", label: copy.bindNone }, ...bindOptions.map((option) => ({ value: option.value, label: option.label }))]}
                  value={bind ?? ""}
                  onValueChange={(next) => setBind(next || null)}
                />
              </Field>
            ) : null}
          </div>
        </SheetSection>
      </form>
    </Sheet>
  );
}
