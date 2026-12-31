// Story 1.20: which of a brick's manifest schedules are wired under its settings. Kept free of imports so Studio (web
// and api) can use the exact rule the assembler applies (`@tangebricks/assembler/schedules`).

/** A condition on one of a brick's settings: it holds while the setting `equals` a value, or differs from `notEquals`. */
export type ScheduleSettingCondition = { setting: string; equals: number | string | boolean } | { setting: string; notEquals: number | string | boolean };

/** Whether a condition holds for a brick's settings; a setting missing from `settings` takes its manifest default. */
export function settingConditionHolds(
  condition: ScheduleSettingCondition,
  settings: Readonly<Record<string, unknown>>,
  definitions: Readonly<Record<string, { default?: unknown }>> = {},
): boolean {
  const value = condition.setting in settings ? settings[condition.setting] : definitions[condition.setting]?.default;
  return "equals" in condition ? value === condition.equals : value !== condition.notEquals;
}

/**
 * The manifest's schedules that are wired under `settings` (the brick's config or its resolved settings): every one
 * without an `enabledWhen`, and each whose `enabledWhen` holds.
 */
export function enabledSchedules<S extends { enabledWhen?: ScheduleSettingCondition | undefined }>(
  manifest: { settings?: Readonly<Record<string, { default?: unknown }>>; triggers?: { schedules?: readonly S[] | undefined } | undefined },
  settings: Readonly<Record<string, unknown>> = {},
): S[] {
  return (manifest.triggers?.schedules ?? []).filter(
    (sched) => !sched.enabledWhen || settingConditionHolds(sched.enabledWhen, settings, manifest.settings ?? {}),
  );
}

/** Story 14.54: written after an app's `scheduled` handler. Without it (a build from before) the deployed Worker leaves the jobs off. */
export const SKIPS_MISSED_SLOTS = "scheduled.skipsMissedSlots = true;";

export interface EmittedJob {
  brickId: string;
  id: string;
}

/**
 * The timed jobs a built app runs once it is deployed, read from its `src/index.ts`: what the build says, not what the
 * blueprint or the catalog says by now. None for a build from before story 14.54, whose jobs a deploy leaves off.
 */
export function emittedJobs(entry: string | undefined): EmittedJob[] {
  if (!entry?.includes(SKIPS_MISSED_SLOTS)) return [];
  const jobs = [...entry.matchAll(/^ {6}\{ brickId: ("(?:[^"\\]|\\.)*"), id: ("(?:[^"\\]|\\.)*"), run: /gm)].map((m) => ({
    brickId: JSON.parse(m[1]!) as string,
    id: JSON.parse(m[2]!) as string,
  }));
  // A build that has the mark runs something, whatever its text looks like.
  return jobs.length > 0 ? jobs : [{ brickId: "app", id: "timed-jobs" }];
}

/** Whether a build has jobs a deploy would leave off, because it is from before story 14.54. */
export const hasSilentJobs = (entry: string): boolean => /^async function scheduled\(/m.test(entry) && !entry.includes(SKIPS_MISSED_SLOTS);
