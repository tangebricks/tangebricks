import { describe, expect, it } from "vitest";
import { cleanLog, cleanRun, cleanStep, comparableTime, hideKeysInText, type RunDataRules } from "../src/run-data-rules.ts";

// Story 16.9: what the project's settings leave out of a run's data before it is stored.

const rules = (more: Partial<RunDataRules> = {}): RunDataRules => ({ envName: "production", keepStepData: true, keys: ["ssn", "customer_pin"], ...more });
const step = (inputPreview: string, outputPreview = "{}", errorStack: string | null = null) =>
  ({
    eventId: "e",
    runId: "r",
    workflowId: "w",
    revision: 1,
    workspaceId: "ws",
    nodeId: "n",
    status: "succeeded",
    durationMs: 1,
    retries: 0,
    inputPreview,
    outputPreview,
    errorStack,
    createdAt: "2026-12-30T00:00:00.000Z",
  }) as const;

describe("run data rules", () => {
  it.each([
    ['{"a":1,"ssn":"111-22"}', '{"a":1,"ssn":"[REDACTED]"}'],
    ['{"SSN":123,"a":"b"}', '{"SSN":"[REDACTED]","a":"b"}'],
    ['{\\"ssn\\":\\"11\\",\\"a\\":\\"b\\"}', '{\\"ssn\\":\\"[REDACTED]\\",\\"a\\":\\"b\\"}'],
    ['{"ssn":"1\\"2","a":3}', '{"ssn":"[REDACTED]","a":3}'],
    ['{"ssn":{"n":[1,2]},"a":3}', '{"ssn":"[REDACTED]"'],
    ['{"a":1,"ssn":"111-2', '{"a":1,"ssn":"[REDACTED]"'],
    ["bad ssn=11122, name=Ann", "bad ssn=[REDACTED]"],
    ["ssn: 11122 refused", "ssn: [REDACTED]"],
    ["ssn: 123 45 6789\nat line 2", "ssn: [REDACTED]\nat line 2"],
    ["{ ssn: { a: 'x',\n b: 'y' } }", "{ ssn: [REDACTED]"],
    ['ssn="a\nb" c', "ssn=[REDACTED]"],
    ["ssn: Address {\n street: 'x' }", "ssn: [REDACTED]"],
    ["ssn: |\n  12 Main", "ssn: [REDACTED]"],
    ["{ 'ssn': Address { street: 'x' } }", "{ 'ssn': '[REDACTED]'"],
    ['{"ssn": 123 45, "a": 1}', '{"ssn": "[REDACTED]"'],
    ["{ 'ssn': '12' + '34' }", "{ 'ssn': '[REDACTED]'"],
    ["ssn => 123", "ssn => [REDACTED]"],
    ["ssn=[REDACTED]\nnext", "ssn=[REDACTED]\nnext"],
    ["session=1 lessn=2", "session=1 lessn=2"],
  ])("hides a key inside the text %s", (text, expected) => {
    expect(hideKeysInText(text, ["ssn"])).toBe(expected);
  });

  it("is quick on a long text of backslashes", () => {
    const began = Date.now();
    hideKeysInText("\\".repeat(200_000), ["ssn", "pin"]);
    expect(Date.now() - began).toBeLessThan(1000);
  });

  it("hides keys in a step's data at every depth, in shortened data and in its error", () => {
    const shortened = JSON.stringify({ body: { __truncated: true, originalBytes: 9999, preview: '{"id":1,"ssn":"111-22-33' } });
    const clean = cleanStep(step('{"in":{"rows":[{"ssn":"111-22"}]},"echo":"111-22"}', shortened, "Error: customer_pin=4711 is wrong"), rules());
    expect(JSON.stringify(clean)).not.toMatch(/111-22|4711/);
    expect(JSON.parse(clean.outputPreview).body.__truncated).toBe(true);
    expect(cleanStep(step('{"id":1,"ssn":"111'), rules()).inputPreview).not.toContain("111");
  });

  it("leaves out step data when the switch is off, and keeps status, time and error", () => {
    const clean = cleanStep(step('{"a":1}', '{"b":2}', "Error: no"), rules({ keepStepData: false }));
    expect(clean).toMatchObject({ inputPreview: "{}", outputPreview: "{}", errorStack: "Error: no", status: "succeeded", durationMs: 1 });
  });

  it("changes nothing without extra keys", () => {
    const text = '{ "ssn": "1" }';
    expect(cleanStep(step(text), rules({ keys: [] })).inputPreview).toBe(text);
  });

  it("hides keys in a log's message, fields, field text and stack", () => {
    const clean = cleanLog(
      { level: "info", message: "ssn=1112223", fieldsJson: '{"ssn":"1112223","body":"{\\"ssn\\":\\"1112223\\"}"}', errorStack: "at ssn: 1112223" },
      rules(),
    );
    expect(JSON.stringify(clean)).not.toContain("1112223");
  });

  it("makes a time the clean-up can compare out of one it cannot", () => {
    const now = Date.parse("2026-12-31T00:00:00.000Z");
    expect(comparableTime("2026-12-30T10:00:00Z", now)).toBe("2026-12-30T10:00:00Z");
    expect(comparableTime("2026-12-30T10:00:00+02:00", now)).toBe("2026-12-30T08:00:00.000Z");
    for (const odd of ["soon", "9999-01-01T00:00:00.000Z"]) expect(comparableTime(odd, now)).toBe("2026-12-31T00:00:00.000Z");
    expect(
      cleanRun(
        {
          runId: "r",
          workflowId: "w",
          revision: 1,
          triggerType: "manual",
          workspaceId: "ws",
          status: "failed",
          durationMs: 1,
          retries: 0,
          startedAt: "never",
          endedAt: null,
        },
        rules(),
      ).startedAt,
    ).toMatch(/^2\d{3}-/);
  });
});
