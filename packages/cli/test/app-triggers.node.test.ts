// Story 14.11: a schedule holds an upgrade back only when it runs in the app, or when that is not certain.
import { describe, expect, test } from "vitest";
import { triggerChanges } from "../src/app-triggers.ts";
import { MAJOR, app, bump, current, fakeRegistry, pinned, run } from "./upgrade-fixture.ts";
import type { Release } from "./upgrade-fixture.ts";

type Input = Parameters<typeof triggerChanges>[0];
const settings = { emails: { type: "boolean", default: false }, credits: { type: "string", default: "" } } as unknown as Input["settings"];
const always = { id: "clean", cron: "0 3 * * *", handler: "clean" };
const optional = { id: "emails", cron: "* * * * *", handler: "sweep", enabledWhen: { setting: "emails", equals: true } };
const m = (schedules: object[], more: object = {}): Input => ({ settings, triggers: { schedules, ...more } }) as unknown as Input;
const held = (before: Input, after: Input, recorded: Record<string, unknown> = {}) => triggerChanges(before, after, recorded).held;

describe("which trigger changes hold a brick back", () => {
  test("a schedule it adds, changes or removes while it is off does not, and an added one is named", () => {
    expect(triggerChanges(m([always]), m([always, optional]))).toEqual({ held: false, off: [{ id: "emails", setting: "emails" }] });
    expect(triggerChanges({}, m([optional]), { emails: false }).held).toBe(false);
    expect(held(m([optional]), m([{ ...optional, cron: "0 * * * *" }]))).toBe(false);
    expect(held(m([optional]), m([]))).toBe(false);
  });

  test("a schedule that runs does, whatever changes in it", () => {
    const on = { emails: true };
    expect(held(m([]), m([always]))).toBe(true);
    expect(held(m([always]), m([]))).toBe(true);
    for (const change of [{ cron: "0 * * * *" }, { handler: "other" }, { options: { days: { $setting: "credits" } } }])
      expect(held(m([always]), m([{ ...always, ...change }]))).toBe(true);
    expect(held(m([]), m([optional]), on)).toBe(true);
    expect(held(m([optional]), m([{ ...optional, cron: "0 * * * *" }]), on)).toBe(true);
    expect(held(m([optional]), m([optional]), on)).toBe(false);
  });

  test("one that a new condition or a new default turns on or off does", () => {
    expect(held(m([always]), m([{ ...always, enabledWhen: optional.enabledWhen }]))).toBe(true);
    const nowOn = { ...m([optional]), settings: { ...settings, emails: { type: "boolean", default: true } } } as unknown as Input;
    expect(held(m([optional]), nowOn)).toBe(true);
    expect(held(m([optional]), nowOn, { emails: false })).toBe(false);
  });

  test("one whose setting is not declared, and any other kind of trigger, does", () => {
    expect(held(m([]), m([{ ...optional, enabledWhen: { setting: "gone", equals: true } }]))).toBe(true);
    expect(held(m([]), m([], { queues: [{ name: "q" }] }))).toBe(true);
    expect(held(m([]), m([], { queues: [] }))).toBe(false);
  });
});

test("the command takes a release that adds a schedule which is off, and holds one whose schedule runs", () => {
  const release = (schedule: object): Release => ({
    version: bump(pinned(MAJOR), 2),
    manifest: (x) => {
      x.settings = { ...(x.settings as object), emails: { type: "boolean", default: false } };
      x.triggers = { schedules: [...((x.triggers as { schedules?: object[] } | undefined)?.schedules ?? []), schedule] };
    },
  });
  const off = run(app(), [], fakeRegistry({ [MAJOR]: release(optional) }));
  expect(off.out).not.toContain("held back");
  expect(off.out).toContain("it adds the schedule emails, which stays off until the setting emails turns it on");
  expect(run(app(), [], fakeRegistry({ [MAJOR]: release(always) })).out).toContain("held back: its manifest changes triggers");
  current.manifest[MAJOR] = (x) => void (x.triggers = { schedules: [always] });
  try {
    const changed: Release = { version: bump(pinned(MAJOR), 2), manifest: (x) => void (x.triggers = { schedules: [{ ...always, cron: "0 4 * * *" }] }) };
    expect(run(app(), [], fakeRegistry({ [MAJOR]: changed })).out).toContain("held back: its manifest changes triggers");
  } finally {
    delete current.manifest[MAJOR];
  }
});
