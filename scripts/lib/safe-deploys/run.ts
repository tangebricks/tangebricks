// `--blueprint safe-deploys`: what 0.7.0 changed about deploys, moves, rollbacks and Studio's keys, on a real account and with
// rows in the real databases. One project: two Workers, two D1 databases, two Workflows. No model, no payment, no email leaves:
// the sign-in codes are read from the app's own outbox. docs/live-deploy.md has the steps in words.
import { createDrill } from "./context.ts";
import type { SafeDeploysParams } from "./context.ts";
import { changeFieldsWithRows, moveTheSandbox } from "./data-steps.ts";
import { moveThatDeletes, replaceTheKeys } from "./keys-and-late-move.ts";
import { changeRulesWithRows, copyManyRows } from "./rule-steps.ts";
import { goBackWithTheCode, goBackWithTheData } from "./recovery-steps.ts";

export const SAFE_DEPLOYS_RESULT_FILE = "studio-safe-deploys-result.json";
export const SAFE_DEPLOYS_CALLS_FILE = "studio-safe-deploys-calls.json";

const NOT_PROVEN = [
  "connecting an environment to another account: that needs a second account",
  "a deploy that fails because the app is really broken: the drill answers for the app at Studio's check",
  "a hosted Studio: this one runs on the machine of whoever runs the drill, with its sandbox",
];

export async function runSafeDeploys(p: SafeDeploysParams): Promise<void> {
  const d = createDrill(p);
  p.steps.notProven = NOT_PROVEN;
  try {
    const newestDeploy = async () =>
      (await p.studioEnv.STUDIO_DB.prepare(
        "SELECT deploy_id FROM deployments WHERE project_id = ? AND env_name = 'preview' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
        .bind(p.project)
        .first<{ deploy_id: string }>())!.deploy_id;
    const users = await moveTheSandbox(d);
    const user = users.preview;
    await changeFieldsWithRows(d, users);
    await changeRulesWithRows(d, user, await newestDeploy());
    await copyManyRows(d, user);
    const other = await goBackWithTheCode(d, user, await newestDeploy());
    await goBackWithTheData(d, user, other);
    await replaceTheKeys(d, user);
    await moveThatDeletes(d);
  } catch (error) {
    if (p.app.overCpuLimit.length > 0 && error instanceof Error)
      error.message += ` (Cloudflare stopped ${p.app.overCpuLimit.length} request(s) of the app for their CPU time: ${p.app.overCpuLimit.slice(0, 5).join(", ")}. That is the plan's limit, 10 ms on Workers Free. Run the drill again, or on Workers Paid, before you call it a bug.)`;
    throw error;
  } finally {
    p.steps.readyChecks = d.readyChecks();
    // What the deployed app wrote for its users is not in it: a few hundred rows at most.
    p.steps.d1 = { rowsRead: p.d1.rowsRead, rowsWritten: p.d1.rowsWritten };
    p.steps.overCpuLimit = p.app.overCpuLimit;
  }
}
