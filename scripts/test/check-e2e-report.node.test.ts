import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { e2eReportProblems } from "../check-e2e-report.ts";
import type { E2eReport } from "../check-e2e-report.ts";

// Story 15.6: the browser tests are split over machines, projects and a timing step. The merged report must show that
// every test ran once, and every spec must start from a Studio of its own.

const E2E = resolve(import.meta.dirname, "../../apps/studio-web/e2e");

function report(tests: Array<{ title: string; status?: string; project?: string }>): E2eReport {
  return {
    suites: [
      {
        title: "a.spec.ts",
        specs: tests.map((t, i) => ({ title: t.title, file: "a.spec.ts", line: i + 1, tests: [{ projectName: t.project ?? "e2e", status: t.status }] })),
      },
    ],
  };
}
const listed = report([
  { title: "one", status: "skipped" },
  { title: "two", status: "skipped" },
]);

describe("the merged browser test report", () => {
  it("passes when every listed test ran once and passed or skipped itself", () => {
    expect(
      e2eReportProblems(
        report([
          { title: "one", status: "expected" },
          { title: "two", status: "skipped" },
        ]),
        listed,
      ),
    ).toEqual([]);
  });

  it("names a test that no part ran", () => {
    expect(e2eReportProblems(report([{ title: "one", status: "expected" }]), listed)).toEqual(["did not run: [e2e] a.spec.ts:2 two"]);
  });

  it("names a failed test, a flaky one, one that ran twice and one with no result", () => {
    const once = report([
      { title: "one", status: "expected" },
      { title: "two", status: "unexpected" },
    ]);
    expect(e2eReportProblems(once, listed)).toEqual(["unexpected: [e2e] a.spec.ts:2 two"]);
    expect(
      e2eReportProblems(
        report([
          { title: "one", status: "flaky" },
          { title: "two", status: "expected" },
        ]),
        listed,
      ),
    ).toHaveLength(1);
    expect(e2eReportProblems(report([{ title: "one", status: "expected" }, { title: "two" }]), listed)).toHaveLength(1);
    const twice = { suites: [...listed.suites, ...listed.suites] };
    expect(e2eReportProblems(twice, listed)).toEqual(["ran 2 times: [e2e] a.spec.ts:1 one", "ran 2 times: [e2e] a.spec.ts:2 two"]);
  });

  it("fails on an empty list and on errors outside a test", () => {
    expect(e2eReportProblems({ suites: [] }, { suites: [] })).toEqual(["the list names no tests"]);
    expect(e2eReportProblems({ ...listed, errors: [{}] }, listed)).toHaveLength(1);
  });
});

describe("the browser specs", () => {
  it("each start a Studio of their own, and name no fixed address", () => {
    const specs = readdirSync(E2E).filter((f) => f.endsWith(".spec.ts"));
    expect(specs.length).toBeGreaterThan(80);
    for (const spec of specs) {
      const source = readFileSync(resolve(E2E, spec), "utf8");
      expect(source, `${spec}: const test = studioTest();`).toMatch(/^const test = studioTest\(\);$/m);
      expect(source, `${spec}: Playwright's own test`).not.toMatch(/import \{[^}]*\btest\b[^}]*\} from "@playwright\/test"/);
      expect(source, `${spec}: use WEB and API from addresses.ts`).not.toMatch(/(127\.0\.0\.1|localhost):\d/);
    }
  });
});
