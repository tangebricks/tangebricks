import { describe, expect, test } from "vitest";
import { PROJECT, studioWithApp } from "./after-failure-studio.ts";
import type { Answer } from "./after-failure-studio.ts";

// Story 14.15: once the app has answered its check, the deploy is done. Whatever Studio can't read or save from then on, the
// answer says that the app was changed, never a bare 500.

type Studio = Awaited<ReturnType<typeof studioWithApp>>;

/** Deploys a new version; the statement (or batch) number `nth` after the app's check fails, and with `rest` every later one. */
async function deployWithFault(s: Studio, code: string, nth: number, rest: boolean): Promise<{ answer: Answer; statements: number }> {
  s.control.code = code;
  let count = -1;
  s.control.onCheck = async () => void (count = 0);
  const failing = () => {
    if (count < 0) return false;
    count += 1;
    return rest ? count >= nth : count === nth;
  };
  const answer = await s.withDatabase(failing, () => s.deploy());
  s.control.onCheck = async () => {};
  return { answer, statements: Math.max(count, 0) };
}

describe("a deploy whose app runs", { timeout: 240_000 }, () => {
  test.each([false, true])("is answered as done whichever statement fails after it (and all later ones: %s)", async (rest) => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    const { statements } = await deployWithFault(s, "v-count", Number.POSITIVE_INFINITY, rest);
    expect(statements).toBeGreaterThan(4);
    for (let nth = 1; nth <= statements; nth += 1) {
      // A database that stays away can't take the deploy's hold back either: it ends by itself after five minutes.
      await s.db.prepare("UPDATE environment_deploy_claims SET lease_until = NULL").run();
      const code = `v-${nth}`;
      const { answer } = await deployWithFault(s, code, nth, rest);
      const said = `statement ${nth}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 400)}`;
      const saved = await s.db
        .prepare("SELECT deploy_id FROM deployments WHERE deploy_id = ?")
        .bind(String(answer.body.deployId ?? ""))
        .first();
      if (answer.status === 200) {
        expect(answer.body.ok, said).toBe(true);
        expect(saved, said).not.toBeNull();
      } else {
        expect(answer.body.error?.code, said).toBe("DEPLOYMENT_SAVE_FAILED");
        expect(answer.body.error?.message, said).toContain("The app was changed");
        // What the next deploy relies on: the mark of a deploy that was not recorded.
        expect((await s.recorded()).claim?.changed_since, said).toBeTruthy();
      }
    }
    await s.db.prepare("UPDATE environment_deploy_claims SET lease_until = NULL").run();
    await s.ok(s.deploy());
    expect((await s.call(`/api/projects/${PROJECT}/environments`)).status).toBe(200);
  });
});
