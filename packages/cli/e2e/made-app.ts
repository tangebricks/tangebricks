// Story 15.12: an app as `npm create` writes it, with the account screens added by the command itself. Its bricks are this
// repository's own, and so is its TypeScript, so nothing is installed.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { catalog } from "../../assembler/catalog.generated.ts";
import { OUT_DIR } from "../../../test/support/emitted.ts";
import { addAccount } from "../src/add-account.ts";
import { addClient } from "../src/add-client.ts";
import { planEject } from "../src/index.ts";

const repoRoot = join(OUT_DIR, "..");

/** Writes the app into out/<name>, which must be free to replace, and answers its folder. */
export function makeApp(name: string, authProfile: "free" | "paid"): string {
  const folder = join(OUT_DIR, name);
  const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", "b2b-workspace-app.blueprint.json"), "utf8")) as { bricks: unknown[] };
  // outbound-webhooks and subscription-plans want the same address, so an app has one of them.
  blueprint.bricks = blueprint.bricks.filter((id) => id !== "outbound-webhooks").map((id) => (id === "core-auth" ? { id, config: { authProfile } } : id));
  blueprint.bricks.push({
    id: "subscription-plans",
    config: {
      planCatalog: "free:0:month,pro:1900:month,basic:900:month,forever:9900:one_time",
      paymentCurrency: "EUR",
      paymentProvider: "stripe",
      paymentEnvironment: "sandbox",
      recurringSubscriptions: true,
    },
  });
  const made = planEject({ blueprint, catalog, repoRoot, date: "2026-12-31", mode: "registry" });
  if (!made.ok) throw new Error(made.errors.join("\n"));
  rmSync(folder, { recursive: true, force: true });
  for (const [path, text] of Object.entries(made.files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  const scope = join(folder, "node_modules", "@tangebricks");
  mkdirSync(scope, { recursive: true });
  for (const kind of ["bricks", "packages"])
    for (const id of readdirSync(join(repoRoot, kind)))
      if (existsSync(join(repoRoot, kind, id, "package.json"))) symlinkSync(join(repoRoot, kind, id), join(scope, id), "junction");
  symlinkSync(join(repoRoot, "node_modules", "typescript"), join(folder, "node_modules", "typescript"), "junction");

  const log: string[] = [];
  if (!existsSync(join(folder, "client", "api.ts"))) addClient([], folder, (line) => log.push(line));
  if (addAccount([], folder, (line) => log.push(line)) !== 0) throw new Error(`the screens were not added:\n${log.join("\n")}`);
  return folder;
}
