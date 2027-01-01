// Runs in Node, once, before the workerd tests start and again after they finish.
//
// Before: assembles each blueprint into out/<project>/ and records each file's hash, so the workerd tests can import a
// real, freshly written project. (A workerd test cannot write files, and Vite fixes the set of importable modules
// before tests run, so this has to happen first.)
// After: re-reads each folder and compares it with the record. If anything in an assembled project changed while the
// tests ran, that is recorded: "no hand edit" is checked, not assumed. (Vitest only logs an error thrown while it
// closes down and does not fail the run, so scripts/verify.ts reads the record and fails the run itself.)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assemble } from "../../packages/assembler/src/index.ts";
import { catalog } from "../../packages/assembler/catalog.generated.ts";
import { computeMaxCompatible } from "../../scripts/max-compatible.ts";
import {
  AI_SPEND_CAPS_BLUEPRINT,
  APPROVAL_GATE_BLUEPRINT,
  ENTITY_GRAPH_BLUEPRINT,
  INVOICE_FLOW_BLUEPRINT,
  PAST_DUE_BLUEPRINT,
  MARKETPLACE_SPLITS_BLUEPRINT,
  FIRST_CREDITS_BLUEPRINT,
  PLAN_CREDITS_BLUEPRINT,
  MCP_OAUTH_BLUEPRINT,
  PRIVACY_PRESENCE_BLUEPRINT,
  ROUTE_PERMISSIONS_BLUEPRINT,
  TWO_BRICK_BLUEPRINT,
  WORKFLOW_SHELL_BLUEPRINT,
} from "./blueprints.ts";
import { OUT_DIR, compareProject, hashesPath, verifiedPath, writeProject } from "./emitted.ts";
import { writeH9EmittedSource } from "./h9-emitted-source.ts";
import { writeAddEntityProject } from "./add-entity-project.ts";

/** Every project the tests import. scripts/verify.ts reads the same list. */
export const ASSEMBLED_PROJECTS = [TWO_BRICK_BLUEPRINT, INVOICE_FLOW_BLUEPRINT] as const;

const repoRoot = resolve(import.meta.dirname, "..", "..");
const readPreset = (name: string) =>
  JSON.parse(readFileSync(join(repoRoot, "presets", `${name}.blueprint.json`), "utf8")) as { project: string; bricks: unknown[]; entities?: unknown[] };

export function getBootBlueprints() {
  const maxSet = computeMaxCompatible(catalog);
  return [
    readPreset("ai-credits-saas"),
    readPreset("b2b-workspace-app"),
    readPreset("marketplace"),
    readPreset("stripe-discord-ops"),
    readPreset("reference-ai-saas"),
    {
      project: maxSet.project,
      // Story 6.17: the widest surface, so core-auth runs its "paid" profile (passwords as well as the passwordless methods).
      bricks: maxSet.bricks.map((id) => (id === "core-auth" ? { id, config: { authProfile: "paid" } } : id)),
      entities: [
        {
          name: "records",
          fields: [
            { name: "title", type: "text", required: true },
            { name: "amount", type: "number" },
          ],
        },
      ],
    },
  ];
}

/** Story 4.17: the table added-table.attack.test.ts adds to entities.json after assembly (no blueprint names it). */
export const ADDED_TABLE = { name: "added_notes", fields: [{ name: "body", type: "text", required: true }] };

/**
 * Story 4.17: the max-compatible app assembled as out/added-table/, then one table added to its src/entities.json only
 * (as a developer or agent would after eject or create), so the workerd test proves the app picks it up when it starts.
 */
async function writeAddedTableProject(): Promise<void> {
  const max = getBootBlueprints().at(-1)!;
  const result = assemble({ ...max, project: "added-table" }, catalog);
  if (!result.ok) throw new Error(`the added-table blueprint did not assemble:\n  ${result.errors.join("\n  ")}`);
  const entities = [...(JSON.parse(result.files["src/entities.json"]!) as unknown[]), ADDED_TABLE];
  await writeProject(join(OUT_DIR, "added-table"), { ...result.files, "src/entities.json": JSON.stringify(entities, null, 2) + "\n" });
}

export default async function setup(): Promise<() => Promise<void>> {
  // Story 7.4: the token budget's Session A denominator, measured from the bricks on disk for the workerd tests.
  mkdirSync(OUT_DIR, { recursive: true });
  writeH9EmittedSource(OUT_DIR);
  const written: Array<{ project: string; dir: string; expected: number }> = [];
  for (const blueprint of ASSEMBLED_PROJECTS) {
    const project = blueprint.project;
    const result = assemble(blueprint, catalog);
    if (!result.ok) throw new Error(`the ${project} blueprint did not assemble:\n  ${result.errors.join("\n  ")}`);
    const dir = join(OUT_DIR, project);
    const hashes = await writeProject(dir, result.files);
    writeFileSync(hashesPath(project), JSON.stringify(hashes, null, 2) + "\n");
    writeFileSync(verifiedPath(project), JSON.stringify({ project, unchanged: null, note: "the run has not finished" }, null, 2) + "\n");
    written.push({ project, dir, expected: Object.keys(result.files).length });
  }

  for (const blueprint of [
    ...getBootBlueprints(),
    WORKFLOW_SHELL_BLUEPRINT,
    MCP_OAUTH_BLUEPRINT,
    PRIVACY_PRESENCE_BLUEPRINT,
    APPROVAL_GATE_BLUEPRINT,
    MARKETPLACE_SPLITS_BLUEPRINT,
    PLAN_CREDITS_BLUEPRINT,
    FIRST_CREDITS_BLUEPRINT,
    AI_SPEND_CAPS_BLUEPRINT,
    PAST_DUE_BLUEPRINT,
    ENTITY_GRAPH_BLUEPRINT,
    ROUTE_PERMISSIONS_BLUEPRINT,
  ]) {
    const project = blueprint.project;
    const result = assemble(blueprint, catalog);
    if (!result.ok) throw new Error(`the ${project} blueprint did not assemble:\n  ${result.errors.join("\n  ")}`);
    const dir = join(OUT_DIR, project);
    await writeProject(dir, result.files);
  }
  await writeAddedTableProject();
  await writeAddEntityProject(getBootBlueprints().at(-1)!, catalog);

  return async () => {
    const problems: string[] = [];
    for (const { project, dir, expected } of written) {
      const recorded = JSON.parse(readFileSync(hashesPath(project), "utf8")) as Record<string, string>;
      const comparison = await compareProject(dir, recorded);
      // `checked` is how many files the comparison itself read back from disk. A record that says "unchanged" with
      // nothing checked is not evidence, and scripts/verify.ts refuses it.
      writeFileSync(verifiedPath(project), JSON.stringify({ project, ...comparison, expected }, null, 2) + "\n");
      if (!comparison.unchanged) {
        problems.push(
          `the assembled project ${project} changed while the tests ran:\n` +
            [
              ...comparison.changed.map((f) => `  changed: ${f}`),
              ...comparison.missing.map((f) => `  missing: ${f}`),
              ...comparison.extra.map((f) => `  extra: ${f}`),
            ].join("\n"),
        );
      }
    }
    if (problems.length > 0) throw new Error(problems.join("\n"));
  };
}
