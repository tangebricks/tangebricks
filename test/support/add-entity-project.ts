// Story 4.18: the app add-entity.attack.test.ts runs: the max-compatible app assembled as out/add-entity/, then one
// table added by the add-entity command itself (packages/cli/src/add-entity.ts, the code every `npm create` app runs as
// `npm run add-entity`), with the config eject gives it.
import { join } from "node:path";
import { assemble, entityApiContextOf, reservedRouteNames } from "../../packages/assembler/src/index.ts";
import type { Catalog } from "../../packages/assembler/src/index.ts";
import { main as addEntity } from "../../packages/cli/src/add-entity.ts";
import { OUT_DIR, writeProject } from "./emitted.ts";

/** The command line the test app's table is added with. */
const ADD_ENTITY_ARGS = ["field_notes", "title:text!", "done:boolean"] as const;

export async function writeAddEntityProject(blueprint: Record<string, unknown>, catalog: Catalog): Promise<void> {
  const result = assemble({ ...blueprint, project: "add-entity" }, catalog);
  if (!result.ok) throw new Error(`the add-entity blueprint did not assemble:\n  ${result.errors.join("\n  ")}`);
  const dir = join(OUT_DIR, "add-entity");
  await writeProject(dir, result.files);
  const api = entityApiContextOf(result.order.map((id) => ({ id, manifest: catalog.bricks[id]!.manifest })));
  if (!api) throw new Error("the add-entity app has no entity routes");
  const lines: string[] = [];
  if (addEntity(ADD_ENTITY_ARGS, { reserved: reservedRouteNames(catalog), api }, dir, (l) => lines.push(l)) !== 0)
    throw new Error(`add-entity refused:\n${lines.join("\n")}`);
}
