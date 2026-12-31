// Step 7: Studio's root keys are replaced as docs/running-a-studio.md says. Step 8: a move that would delete data stops.
import { projectSecrets } from "../../../apps/studio-api/src/project-signing.ts";
import { TABLE } from "./context.ts";
import type { AppUser, Drill } from "./context.ts";

interface KeyReport {
  left: number;
  unreadable: number;
  stillNeeded: string[];
  notNeeded: string[];
  appsToDeploy?: number;
}

export async function replaceTheKeys(d: Drill, user: AppUser) {
  const { p, must } = d;
  const env = p.studioEnv;
  d.setPhase("keys");
  const owner = await env.STUDIO_DB.prepare('SELECT id FROM "user" LIMIT 1').first<{ id: string }>();
  env.PX_PLATFORM_OPERATORS = owner!.id;
  const newKey = (name: string) => (p.secrets[`new_${name}`] = p.randomHex(32));
  const keys = async (method: "GET" | "POST") => {
    const answer = await p.call(method, `/api/admin/keys${method === "POST" ? "/reseal" : ""}`, method === "POST" ? {} : undefined, p.session);
    must("Studio says which keys are needed", answer.status === 200, { status: answer.status, error: answer.body.error });
    return answer.body as unknown as KeyReport;
  };

  const sealed: Record<string, { left: number; unreadable: number }> = {};
  for (const name of ["PX_VAULT_KEY", "PX_CONN_KEY", "PX_TOKEN_KEK"] as const) {
    const old = `${name}_OLD` as const;
    p.secrets[`old_${name}`] = String(env[name]);
    env[old] = String(env[name]);
    env[name] = newKey(name);
    let report = await keys("GET");
    sealed[name] = { left: report.left, unreadable: report.unreadable };
    for (let calls = 0; report.left > 0 && calls < 5; calls += 1) report = await keys("POST");
    must(`${old} is not needed any more`, report.left === 0 && report.unreadable === 0 && report.notNeeded.includes(old), report);
    delete env[old];
  }
  must("a saved secret and the Cloudflare token were sealed with the old keys", sealed.PX_VAULT_KEY!.left > 0 && sealed.PX_TOKEN_KEK!.left > 0, sealed);

  env.PX_TELEMETRY_SECRET_OLD = String(env.PX_TELEMETRY_SECRET);
  const oldAccess = await d.accessKey("preview");
  env.PX_TELEMETRY_SECRET = newKey("PX_TELEMETRY_SECRET");
  const access = (p.secrets.newAccessKeyPreview = await d.accessKey("preview"));
  p.secrets.newAccessKeyProduction = await d.accessKey("production");
  const derived = (await projectSecrets(env, p.project, p.orgId))!;
  p.secrets.newControlPlane = derived.controlPlane;
  p.secrets.newWebhook = derived.webhook;
  const waiting = (await keys("GET")).appsToDeploy;
  must("both apps still have secrets of the old root key, and work", waiting === 2 && (await user.signedIn()), { waiting });

  d.setPhase("keys-deploy");
  await d.deployed("deploying preview with the new root key", "preview");
  await d.asksThenDeploys("promoting with the new root key", "production", /drop_column__notes_amount/, "keys-promote");
  const report = await keys("GET");
  must("no app needs the old root key", report.appsToDeploy === 0 && report.notNeeded.includes("PX_TELEMETRY_SECRET_OLD"), report);
  delete env.PX_TELEMETRY_SECRET_OLD;
  let ready: Awaited<ReturnType<typeof d.ready>> = { status: 0 };
  // Its checks are only given to somebody with the key. Whether they are all well is recorded, see data-steps.ts.
  const newKeyOpens = await d.until(async () => (ready = await d.ready("preview", access)).checks !== undefined);
  const oldKeyRefused = await d.until(async () => (await d.ready("preview", oldAccess)).status === 401);
  // The app's own secret was opened with the new key and is the same: a session from before still opens the app.
  const step = {
    sealed,
    waiting,
    newKeyOpens,
    oldKeyRefused,
    sessionStillOpens: await user.signedIn(),
    productionRow: (await d.noteIn("production", "live"))?.total,
  };
  must("the app has the new secrets and kept its own", newKeyOpens && oldKeyRefused && step.sessionStillOpens && step.productionRow === 3, { ...step, ready });
  const after = await d.nothingToDo("a redeploy after the keys", "keys-unchanged");
  p.steps.keys = { ...step, after, skipped: "the hour and the day of waiting in the docs: nothing else worked on this Studio" };
  d.say("6s. the root keys were replaced: saved secrets and the token open, both apps were deployed, sessions still open");
}

export async function moveThatDeletes(d: Drill) {
  const { p, must } = d;
  const before = await d.rows("preview");
  d.setPhase("late-plan");
  const plan = await d.environment("preview", "plan", { migrations: [{ name: "9930_clear.sql", sql: `DELETE FROM ${TABLE};` }] });
  must("planning a migration that deletes rows", plan.status === 200, { status: plan.status, error: plan.body.error });
  const sandbox = await d.post("/sandbox/deploy", {});
  must("deploying a sandbox again", sandbox.status === 200 || sandbox.status === 201, { status: sandbox.status, error: sandbox.body.error });
  d.setPhase("late-move");
  const stopped = d.refused(
    "a move with a waiting migration that deletes data stops",
    await d.post("/sandbox/promote-to-byoc", { deployProduction: true }),
    "MOVE_DELETES_DATA",
    422,
  );
  must("it names the migration", stopped.names.includes("9930_clear.sql"), stopped);
  p.steps.moveThatDeletes = { ...stopped, rowsKept: d.kept("after the stopped move", before, await d.rows("preview")) };
  d.say("7s. a move with a waiting migration that deletes rows stopped, and nothing was written");
}
