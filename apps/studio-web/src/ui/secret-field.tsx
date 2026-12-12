import { useId, useState } from "react";
import type { ReactNode } from "react";
import { Field } from "./field.tsx";
import { Input } from "./input.tsx";
import { cn } from "./lib/utils.ts";
import { RadioGroup } from "./radio-group.tsx";
import { Select } from "./select.tsx";

// Secret field (component-specs 3): a secret is either a saved one, picked by its `sec_` handle, or a new value typed
// into a masked input. The saved handles come in as props; this component never fetches or reveals a secret. A
// disabled field says why once, under the choice, and turns off the control below it too, which that reason describes.
// While the handles load (`loading`), the saved-secret select is busy and does not open.

export type SecretValue = { kind: "saved"; handle: string | null } | { kind: "new"; value: string };

export interface SecretFieldProps {
  label: ReactNode;
  /** The saved secrets' handles. Only `sec_` handles are listed. */
  handles: string[];
  value?: SecretValue;
  defaultValue?: SecretValue;
  onValueChange?: (value: SecretValue) => void;
  helper?: ReactNode;
  /** What is wrong and how to fix it; shown after blur or submit, as in Field. */
  error?: string | null;
  /** Shows the error at once (for example, after a failed save). */
  showError?: boolean;
  /** The saved handles are still loading. */
  loading?: boolean;
  disabledReason?: string;
  /** Layout classes only. */
  className?: string;
}

export function SecretField({
  label,
  handles,
  value,
  defaultValue,
  onValueChange,
  helper,
  error,
  showError,
  loading = false,
  disabledReason,
  className,
}: SecretFieldProps) {
  const groupId = useId();
  const reasonId = `${groupId}-reason`;
  const saved = handles.filter((h) => h.startsWith("sec_"));
  const initial: SecretValue = defaultValue ?? (saved.length > 0 || loading ? { kind: "saved", handle: null } : { kind: "new", value: "" });
  const [own, setOwn] = useState<SecretValue>(initial);
  const current = value ?? own;
  const set = (next: SecretValue) => {
    setOwn(next);
    onValueChange?.(next);
  };

  return (
    <div data-slot="secret-field" className={cn("flex min-w-0 flex-col gap-3", className)}>
      <RadioGroup
        id={groupId}
        label={label}
        orientation="horizontal"
        value={current.kind}
        onValueChange={(kind) => set(kind === "saved" ? { kind: "saved", handle: null } : { kind: "new", value: "" })}
        disabledReason={disabledReason}
        options={[
          {
            value: "saved",
            label: "Use a saved secret",
            disabledReason: saved.length === 0 && !disabledReason && !loading ? "No saved secrets yet. Add one below." : undefined,
          },
          { value: "new", label: "Add new" },
        ]}
      />
      {current.kind === "saved" ? (
        <Field label="Saved secret" helper={helper} error={error} showError={showError} disabledReason={disabledReason} reasonId={reasonId}>
          <Select
            loading={loading}
            placeholder={loading ? "Loading saved secrets" : "Choose a secret"}
            options={saved.map((handle) => ({ value: handle, label: handle }))}
            value={current.handle}
            onValueChange={(handle) => set({ kind: "saved", handle })}
          />
        </Field>
      ) : (
        <Field
          label="Secret value"
          helper={helper ?? "Stored encrypted. Studio never shows it again."}
          error={error}
          showError={showError}
          disabledReason={disabledReason}
          reasonId={reasonId}
        >
          <Input
            type="password"
            mono
            autoComplete="new-password"
            spellCheck={false}
            value={current.value}
            onChange={(event) => set({ kind: "new", value: event.target.value })}
          />
        </Field>
      )}
    </div>
  );
}
