// Story 14.15: an unchanged app gets the new /readyz with its next deploy, although its build was saved before.
import { beforeEach, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { withDatabase } from "./deploy-database.ts";
import { studioDb } from "./promotion-harness.ts";

beforeEach(() => {
  vi.restoreAllMocks();
  resetStudioDeployTestState();
});

/** The generated lines as they were. */
const OLD_ENTRY = `import entities from "./entities.json";
      const res = await Promise.race([query, timeout]);
        } else if (applied.get(key(m.name)) && applied.get(key(m.name)) !== m.sha256) {
          mismatched.push(m.name);
        }
`;

it("a saved build with the old check is assembled again for a deploy, once, and a promotion ships what Preview runs", async () => {
  const t = await withDatabase("outdated-build");
  await t.p.ship("preview");
  const { buildHash: fresh } = await t.p.recorded("preview");
  await studioDb
    .prepare(
      "UPDATE builds SET build_hash = 'old', bundle_code = ?1, files_json = json_set(files_json, '$.\"src/index.ts\"', ?1), created_at = '2026-01-01 00:00:00' WHERE build_hash = ?2",
    ) // prettier-ignore
    .bind(OLD_ENTRY, fresh)
    .run();
  await studioDb.prepare("UPDATE project_environments SET build_hash = 'old' WHERE project_id = ? AND env_name = 'preview'").bind(t.p.project).run();

  expect((await t.p.ship("production")).status).toBe(200);
  expect((await t.p.recorded("production")).buildHash).toBe("old");

  const shipped = await t.p.ship("preview");
  expect(shipped.status, JSON.stringify(shipped.body).slice(0, 400)).toBe(200);
  expect((await t.p.recorded("preview")).buildHash).toBe(fresh);
  // The new build is found from now on.
  expect((await t.p.plan("preview")).body.buildHash).toBe(fresh);
  expect((await studioDb.prepare("SELECT COUNT(*) AS n FROM builds WHERE project_id = ?").bind(t.p.project).first<{ n: number }>())!.n).toBe(2);
});
