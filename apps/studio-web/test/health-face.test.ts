// Story 11.6: the Monitor page's six health cards from a health summary, and when Cloudflare's analytics are missing.
import { describe, expect, it } from "vitest";
import type { EnvironmentHealthPayload } from "../src/api.ts";
import { analyticsMissing, formatAmount, formatCount, healthCards } from "../src/pages/monitor/health-face.ts";

const base: EnvironmentHealthPayload = {
  window: "24h",
  generatedAt: "2026-12-10T00:00:00.000Z",
  requestCount: 1000,
  error5xxCount: 0,
  requestsPerMinute: 0.69,
  errorRatePercent: 0,
  latencyP50Ms: 12.34,
  latencyP95Ms: 98.76,
  latencyP99Ms: 250.5,
  d1: { queryCount: 1, p50Ms: 1, p95Ms: 2, errorCount: 0 },
  workflows: { totalRuns: 10, succeededRuns: 10, failedRuns: 0 },
  queues: [],
  analyticsReconciliation: { source: "cloudflare-graphql+d1" },
};

const byId = (summary: EnvironmentHealthPayload) => Object.fromEntries(healthCards(summary).map((card) => [card.id, card]));

describe("health cards (story 11.6)", () => {
  it("lists the six cards in reading order", () => {
    expect(healthCards(base).map((c) => c.id)).toEqual(["requests", "errors", "latency", "failures", "queues", "database"]);
  });

  it("formats counts with separators, and amounts with one decimal under 100", () => {
    expect(formatCount(12480)).toBe("12,480");
    expect(formatCount(undefined)).toBe("0");
    expect(formatAmount(98.76)).toBe("98.8");
    expect(formatAmount(250.5)).toBe("251");
    expect(byId(base).latency).toMatchObject({ value: "98.8", unit: "ms", detail: "p50 12.3 ms · p99 251 ms" });
    expect(byId(base).requests).toMatchObject({ value: "1,000", detail: "0.7 a minute on average", quiet: false });
    expect(byId(base).database).toMatchObject({ value: "1", unit: "query" });
  });

  it("words server errors: none, some, and failing at 5% of requests", () => {
    expect(byId(base).errors!.status).toEqual({ status: "ok", word: "None" });
    expect(byId({ ...base, error5xxCount: 10, errorRatePercent: 1 }).errors!.status).toEqual({ status: "warn", word: "Some" });
    expect(byId({ ...base, error5xxCount: 50, errorRatePercent: 5 }).errors!.status).toEqual({ status: "danger", word: "Failing" });
  });

  it("words workflow failures: failing above 10% of runs", () => {
    expect(byId(base).failures!.status).toEqual({ status: "ok", word: "None" });
    expect(byId({ ...base, workflows: { totalRuns: 10, succeededRuns: 9, failedRuns: 1 } }).failures!.status).toEqual({ status: "warn", word: "Some" });
    expect(byId({ ...base, workflows: { totalRuns: 10, succeededRuns: 8, failedRuns: 2 } }).failures!.status).toEqual({ status: "danger", word: "Failing" });
  });

  it("is quiet, with no state, where there is nothing to measure", () => {
    const quiet = byId({
      ...base,
      requestCount: 0,
      workflows: { totalRuns: 0, succeededRuns: 0, failedRuns: 0 },
      d1: { queryCount: 0, p50Ms: 0, p95Ms: 0, errorCount: 0 },
    });
    for (const id of ["requests", "errors", "latency", "failures", "queues", "database"]) expect(quiet[id]!.quiet, id).toBe(true);
    expect(quiet.errors!.status).toBeUndefined();
    expect(quiet.failures!.status).toBeUndefined();
    expect(quiet.requests!.detail).toBe("No requests in this window");
    expect(quiet.queues!.detail).toBe("No queue has reported yet");
  });

  it("warns on failed queue messages and database errors", () => {
    const cards = byId({
      ...base,
      queues: [
        { queueName: "a", depth: 3, dlqCount: 0, updatedAt: "" },
        { queueName: "b", depth: 4, dlqCount: 2, updatedAt: "" },
      ],
      d1: { queryCount: 5, p50Ms: 1, p95Ms: 2, errorCount: 1 },
    });
    expect(cards.queues).toMatchObject({ value: "7", detail: "2 queues · 2 failed messages", status: { status: "warn", word: "Failed messages" } });
    expect(cards.database).toMatchObject({ detail: "p95 2 ms · 1 error", status: { status: "warn", word: "Errors" } });
  });

  it("says one failed message, a rare rate, and judges server errors on the raw share", () => {
    const one = byId({ ...base, queues: [{ queueName: "a", depth: 1, dlqCount: 1, updatedAt: "" }] });
    expect(one.queues!.detail).toBe("1 queue · 1 failed message");
    expect(byId({ ...base, requestCount: 300, requestsPerMinute: 0.03 }).requests!.detail).toBe("Under 0.1 a minute on average");
    // 4.996% rounds to 5.00 on the server; the raw share is under the line, so Some (as Deploys says Degraded)
    expect(byId({ ...base, requestCount: 10010, error5xxCount: 500, errorRatePercent: 5 }).errors!.status).toEqual({ status: "warn", word: "Some" });
  });

  it("says under 0.1% when server errors round to nothing: 3 errors in 10,000 requests", () => {
    const cards = byId({ ...base, requestCount: 10000, error5xxCount: 3, errorRatePercent: 0.03 });
    expect(cards.errors).toMatchObject({ value: "3", detail: "Under 0.1% of requests", status: { status: "warn", word: "Some" } });
    expect(byId({ ...base, requestCount: 10000, error5xxCount: 0, errorRatePercent: 0 }).errors!.detail).toBe("0% of requests");
  });

  it("shows no response time, not 0 ms, when there were no requests", () => {
    const latency = byId({ ...base, requestCount: 0, latencyP50Ms: 0, latencyP95Ms: 0, latencyP99Ms: 0 }).latency!;
    expect(latency.value).toBe("–");
    expect(latency.unit).toBeUndefined();
    expect(latency.detail).toBe("No requests in this window");
  });

  it("says a missing per-minute rate or percentile is unknown, never 0 (story 13.4)", () => {
    const { requestsPerMinute: _rate, latencyP50Ms: _p50, ...partial } = base;
    const cards = byId(partial);
    expect(cards.requests).toMatchObject({ value: "1,000", detail: "Average a minute unknown" });
    expect(cards.latency).toMatchObject({ value: "98.8", detail: "p50 unknown · p99 251 ms" });
    const { latencyP99Ms: _p99, ...noP99 } = base;
    expect(byId(noP99).latency!.detail).toBe("p50 12.3 ms · p99 unknown");
  });

  it("knows when Cloudflare's analytics are missing", () => {
    expect(analyticsMissing(base)).toBe(false);
    expect(analyticsMissing({ ...base, analyticsReconciliation: { source: "d1-sovereign" } })).toBe(true);
    const { analyticsReconciliation: _gone, ...bare } = base;
    expect(analyticsMissing(bare)).toBe(true);
  });
});
