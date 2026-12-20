import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isRetryableD1Error, withD1Retry } from "../src/d1-retry.ts";

// Story 4.29 (issue #177): a temporary D1 error is retried a bounded number of times; anything else is thrown at once.
const TEMPORARY = [
  "D1_ERROR: Network connection lost.",
  "D1_ERROR: Internal error in D1 DB storage caused object to be reset.",
  "D1_ERROR: Internal error while starting up D1 DB storage caused object to be reset.",
  "D1_ERROR: D1 DB reset because its code was updated.",
  "D1_ERROR: Cannot resolve D1 DB due to transient issue on remote node.",
  "D1_ERROR: Replica disconnected from primary.",
];
const PERMANENT = [
  "D1_ERROR: no such table: credit_wallets: SQLITE_ERROR",
  "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
  "D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
  "D1_ERROR: Exceeded maximum DB size.",
  "D1_ERROR: Can't read from request stream because client disconnected.",
];

/** A fake D1 call: throws the given errors in turn, then resolves to "ok". */
function fakeCall(...errors: unknown[]) {
  const queue = [...errors];
  return vi.fn(async () => {
    if (queue.length > 0) throw queue.shift();
    return "ok";
  });
}

let waited: number;
beforeEach(() => {
  vi.useFakeTimers();
  waited = 0;
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
    waited += ms ?? 0;
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Runs the helper to completion under fake timers. */
async function run<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

describe("withD1Retry", () => {
  it.each(TEMPORARY)("retries %s once and returns the result after two calls", async (message) => {
    const call = fakeCall(new Error(message));
    await expect(run(withD1Retry(call))).resolves.toBe("ok");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each(PERMANENT)("throws %s after one call, the same object", async (message) => {
    const error = new Error(message);
    const call = fakeCall(error);
    const settled = withD1Retry(call).catch((e: unknown) => e);
    expect(await run(settled)).toBe(error);
    expect(call).toHaveBeenCalledTimes(1);
    expect(waited).toBe(0);
  });

  it("calls a temporary failure 3 times, then throws the last error unchanged", async () => {
    const errors = [1, 2, 3].map((n) => new Error(`D1_ERROR: Network connection lost. (${n})`));
    const call = fakeCall(...errors);
    const settled = withD1Retry(call).catch((e: unknown) => e);
    expect(await run(settled)).toBe(errors[2]);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("retries a temporary message found on the error's cause, even nested", async () => {
    const d1 = new Error("D1_ERROR: Network connection lost.");
    const wrapped = new Error("Failed to get session", { cause: new Error("adapter failed", { cause: d1 }) });
    const call = fakeCall(wrapped);
    await expect(run(withD1Retry(call))).resolves.toBe("ok");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("keeps the total wait within about 300 ms, even with the most random delay", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999);
    const call = fakeCall(...[1, 2, 3].map(() => new Error("Network connection lost")));
    await run(withD1Retry(call).catch(() => undefined));
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(300);
  });

  it("never lets a caller raise the attempts or the wait past the ceiling", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999);
    const call = fakeCall(...Array.from({ length: 10 }, () => new Error("Network connection lost")));
    await run(withD1Retry(call, { attempts: 10, maxTotalWaitMs: 5000 }).catch(() => undefined));
    expect(call).toHaveBeenCalledTimes(3);
    expect(waited).toBeLessThanOrEqual(300);
  });

  it("lets a caller lower the attempts and the wait", async () => {
    const once = fakeCall(new Error("Network connection lost"), new Error("Network connection lost"));
    await run(withD1Retry(once, { attempts: 1 }).catch(() => undefined));
    expect(once).toHaveBeenCalledTimes(1);

    const noWait = fakeCall(new Error("Network connection lost"));
    waited = 0;
    await expect(run(withD1Retry(noWait, { maxTotalWaitMs: 0 }))).resolves.toBe("ok");
    expect(waited).toBe(0);
  });

  it("writes nothing to the console, so no SQL or bound value reaches a log", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const sqlish = new Error("D1_ERROR: Network connection lost. SELECT * FROM credit_wallets WHERE workspace_id = 'ws-secret'");
    await run(withD1Retry(fakeCall(sqlish, sqlish, sqlish)).catch(() => undefined));
    await run(withD1Retry(fakeCall(new Error('D1_ERROR: near "SELEC": syntax error'))).catch(() => undefined));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("isRetryableD1Error", () => {
  it("is false for values that are not errors", () => {
    for (const value of [undefined, null, 42, {}, { message: 5 }]) expect(isRetryableD1Error(value)).toBe(false);
    expect(isRetryableD1Error("Network connection lost")).toBe(true);
  });

  it("stops on a cause chain that loops", () => {
    const a: { message: string; cause?: unknown } = { message: "a" };
    a.cause = a;
    expect(isRetryableD1Error(a)).toBe(false);
  });
});
