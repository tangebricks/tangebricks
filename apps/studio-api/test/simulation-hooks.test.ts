import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createStudioApiApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { simulationHookKeys, simulationHookRefusal } from "../src/security/simulation-hooks.ts";

// Story 11.20 (R16): the fake deploy client's test hooks (a Re-check's `simulatedStatus`, a drift check's
// `simulateOutOfBand`) are honoured only with the fake client (tests, local development). A Studio on the real client
// refuses a request carrying one (400 SIMULATION_HOOK_REFUSED) and does nothing it asked; without one, the same routes
// answer as before. The suite's own bindings use the fake, where the hooks still work (connect-cloudflare,
// drift-and-rollback and control-plane-attack tests).

const rawEnv = env as unknown as StudioApiEnv;
const ACCOUNT = "0123456789abcdef0123456789abcdef";

describe("simulationHookRefusal", () => {
  it("lets a request without a hook through anywhere, and one with a hook only on the fake client", () => {
    expect(simulationHookRefusal({}, { orgId: "o", token: "t" })).toBeNull();
    expect(simulationHookRefusal({}, undefined)).toBeNull();
    expect(simulationHookRefusal({ PX_DEPLOY_CLIENT: "fake", PX_ENVIRONMENT: "test" }, { simulatedStatus: "expired" })).toBeNull();
    expect(simulationHookRefusal({ PX_DEPLOY_CLIENT: "fake", PX_ENVIRONMENT: "development" }, { simulateOutOfBand: {} })).toBeNull();
    for (const real of [{}, { PX_DEPLOY_CLIENT: "http" }, { PX_ENVIRONMENT: "production" }]) {
      expect(simulationHookRefusal(real, { simulatedStatus: "active" })?.error.code).toBe("SIMULATION_HOOK_REFUSED");
      expect(simulationHookRefusal(real, { simulateOutOfBand: { deleteWorker: true } })?.error.message).toContain('"simulateOutOfBand": test hooks');
      // malformed, or a hook this Studio never knew: refused all the same
      expect(simulationHookRefusal(real, { simulateOutOfBand: "drop everything" })?.error.code).toBe("SIMULATION_HOOK_REFUSED");
      expect(simulationHookRefusal(real, { simulateSuccess: true })?.error.code).toBe("SIMULATION_HOOK_REFUSED");
    }
    expect(simulationHookKeys({ SimulatedStatus: 1, token: "t" })).toEqual(["SimulatedStatus"]);
    expect(simulationHookKeys(["simulatedStatus"])).toEqual([]);
  });
});

describe("the real client refuses the fake's test hooks (story 11.20)", () => {
  it("a Re-check with simulatedStatus and a drift check with simulateOutOfBand are refused 400, and change nothing", async () => {
    const asked: string[] = [];
    const envelope = (result: unknown) =>
      new Response(JSON.stringify({ success: true, errors: [], messages: [], result }), { status: 200, headers: { "content-type": "application/json" } });
    const app = createStudioApiApp({
      deploy: {
        sleep: async () => {},
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          asked.push(path);
          if (path.endsWith("/user/tokens/verify")) return envelope({ id: "user-token", status: "active" });
          if (path.endsWith("/tokens/verify"))
            return new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message: "Invalid API Token" }] }), { status: 401 });
          if (path === `/client/v4/accounts/${ACCOUNT}`) return envelope({ id: ACCOUNT, name: "Owner" });
          if (path.endsWith("/workers/subdomain")) return envelope({ subdomain: "owner" });
          return envelope([]);
        },
      },
    });
    const liveEnv: StudioApiEnv = { ...rawEnv, PX_DEPLOY_CLIENT: undefined };
    const call = (path: string, body: unknown, token?: string) =>
      app.fetch(
        new Request(`https://studio.test${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify(body),
        }),
        liveEnv,
      );
    const suffix = crypto.randomUUID().slice(0, 8);
    const signup = await call("/api/auth/signup", { email: `sim-${suffix}@example.test`, password: "Password12345!", name: "Sim Owner" });
    expect(signup.status).toBe(201);
    const { token: session } = (await signup.json()) as { token: string };
    const org = await call("/api/orgs", { name: "Sim Org", slug: `sim-${suffix}` }, session);
    const { id: orgId } = (await org.json()) as { id: string };
    const saved = await call(
      `/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`,
      { token: "cfut_user_token_sim_0123456789abcdef", accountId: ACCOUNT },
      session,
    );
    expect(saved.status).toBe(201);
    const { tokenRef } = (await saved.json()) as { tokenRef: string };
    const before = await rawEnv.STUDIO_DB.prepare("SELECT status, last_verified_at FROM deploy_tokens WHERE token_ref = ?").bind(tokenRef).first();

    // A Re-check that asks for a made-up "expired" answer: refused, Cloudflare not asked, the token as it was.
    asked.length = 0;
    const recheck = await call(`/api/orgs/${orgId}/cloudflare-tokens/${tokenRef}/recheck`, { simulatedStatus: "expired" }, session);
    expect(recheck.status).toBe(400);
    expect(((await recheck.json()) as { error: { code: string } }).error.code).toBe("SIMULATION_HOOK_REFUSED");
    expect(asked).toEqual([]);
    const after = await rawEnv.STUDIO_DB.prepare("SELECT status, last_verified_at FROM deploy_tokens WHERE token_ref = ?").bind(tokenRef).first();
    expect(after).toEqual(before);
    // Without the hook the real check runs, as before.
    const real = await call(`/api/orgs/${orgId}/cloudflare-tokens/${tokenRef}/recheck`, {}, session);
    expect(real.status).toBe(200);
    expect(asked.length).toBeGreaterThan(0);

    // A drift check that asks for an out-of-band change: refused (after the caller's access is checked).
    const project = `sim-drift-${suffix}`;
    const created = await call("/api/projects", { project, orgId }, session);
    expect(created.status).toBe(201);
    const drift = await call(`/api/projects/${project}/environments/preview/check-drift`, { orgId, simulateOutOfBand: { deleteWorker: true } }, session);
    expect(drift.status).toBe(400);
    expect(((await drift.json()) as { error: { code: string } }).error.code).toBe("SIMULATION_HOOK_REFUSED");
    // A malformed hook (the schema rejects it) is refused too, never dropped and ignored.
    const malformed = await call(
      `/api/projects/${project}/environments/preview/check-drift?orgId=${orgId}`,
      { orgId, simulateOutOfBand: "delete the worker" },
      session,
    );
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as { error: { code: string } }).error.code).toBe("SIMULATION_HOOK_REFUSED");
    // Without the hook the route answers as before (no deploy target here).
    const plain = await call(`/api/projects/${project}/environments/preview/check-drift`, { orgId }, session);
    expect(((await plain.json()) as { error: { code: string } }).error.code).toBe("DEPLOY_TARGET_NOT_CONNECTED");
  });
});
