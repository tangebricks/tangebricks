// Test helper: an owner with an organization and a project of their own, and requests as that owner.
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

export const OWNER_ENV: StudioApiEnv = {
  ...(env as unknown as StudioApiEnv),
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
};

export type Answer = { status: number; text: string; body: Record<string, any> };
export type World = { project: string; orgId: string; userId: string; token: string };
type Studio = { env?: StudioApiEnv; app?: { fetch: typeof studioApp.fetch } };

export async function call(path: string, w: Partial<World>, body?: unknown, { env: studioEnv = OWNER_ENV, app = studioApp }: Studio = {}): Promise<Answer> {
  const headers = new Headers(body === undefined ? {} : { "content-type": "application/json" });
  if (w.token) headers.set("authorization", `Bearer ${w.token}`);
  if (w.orgId) headers.set("x-org-id", w.orgId);
  const res = await app.fetch(
    new Request(`https://example.test${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    studioEnv,
  );
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try {
    parsed = JSON.parse(text) as Record<string, any>;
  } catch {
    // not JSON
  }
  return { status: res.status, text, body: parsed };
}

export async function ownerWorld(): Promise<World> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const signUp = await call("/api/auth/signup", {}, { email: `ow-${suffix}@example.com`, password: "OwnerPassword123!", displayName: "Owner" });
  expect(signUp.status, signUp.text).toBe(201);
  const token = signUp.body.token as string;
  const orgId = (await call("/api/orgs", { token }, { name: "Owner Org", slug: `ow-${suffix}` })).body.id as string;
  const w = { project: `ow-${suffix}`, orgId, userId: signUp.body.user.id as string, token };
  expect((await call(`/api/orgs/${orgId}/projects`, { token }, { project: w.project })).status).toBe(201);
  return w;
}
