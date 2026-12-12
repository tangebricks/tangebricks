import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "@playwright/test";
import { e2eOwnerApi } from "./project-token.ts";

// Story 8.5: Acme's deploy Cloudflare tokens are shared by every spec. While one is saved, any Acme project with no
// deploy target gets it (the environments endpoint falls back to an org token), so a spec that expects "no Cloudflare
// token" (the zero-credential choice) races a spec that saves one. With --workers=2 these specs take turns: each holds
// this lock (a directory under test-results, which Playwright empties at the start of a run) for as long as it saves,
// uses or expects the absence of a deploy token, and a spec that saves one revokes it before letting go.
const LOCK = join(process.cwd(), "test-results", ".acme-cloudflare-tokens.lock");
/** A lock older than this was left by a crashed worker. */
const STALE_MS = 5 * 60_000;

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
 * Waits for the turn, then holds it until `releaseAcmeCloudflareTokens` (call it from `test.afterEach`). The wait is
 * added to the test's timeout. `clean: true` first revokes every deploy token left in Acme, for a spec that needs none.
 */
export async function holdAcmeCloudflareTokens(options: { clean?: boolean } = {}): Promise<void> {
  if (held) return;
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(LOCK, { recursive: false });
      break;
    } catch {
      try {
        if (Date.now() - statSync(LOCK).mtimeMs > STALE_MS) rmSync(LOCK, { recursive: true, force: true });
      } catch {
        // released between the two calls
      }
      await new Promise((done) => setTimeout(done, 250));
    }
  }
  test.info().setTimeout(test.info().timeout + (Date.now() - started));
  try {
    const orgId = await acmeId();
    if (options.clean) await revoke(orgId, await deployTokens(orgId));
    held = { orgId, before: new Set((await deployTokens(orgId)).map((t) => t.tokenRef)) };
  } catch (error) {
    rmSync(LOCK, { recursive: true, force: true });
    throw error;
  }
}

/** Revokes the deploy tokens saved while the turn was held, then lets the next spec go. Safe to call when not held. */
export async function releaseAcmeCloudflareTokens(): Promise<void> {
  if (!held) return;
  const { orgId, before } = held;
  held = null;
  try {
    await revoke(
      orgId,
      (await deployTokens(orgId)).filter((t) => !before.has(t.tokenRef)),
    );
  } finally {
    rmSync(LOCK, { recursive: true, force: true });
  }
}
