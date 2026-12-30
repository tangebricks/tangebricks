#!/usr/bin/env node
/**
 * Checks the browser tests' merged report (CI's e2e-report job, story 15.6): it must hold every test the Playwright
 * config names for apps/studio-web/e2e, once each, and none may have failed or needed a second try. The suite is split
 * over machines, projects and steps; without this, a test that no part ran would be missing without a failure.
 *
 *   node scripts/check-e2e-report.ts <merged report> <`playwright test apps/studio-web/e2e --list --reporter=json`>
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface ReportTest {
  projectName: string;
  status?: string;
}
interface ReportSuite {
  title: string;
  file?: string;
  specs?: Array<{ title: string; file: string; line: number; tests: ReportTest[] }>;
  suites?: ReportSuite[];
}
export interface E2eReport {
  suites: ReportSuite[];
  errors?: unknown[];
}

interface Entry {
  name: string;
  status: string;
}

function entries(suites: readonly ReportSuite[], parents: readonly string[] = []): Entry[] {
  return suites.flatMap((suite) => {
    const path = [...parents, suite.title];
    const own = (suite.specs ?? []).flatMap((spec) =>
      spec.tests.map((t) => ({ name: `[${t.projectName}] ${spec.file}:${spec.line} ${[...path.slice(1), spec.title].join(" > ")}`, status: t.status ?? "" })),
    );
    return [...own, ...entries(suite.suites ?? [], path)];
  });
}

/** What is wrong with `report`, given the tests `listed`; empty when every listed test ran once and none failed. */
export function e2eReportProblems(report: E2eReport, listed: E2eReport): string[] {
  const expected = entries(listed.suites).map((e) => e.name);
  const ran = entries(report.suites);
  const problems: string[] = [];
  if (expected.length === 0) problems.push("the list names no tests");
  if ((report.errors ?? []).length > 0) problems.push(`the report holds ${report.errors!.length} error(s) outside a test`);
  const times = new Map<string, number>();
  for (const { name, status } of ran) {
    times.set(name, (times.get(name) ?? 0) + 1);
    if (status !== "expected" && status !== "skipped") problems.push(`${status || "no result"}: ${name}`);
  }
  for (const name of expected) if (!times.has(name)) problems.push(`did not run: ${name}`);
  const known = new Set(expected);
  for (const [name, n] of times) {
    if (n > 1) problems.push(`ran ${n} times: ${name}`);
    if (!known.has(name)) problems.push(`not in the list: ${name}`);
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [reportPath, listPath] = process.argv.slice(2);
  if (!reportPath || !listPath) throw new Error("usage: check-e2e-report.ts <merged report> <list>");
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as E2eReport;
  const report = read(reportPath);
  const problems = e2eReportProblems(report, read(listPath));
  for (const p of problems) console.error(`e2e report: ${p}`);
  if (problems.length > 0) process.exit(1);
  const all = entries(report.suites);
  console.log(`e2e report: all ${all.length} tests ran once (${all.filter((e) => e.status === "skipped").length} skip themselves), none failed`);
}
