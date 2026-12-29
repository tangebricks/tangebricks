// Story 14.11: whether a release changes what runs in an app without a request. The upgrade command does not write cron
// triggers or queues (wrangler.jsonc), so such a change holds a brick back. A schedule that is off under the app's
// recorded settings, before and after, is in none of the app's files and holds nothing.
import type { BrickManifestFile } from "@tangebricks/assembler";
import { enabledSchedules } from "@tangebricks/assembler/schedules";

type Manifest = Partial<Pick<BrickManifestFile, "triggers" | "settings">>;

const text = (value: unknown) => JSON.stringify(value ?? null);

/** The schedules that run, or may run: one whose condition names a setting that is neither recorded nor declared counts. */
function running(manifest: Manifest, settings: Readonly<Record<string, unknown>>) {
  const schedules = manifest.triggers?.schedules ?? [];
  const on = new Set(enabledSchedules({ settings: manifest.settings ?? {}, triggers: { schedules } }, settings));
  const known = (setting: string) => setting in settings || manifest.settings?.[setting] !== undefined;
  return schedules.filter((s) => on.has(s) || (s.enabledWhen !== undefined && !known(s.enabledWhen.setting)));
}

/** Everything in `triggers` but its schedules, or null when there is nothing else. */
function others(manifest: Manifest): string {
  const { schedules: _schedules, ...rest } = manifest.triggers ?? {};
  return text(Object.values(rest).some((value) => !Array.isArray(value) || value.length > 0) ? rest : null);
}

export function triggerChanges(
  before: Manifest,
  after: Manifest,
  recorded: Readonly<Record<string, unknown>> = {},
): { held: boolean; /** Schedules it adds that stay off, with the setting that turns each on. */ off: Array<{ id: string; setting: string }> } {
  const held = others(before) !== others(after) || text(running(before, recorded)) !== text(running(after, recorded));
  const had = new Set((before.triggers?.schedules ?? []).map((s) => s.id));
  const runs = new Set(running(after, recorded).map((s) => s.id));
  const off = (after.triggers?.schedules ?? []).flatMap((s) =>
    had.has(s.id) || runs.has(s.id) || !s.enabledWhen ? [] : [{ id: s.id, setting: s.enabledWhen.setting }],
  );
  return { held, off };
}
