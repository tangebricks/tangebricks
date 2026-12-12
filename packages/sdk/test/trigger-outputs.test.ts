import { describe, expect, it } from "vitest";
import { SEND_MESSAGE_SETTINGS, SEND_TO_EMPTY, sendMessageFromStep } from "../src/send-message-settings.ts";
import { TRIGGER_OUTPUT_SHAPES, correctedTriggerPath, triggerOutputFields, triggerOutputShape } from "../src/trigger-outputs.ts";

// Story 9.13 (J2): the paths a trigger's output has, said once for the runtime and the canvas's 'Data from earlier steps'.
describe("triggerOutputFields", () => {
  it("Entity Record Created holds the record under record: a bound table's columns are record.<column>", () => {
    expect(
      triggerOutputFields("dynamic-entities.record_created", [
        { name: "id", dataType: "string" },
        { name: "status", dataType: "string" },
      ])?.map((f) => [f.path, f.label]),
    ).toEqual([
      ["entity", "entity"],
      ["record", "record"],
      ["record.id", "id"],
      ["record.status", "status"],
    ]);
  });

  it("the inbound webhook holds its event under event", () => {
    expect(triggerOutputFields("webhook-gateway.inbound_webhook", [{ name: "type", dataType: "string" }])?.map((f) => f.path)).toEqual([
      "verified",
      "event",
      "event.type",
    ]);
  });

  it("a trigger that spreads its payload has its fields at the top, beside its fixed fields", () => {
    expect(triggerOutputFields("core.brick_event", [{ name: "balance", dataType: "number" }])?.map((f) => f.path)).toEqual(["trigger", "event", "balance"]);
    expect(triggerOutputFields("core.webhook")?.map((f) => f.path)).toEqual(["trigger", "method", "body"]);
    expect(triggerOutputFields("trigger.manual", [{ name: "status", dataType: "string" }])?.map((f) => f.path)).toEqual(["status"]);
  });

  it("a payload field named like a fixed field is offered once", () => {
    expect(triggerOutputFields("core.brick_event", [{ name: "event", dataType: "string" }])?.map((f) => f.path)).toEqual(["trigger", "event"]);
  });

  it("a step that is not a known trigger has no shape", () => {
    expect(triggerOutputShape("core.if")).toBeUndefined();
    expect(triggerOutputFields("core.if")).toBeUndefined();
    expect(triggerOutputShape("toString")).toBeUndefined();
  });
});

describe("correctedTriggerPath", () => {
  it("names where a payload field written at the top really is", () => {
    expect(correctedTriggerPath("dynamic-entities.record_created", "status")).toBe("record.status");
    expect(correctedTriggerPath("webhook-gateway.inbound_webhook", "type.name")).toBe("event.type.name");
  });

  it("a stale path through the output port names the same field", () => {
    expect(correctedTriggerPath("dynamic-entities.record_created", "out.status")).toBe("record.status");
    expect(correctedTriggerPath("dynamic-entities.record_created", "output.out.status")).toBe("record.status");
    expect(correctedTriggerPath("dynamic-entities.record_created", "out.record.status")).toBe("record.status");
  });

  it("says nothing for a path that is already right, a spread payload, or an unknown step", () => {
    expect(correctedTriggerPath("dynamic-entities.record_created", "record.status")).toBeUndefined();
    expect(correctedTriggerPath("dynamic-entities.record_created", "entity")).toBeUndefined();
    expect(correctedTriggerPath("core.webhook", "status")).toBeUndefined();
    expect(correctedTriggerPath("core.if", "status")).toBeUndefined();
  });

  it("every shape that holds its payload under a field lists that field among its fixed ones", () => {
    for (const [type, shape] of Object.entries(TRIGGER_OUTPUT_SHAPES)) {
      if (shape.payloadAt)
        expect(
          shape.fixed.map((f) => f.path),
          type,
        ).toContain(shape.payloadAt);
    }
  });
});

// Story 9.13: Send message's Send to, Subject and Message settings over its input's message.
describe("sendMessageFromStep", () => {
  const input = { recipient: "input@example.com", subject: "From input", body: "input body", status: "low" };
  const message = (data: Record<string, unknown>, from: unknown = input) => {
    const read = sendMessageFromStep(data, from);
    if (!read.ok) throw new Error(read.code);
    return read.message;
  };

  it("with no settings the input is the message, as before; with neither there is none", () => {
    expect(message({ channel: "email" })).toEqual(input);
    expect(sendMessageFromStep({ channel: "email" }, "hello")).toEqual({ ok: false, code: "NO_MESSAGE" });
  });

  it("with settings, the recipient is Send to's; Subject and Message that hold text win, empty ones leave the input's", () => {
    expect(message({ to: "set@example.com", subject: "", body: "  " })).toEqual({ ...input, recipient: "set@example.com" });
    expect(message({ to: "a@b.co", subject: "Hi", body: "Hello" })).toEqual({ ...input, recipient: "a@b.co", subject: "Hi", body: "Hello" });
    expect(message({ to: "a@b.co", body: "hi" }, "not an object")).toEqual({ recipient: "a@b.co", body: "hi" });
  });

  // Story 9.13 review (HIGH): a Send to pill on a caller's data must never fall back to the caller's own recipient.
  it.each([
    ["a pill that resolved to null", null],
    ["a pill that resolved to nothing", ""],
    ["blank text", "   "],
    ["a pill that resolved to an object", { address: "a@b.co" }],
    ["a number", 14155550123],
  ])("Send to as %s fails SEND_TO_EMPTY, even when the input carries its own recipient", (_name, to) => {
    expect(sendMessageFromStep({ to, body: "Your balance is low." }, { email: to, recipient: "attacker@example.com" })).toEqual({
      ok: false,
      code: SEND_TO_EMPTY,
    });
  });

  it("any one setting set means the recipient comes only from Send to", () => {
    expect(sendMessageFromStep({ body: "Hello" }, input)).toEqual({ ok: false, code: SEND_TO_EMPTY });
    expect(sendMessageFromStep({ subject: "" }, input)).toEqual({ ok: false, code: SEND_TO_EMPTY });
  });

  it("Message that holds text drops the input's template; the channel setting wins over the input's channel", () => {
    const withTemplate = { recipient: "x@y.z", template: { name: "promo" }, channel: "sms" };
    expect(message({ to: "a@b.co", body: "Hello", channel: "email" }, withTemplate)).toEqual({ recipient: "a@b.co", body: "Hello", channel: "email" });
    // An empty Message keeps the input's template.
    expect(message({ to: "a@b.co", body: "" }, withTemplate)).toEqual({ ...withTemplate, recipient: "a@b.co" });
  });

  it("a resolved number in Subject or Message becomes text; an object there is not text", () => {
    expect(message({ to: "a@b.co", body: 42 }, {})).toEqual({ recipient: "a@b.co", body: "42" });
    expect(message({ to: "a@b.co", body: { a: 1 } }, { body: "kept" })).toEqual({ recipient: "a@b.co", body: "kept" });
  });

  it("the settings are to, subject and body", () => {
    expect(SEND_MESSAGE_SETTINGS).toEqual({ recipient: "to", subject: "subject", body: "body" });
  });
});
