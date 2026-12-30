import { e2eOwnerApi } from "./project-token.ts";

// Story 8.5: Acme's deploy Cloudflare tokens are shared by the tests of a spec file. While one is saved, any Acme project
// with no deploy target gets it (the environments endpoint falls back to an org token), so a test that expects "no
// Cloudflare token" (the zero-credential choice) must not find one an earlier test saved: each test that saves one
// revokes it at its end. Other files cannot see it, since each has a Studio of its own (studio-test.ts).

type OrgToken = { tokenRef: string; status?: string; scopes?: string[] };

let held: { orgId: string; before: Set<string> } | null = null;

/** An analytics-only token (saved from the Connected screen) never becomes a deploy target. */
function deployEligible(token: OrgToken): boolean {
  if (token.status !== undefined && token.status !== "active") return false;
  const scopes = token.scopes ?? [];
  return !(scopes.includes("analytics:read") && scopes.every((s) => s.startsWith("analytics:")));
}

async function acmeId(): Promise<string> {
  const orgs = ((await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> }).orgs ?? [];
  const acme = orgs.find((o) => o.slug === "acme") ?? orgs[0];
  if (!acme) throw new Error("Alice belongs to no org");
  return acme.id;
}

async function deployTokens(orgId: string): Promise<OrgToken[]> {
  const res = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(orgId)}/cloudflare-tokens`, undefined, "GET");
  return ((res.body as { tokens?: OrgToken[] }).tokens ?? []).filter(deployEligible);
}

async function revoke(orgId: string, tokens: OrgToken[]): Promise<void> {
  for (const t of tokens) {
    await e2eOwnerApi(`/api/orgs/${encodeURIComponent(orgId)}/cloudflare-tokens/${encodeURIComponent(t.tokenRef)}`, undefined, "DELETE");
  }
}

/**
 * Notes the deploy tokens Acme has now, so `releaseAcmeCloudflareTokens` (call it from `test.afterEach`) can revoke those
 * saved after it. `clean: true` first revokes every deploy token left in Acme, for a test that needs none.
 */
export async function holdAcmeCloudflareTokens(options: { clean?: boolean } = {}): Promise<void> {
  if (held) return;
  const orgId = await acmeId();
  if (options.clean) await revoke(orgId, await deployTokens(orgId));
  held = { orgId, before: new Set((await deployTokens(orgId)).map((t) => t.tokenRef)) };
}

/** Revokes the deploy tokens saved since `holdAcmeCloudflareTokens`. Safe to call when nothing is held. */
export async function releaseAcmeCloudflareTokens(): Promise<void> {
  if (!held) return;
  const { orgId, before } = held;
  held = null;
  await revoke(
    orgId,
    (await deployTokens(orgId)).filter((t) => !before.has(t.tokenRef)),
  );
}
