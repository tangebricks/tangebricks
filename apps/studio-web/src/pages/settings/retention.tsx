import { FloppyDiskIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { describeError } from "../../copy/errors.ts";
import { useRetentionSettings, useSaveRetention } from "../../data/audit.ts";
import type { RetentionUpdate } from "../../data/audit.ts";
import { absoluteDate } from "../../copy/time.ts";
import { useCan } from "../../data/permissions.ts";
import { Button } from "../../ui/button.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { Switch } from "../../ui/switch.tsx";

// Story 8.7: the project's data retention and redaction settings, moved from the legacy History view with their
// behaviour unchanged. The same four settings and limits (runs 1 to 90 days, telemetry and logs 1 to 30, production
// step input and output, extra redaction keys), the same clamping as you type, one save, and the same gate:
// `can("manage_retention")`, with the reason shown to a viewer. Story 11.17 moved it again, unchanged, from History's
// Data retention tab to Settings' Retention section (`section=retention`).

/** A typed number kept in its range; anything that is not a number becomes the default (the legacy behaviour). */
export function clampDays(raw: string, min: number, max: number, fallback: number): number {
  return Math.max(min, Math.min(max, Math.round(Number(raw) || fallback)));
}

/** The redaction keys as typed: comma-separated, blanks dropped. */
export function parseRedactKeys(text: string): string[] {
  return text
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

/** The clean-up runs once a day, but in a large Studio not every project gets its turn each day. */
const RECENT_MS = 7 * 86_400_000;

/** Whether old data is really deleted here: only when the operator turned the daily clean-up on (story 16.9). */
export function deletionSentence(at: string | null | undefined, now: number = Date.now()): string | null {
  if (at === undefined) return null;
  const day = absoluteDate(at);
  if (!day)
    return "Older runs and logs of this project have not been deleted yet. Studio deletes them in its daily clean-up, which whoever runs this Studio turns on.";
  if (now - Date.parse(at ?? "") > RECENT_MS)
    return `Older runs and logs were last deleted on ${day}, and not since. The daily clean-up of this Studio may be off.`;
  return `Older runs and logs were last deleted on ${day}. Studio does this in its daily clean-up.`;
}

function DeletionState({ at }: { at: string | null | undefined }) {
  const sentence = deletionSentence(at);
  return sentence ? (
    <p data-testid="retention-deletion-state" className="type-body text-text-secondary">
      {sentence}
    </p>
  ) : null;
}

export function RetentionSection({ project }: { project: string }) {
  const gate = useCan("manage_retention");
  const query = useRetentionSettings(project);
  const save = useSaveRetention(project);
  const [form, setForm] = useState<Omit<RetentionUpdate, "additionalRedactKeys"> | null>(null);
  const [keysText, setKeysText] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  // The form starts from the server's settings, and again after each save.
  useEffect(() => {
    if (!query.data) return;
    setForm({
      runRetentionDays: query.data.runRetentionDays,
      telemetryRetentionDays: query.data.telemetryRetentionDays,
      captureStepIoInProd: query.data.captureStepIoInProd,
    });
    setKeysText(query.data.additionalRedactKeys.join(", "));
  }, [query.data]);

  const busy = save.isPending;
  // Nothing can be typed until the saved settings are in the form, so an early edit is never overwritten by them.
  const reason = gate.reason ?? (busy ? "Studio is saving the settings." : form === null ? "The settings are still loading." : undefined);
  const fieldReason = reason;

  const onSave = () => {
    if (!gate.allowed || busy || !form) return;
    setMessage(null);
    save.mutate(
      { ...form, additionalRedactKeys: parseRedactKeys(keysText) },
      {
        onSuccess: () => setMessage("Retention and redaction settings saved."),
        onError: (err) => setMessage(describeError(err).text),
      },
    );
  };

  return (
    <section aria-label="Data retention" data-testid="retention-settings-panel" className="flex min-w-0 flex-col gap-5 rounded-md elev-1 p-5">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="type-h2 text-text-primary">Data retention and privacy</h2>
        <p className="type-body text-text-secondary">How long Studio keeps workflow runs and logs, and what it leaves out of them.</p>
        {query.data ? <DeletionState at={query.data.oldDataDeletedAt} /> : null}
      </div>
      <div className="grid min-w-0 grid-cols-2 gap-5">
        <Field label="Keep workflow runs for (days)" helper="From 1 to 90 days. The default is 14." disabledReason={fieldReason}>
          <Input
            data-testid="retention-run-days-input"
            type="number"
            min={1}
            max={90}
            value={form?.runRetentionDays ?? ""}
            onChange={(e) => setForm((prev) => (prev ? { ...prev, runRetentionDays: clampDays(e.target.value, 1, 90, 14) } : prev))}
          />
        </Field>
        <Field label="Keep telemetry and logs for (days)" helper="From 1 to 30 days. The default is 7." disabledReason={fieldReason}>
          <Input
            data-testid="retention-telemetry-days-input"
            type="number"
            min={1}
            max={30}
            value={form?.telemetryRetentionDays ?? ""}
            onChange={(e) => setForm((prev) => (prev ? { ...prev, telemetryRetentionDays: clampDays(e.target.value, 1, 30, 7) } : prev))}
          />
        </Field>
        <Switch
          id="retention-capture-step-io-toggle"
          label="Keep step input and output in production"
          description="When off, production runs keep each step's status, duration and error, but not its data."
          {...(fieldReason ? { disabledReason: fieldReason } : {})}
          checked={form?.captureStepIoInProd ?? true}
          onCheckedChange={(checked) => setForm((prev) => (prev ? { ...prev, captureStepIoInProd: checked } : prev))}
        />
        <Field label="Also hide these keys" helper="Comma-separated, such as ssn, customer_pin." disabledReason={fieldReason}>
          <Input data-testid="retention-redact-keys-input" mono value={keysText} onChange={(e) => setKeysText(e.target.value)} />
        </Field>
      </div>
      <ul className="type-caption flex list-disc flex-col gap-1 pl-5 text-text-secondary">
        <li>The days of a run count from its end. A run that has not ended stays until Studio has heard nothing of it for 90 days.</li>
        <li>The switch and the hidden keys count for what is stored after you save. What is stored already stays as it is until its days are over.</li>
        <li>A deployed app also keeps runs in its own database. These settings do not change that.</li>
      </ul>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-3">
        {message ? (
          <p role="status" data-testid="retention-save-status" className="type-caption text-text-secondary">
            {message}
          </p>
        ) : null}
        <Button
          data-testid="retention-settings-save-button"
          variant="primary"
          icon={FloppyDiskIcon}
          loading={busy}
          disabled={reason !== undefined}
          disabledReason={reason ?? ""}
          onClick={onSave}
        >
          Save retention settings
        </Button>
      </div>
    </section>
  );
}
