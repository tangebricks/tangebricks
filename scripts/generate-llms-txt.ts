#!/usr/bin/env node
/**
 * scripts/generate-llms-txt.ts (`pnpm docs:llms`; `pnpm docs:llms:check` is part of `pnpm ci:gates`), story 4.25.
 *
 * Writes docs/llms.txt (the llmstxt.org shape: a title, a one-line summary, then sections of links, each with one
 * line saying what is there) from GUIDES, a short hand-kept list of the docs a user or their agent reads, and every
 * page under docs/bricks/, read from the page itself (its title, its summary line and its tier). Links are absolute
 * GitHub URLs, as in docs/start.txt, because the file is also served from tangebricks.com; `pnpm docs:links` checks
 * each one reaches a file here. Nothing is fetched and nothing is built.
 *
 * Usage: node scripts/generate-llms-txt.ts [--check] [--root <dir>]
 *   (no flag)  write docs/llms.txt
 *   --check    exit 1 when docs/llms.txt differs from what would be written (a hand edit, or a brick page not listed)
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const LLMS_TXT = "docs/llms.txt";
const BRICK_DOCS_DIR = "docs/bricks";
const REPO = "https://github.com/tangebricks/tangebricks/blob/main";

/** The hand-kept list: section, then each doc's path, title and what it is for. */
const GUIDES: ReadonlyArray<{ section: string; docs: ReadonlyArray<[path: string, title: string, what: string]> }> = [
  {
    section: "Start here",
    docs: [
      ["docs/start.txt", "start.txt", "one page an AI coding agent follows to create, run and deploy an app, with the rules it must keep"],
      ["docs/quick-start.md", "Quick start", "the same steps for people: npm create @tangebricks, run locally, deploy to your Cloudflare account"],
    ],
  },
  {
    section: "Guides",
    docs: [
      ["docs/add-a-table.md", "Add a table", "npm run add-entity, the field types, and the steps by hand"],
      ["docs/account-screens.md", "Account screens", "adding ready-made sign-up, sign-in, two-factor and account pages to an app"],
      ["docs/typed-client.md", "Typed client", "calling an app's API with typed input and answers, from a browser, a Worker or a script"],
      ["docs/test-your-app.md", "Test your app", "npm test: the example test, adding a test for a route, and the limits of the Workers test pool"],
      ["docs/mcp-on-your-app.md", "MCP on your app", "the MCP server every app serves at /mcp: API keys, which routes become tools, limits"],
      ["docs/mcp-setup.md", "MCP setup: Claude Code and Cursor", "connecting a coding agent to an app's MCP server, or to Studio's"],
      ["docs/eject.md", "Eject", "an app as a self-contained folder, its packages from npm or copied in with --vendor"],
      ["docs/how-changes-go-live.md", "How changes go live", "from a change to the deployed app: migrations, deploy, newer releases, going back"],
      ["docs/upgrading-an-app.md", "Upgrading an app", "npm run upgrade: newer @tangebricks releases, their notes and migrations, majors and held-back bricks"],
      ["docs/email.md", "Email", "sign-in email that reaches real inboxes: Cloudflare Email Sending or ZeptoMail, sender domain, SPF/DKIM/DMARC, cost"],
      ["docs/workers-free-vs-paid.md", "Workers Free vs Paid", "what an app uses on Cloudflare and why an app with sign-ups belongs on Paid"],
      ["docs/d1-limits.md", "D1 limits and temporary errors", "D1's limits, which D1 errors are temporary and retried, and patterns for a growing database"],
      ["docs/payments-beta.md", "Payments (beta)", "payments are in beta and test mode only: what works without a provider, and trying payments in test mode"],
      ["docs/troubleshooting.md", "Troubleshooting", "each error an app or the tools print, its cause and the fix"],
    ],
  },
];

const link = (path: string, title: string, what: string) => `- [${title}](${REPO}/${path}): ${what}`;

/** One brick page as a line: its title, its summary line and its tier, as the generated page states them. */
function brickLine(root: string, file: string): string {
  const path = `${BRICK_DOCS_DIR}/${file}`;
  const lines = readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n").split("\n");
  const title = lines
    .find((l) => l.startsWith("# "))
    ?.slice(2)
    .trim();
  const summary = lines
    .find((l) => l.startsWith("> "))
    ?.slice(2)
    .trim();
  const tier = lines.map((l) => /· (\w+) tier\b/.exec(l)?.[1]).find(Boolean);
  if (!title || !summary || !tier) throw new Error(`${path}: no title, summary line (> ...) or tier line; is it a generated brick page?`);
  return link(path, title, `${summary.replace(/\.$/, "")} (${tier} tier).`);
}

/** The text docs/llms.txt should have. */
export function llmsTxt(root: string): string {
  const L = [
    "# Tangebricks",
    "",
    "> Build a multi-tenant SaaS backend from bricks (sign-in, workspaces, credits, plans, API keys, an audit trail and more) on Cloudflare Workers and D1, deployed to your own Cloudflare account.",
    "",
    "Pre-1.0 beta; payments run in test mode only. An app is made with `npm create @tangebricks@latest` and is an ordinary Workers project with its own MCP server. Nothing in it runs the workflows of `src/workflows.json`. In an app deployed from Studio, a trigger doesn't start its workflow yet; the workflow can be tested in Studio.",
  ];
  for (const { section, docs } of GUIDES) {
    L.push("", `## ${section}`, "");
    for (const [path, title, what] of docs) {
      if (!existsSync(join(root, path))) throw new Error(`${path} is listed in scripts/generate-llms-txt.ts but does not exist`);
      L.push(link(path, title, what));
    }
  }
  const pages = readdirSync(join(root, BRICK_DOCS_DIR))
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .sort();
  L.push("", "## Bricks", "", link(`${BRICK_DOCS_DIR}/README.md`, "Brick reference", "every published brick with its tier and attack-test result"));
  for (const file of pages) L.push(brickLine(root, file));
  return `${L.join("\n")}\n`;
}

/** Why docs/llms.txt is not what the script writes; empty when it is. */
export function llmsTxtProblems(root: string): string[] {
  const path = join(root, LLMS_TXT);
  if (!existsSync(path)) return [`${LLMS_TXT} does not exist (run pnpm docs:llms)`];
  const want = llmsTxt(root).split("\n");
  const have = readFileSync(path, "utf8").replace(/\r\n/g, "\n").split("\n");
  const at = want.findIndex((line, i) => line !== have[i]);
  if (at === -1 && have.length === want.length) return [];
  const line = at === -1 ? want.length : at;
  return [
    `${LLMS_TXT} differs from what scripts/generate-llms-txt.ts writes (run pnpm docs:llms), first at line ${line + 1}:\n      committed: ${have[line] ?? "<end>"}\n      expected:  ${want[line] ?? "<end>"}`,
  ];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--root");
  const root = at > 0 && process.argv[at + 1] ? resolve(process.argv[at + 1]!) : repoRoot;
  if (process.argv.includes("--check")) {
    const problems = llmsTxtProblems(root);
    for (const p of problems) console.error(`docs:llms:check: ${p}`);
    if (problems.length > 0) process.exitCode = 1;
    else console.log(`docs:llms:check: ${LLMS_TXT} is current.`);
  } else {
    writeFileSync(join(root, LLMS_TXT), llmsTxt(root));
    console.log(`docs:llms: wrote ${LLMS_TXT}.`);
  }
}
