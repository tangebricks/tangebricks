import { describe, expect, test } from "vitest";
import {
  HostedSandboxTarget,
  MockCloudflareControlPlane,
  SandboxDispatchPlatform,
  UNSIGNED_WEBHOOKS_FLAG,
  UnsignedWebhooksRefusedError,
  computeDeployPlan,
  createByocProvisioner,
  unsignedWebhooksBlocker,
  validateDeployPlan,
} from "../src/index.ts";
import type { DeployBuildArtifactInput, ProvisionerApplyInput } from "../src/index.ts";

// Story 14.2 (#151): the unsigned-webhook flag is refused on every deploy that serves /api without the access key.

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TOKEN_REF = "tok_0192b8e4-5a6c-7f12-8b3d-0123456789ab";
const PUBLIC = "DEPLOY_UNSIGNED_WEBHOOKS_ON_PUBLIC_DEPLOY";
const PRODUCTION = "DEPLOY_UNSIGNED_WEBHOOKS_IN_PRODUCTION";
const FLAG = { [UNSIGNED_WEBHOOKS_FLAG]: "dev" };
const target = (envName: "preview" | "production") => ({ type: "byoc" as const, accountId: ACCOUNT_ID, tokenRef: TOKEN_REF, envName });
const plan = (envName: "preview" | "production", artifact: Partial<DeployBuildArtifactInput>) =>
  computeDeployPlan(target(envName), { project: "acme-saas", buildHash: "sha256_b", ...artifact });
const codes = (p: { blockers: Array<{ code: string }> }) => p.blockers.map((b) => b.code).filter((c) => c.includes("UNSIGNED"));

describe("the deploy plan", () => {
  test("public + flag: refused on preview for every real identity, and validateDeployPlan throws its code", () => {
    for (const identity of ["core-auth", "oidc-verify"]) {
      const blocked = plan("preview", { identity, vars: FLAG });
      expect(codes(blocked), identity).toEqual([PUBLIC]);
      expect(() => validateDeployPlan(blocked)).toThrowError(expect.objectContaining({ code: PUBLIC }));
    }
  });

  test("keyed (stub identity) + flag: allowed on preview", () => {
    expect(plan("preview", { identity: "stub", vars: FLAG }).blockers).toEqual([]);
    expect(plan("preview", { identity: "stub", configuredSecrets: [UNSIGNED_WEBHOOKS_FLAG] }).blockers).toEqual([]);
  });

  test("production + flag: refused with its own code, whatever the identity, once", () => {
    expect(codes(plan("production", { identity: "core-auth", vars: FLAG }))).toEqual([PRODUCTION]);
    expect(codes(plan("production", { identity: "stub", vars: FLAG }))).toEqual([PRODUCTION]);
  });

  test("a bound secret of that name is refused by its name; another value of the var, or no flag, is not", () => {
    expect(codes(plan("preview", { identity: "core-auth", configuredSecrets: [UNSIGNED_WEBHOOKS_FLAG] }))).toEqual([PUBLIC]);
    expect(codes(plan("production", { identity: "core-auth", configuredSecrets: [UNSIGNED_WEBHOOKS_FLAG] }))).toEqual([PRODUCTION]);
    expect(codes(plan("preview", { identity: "core-auth", vars: { [UNSIGNED_WEBHOOKS_FLAG]: "" } }))).toEqual([]);
    expect(codes(plan("preview", { identity: "core-auth", configuredSecrets: ["PX_CONN_KEY"] }))).toEqual([]);
  });

  test("an unknown identity counts as public, and one safe source does not hide another", () => {
    expect(codes(plan("preview", { envVars: FLAG }))).toEqual([PUBLIC]);
    expect(codes(plan("preview", { identity: "core-auth", vars: { [UNSIGNED_WEBHOOKS_FLAG]: "" }, envVars: FLAG }))).toEqual([PUBLIC]);
  });

  test("a Worker binding is read as text or JSON", () => {
    const at = (binding: Record<string, unknown>) => unsignedWebhooksBlocker("preview", { identity: "core-auth", workerBindings: [binding] })?.code;
    expect(at({ type: "plain_text", name: UNSIGNED_WEBHOOKS_FLAG, text: "dev" })).toBe(PUBLIC);
    expect(at({ type: "json", name: UNSIGNED_WEBHOOKS_FLAG, json: "dev" })).toBe(PUBLIC);
    expect(at({ type: "plain_text", name: "PX_ENVIRONMENT", text: "dev" })).toBeUndefined();
  });
});

describe("carrying the deploy out, with no plan asked for", () => {
  const TOKEN = "cf_unsigned_webhooks_test_token";
  function byoc() {
    const controlPlane = new MockCloudflareControlPlane();
    controlPlane.registerToken({ token: TOKEN, accountId: ACCOUNT_ID, accountName: "Acme" });
    return { controlPlane, provisioner: createByocProvisioner({ apiClient: controlPlane, resolveToken: async () => TOKEN }) };
  }
  const input = (envName: "preview" | "production", identity: string, over: Partial<ProvisionerApplyInput>): ProvisionerApplyInput => ({
    target: target(envName),
    project: "acme-saas",
    actor: "owner",
    deployId: "dep_1",
    buildHash: "sha256_b",
    bundle: { code: "export default {};", sha256: "sha256_c", identity },
    ...over,
  });

  test("a public BYOC deploy is refused before any Cloudflare call, wherever the flag rides", async () => {
    const workerBindings = [{ type: "plain_text", name: UNSIGNED_WEBHOOKS_FLAG, text: "dev" }];
    for (const over of [{ uploadSecrets: FLAG }, { secrets: FLAG }, { workerBindings }] as Array<Partial<ProvisionerApplyInput>>) {
      const { controlPlane, provisioner } = byoc();
      await expect(provisioner.apply(input("preview", "core-auth", over))).rejects.toMatchObject({ code: PUBLIC, status: 422 });
      expect(controlPlane.calls).toEqual([]);
    }
  });

  test("a keyed BYOC deploy keeps the flag", async () => {
    const { provisioner } = byoc();
    expect((await provisioner.apply(input("preview", "stub", { uploadSecrets: FLAG }))).uploadedSecrets).toEqual([UNSIGNED_WEBHOOKS_FLAG]);
  });

  test("a flag the Worker already holds is deleted before a public upload, or the deploy is refused when it cannot be", async () => {
    for (const canDelete of [true, false]) {
      const { controlPlane, provisioner } = byoc();
      await provisioner.apply(input("preview", "stub", { uploadSecrets: FLAG }));
      const deleted: string[] = [];
      if (canDelete) Object.assign(controlPlane, { deleteScriptSecret: async (_a: string, _t: string, _s: string, name: string) => void deleted.push(name) });
      const run = provisioner.apply(input("preview", "core-auth", {}));
      if (!canDelete) {
        await expect(run).rejects.toMatchObject({ code: PUBLIC });
        continue;
      }
      // The same build hash: uploaded again all the same, and the removal is reported.
      const applied = await run;
      expect(deleted).toEqual([UNSIGNED_WEBHOOKS_FLAG]);
      expect(applied.rebuiltWorker).toBe(true);
      expect(applied.appliedActions).toContainEqual(expect.objectContaining({ kind: "secret", name: UNSIGNED_WEBHOOKS_FLAG, action: "delete" }));
    }
  });

  test("a promotion to production is refused", async () => {
    const { controlPlane, provisioner } = byoc();
    const { target: _target, ...rest } = input("production", "core-auth", {
      workerBindings: [{ type: "plain_text", name: UNSIGNED_WEBHOOKS_FLAG, text: "dev" }],
    });
    await expect(
      provisioner.promote({ ...rest, actor: "owner", deployId: "dep_2", sourceTarget: target("preview"), destinationTarget: target("production") }),
    ).rejects.toMatchObject({ code: PRODUCTION });
    expect(controlPlane.calls).toEqual([]);
  });

  test("a hosted sandbox deploy is refused, as JSON with status 422", async () => {
    const sandbox = new HostedSandboxTarget({ platform: new SandboxDispatchPlatform() });
    const refused = await sandbox
      .apply(
        // Even the stub identity: nothing keeps the public out of a sandbox.
        { project: "acme-saas", buildHash: "sha256_b", secrets: FLAG, identity: "stub" },
        { type: "platform-sandbox", sandboxId: "sbx-unsigned", dispatchNamespace: "px-sandbox-preview", projectId: "acme-saas" },
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refused).toBeInstanceOf(UnsignedWebhooksRefusedError);
    const response = (refused as UnsignedWebhooksRefusedError).getResponse();
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: PUBLIC } });
  });
});
