// Cloudflare's API, Turnstile and the deployed app as the 16.1 spike recorded them: the account answers 401 at first, a
// second database is refused, and a new workers.dev address alternates between 200 and 404 before it settles.
import { createHash } from "node:crypto";

export const SECRET = {
  accountToken: "fake-account-token-7f3a9c",
  claimUrl: "https://dash.cloudflare.com/claim-preview?claimToken=fake-claim-5e1b",
  accountId: "fakeaccount0123456789",
  subdomain: "fake-subdomain-xyz",
  code: "482913",
};
const FLAPS = [200, 404, 200, 200, 404, 200];

interface FakeOptions {
  createStatus?: number;
  /** Runs while the account is being asked for (to crash the trial, or to turn the switch). */
  onCreate?: () => Promise<void> | void;
  refuseAi?: boolean;
  failUpload?: boolean;
  neverSteady?: boolean;
  /** Holds the database call until released. */
  holdDatabase?: Promise<void>;
  challenge?: { k: number; g: number };
  turnstile?: Record<string, unknown> | number;
  /** Stand-ins for the account's database, script and address, to run the real app behind the fake API. */
  onSql?: (sql: string) => Promise<void>;
  onUpload?: (code: string, bindings: Array<{ type: string; name: string; text?: string }>) => Promise<void>;
  app?: (request: Request) => Promise<Response>;
}

export function fakeCloudflare() {
  const options: FakeOptions = {};
  const seen = {
    creates: 0,
    calls: [] as string[],
    urls: [] as string[],
    uploads: [] as Array<{ bindings: Array<{ type: string; name: string; text?: string }> }>,
    sql: [] as string[],
    createBody: null as Record<string, unknown> | null,
    siteverify: [] as Array<Record<string, unknown>>,
  };
  let settling = 2;
  let databases = 0;
  let polls = 0;
  const seed = createHash("sha256").update("seed").digest();
  const usedTokens = new Set<string>();
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  // A refusal that repeats secrets back, as a careless API might: none of it may travel on.
  const no = (status: number, code: number) =>
    Response.json({ success: false, errors: [{ code, message: `refused ${Object.values(SECRET).join(" ")}` }] }, { status });

  async function api(request: Request, url: URL): Promise<Response> {
    const path = url.pathname.replace("/client/v4", "");
    if (path === "/provisioning/previews/challenge")
      return ok({ challengeToken: "challenge-1", seed: seed.toString("base64url"), k: 5, g: 20, ...options.challenge });
    if (path === "/provisioning/previews") {
      seen.creates++;
      seen.createBody = (await request.json()) as Record<string, unknown>;
      await options.onCreate?.();
      if (options.createStatus) return no(options.createStatus, 10429);
      let hash = createHash("sha256").update(seed).digest();
      const checkpoints = [hash];
      for (let s = 0; s < 5; s++) {
        for (let i = 0; i < 20; i++) hash = createHash("sha256").update(hash).digest();
        checkpoints.push(hash);
      }
      if ((seen.createBody.solution as { checkpoints: string }).checkpoints !== Buffer.concat(checkpoints).toString("base64")) return no(400, 1);
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      return ok({
        account: { id: SECRET.accountId, name: "x", type: "standard", apiToken: SECRET.accountToken, tokenId: "t", expiresAt },
        claim: { token: "fake-claim-5e1b", url: SECRET.claimUrl, expiresAt },
      });
    }
    const inAccount = path.replace(`/accounts/${SECRET.accountId}`, "");
    const bearer = request.headers.get("authorization");
    if (inAccount.startsWith("/workers/assets/")) return bearer === "Bearer asset-session" ? ok({ jwt: "asset-done" }) : no(403, 10000);
    if (bearer !== `Bearer ${SECRET.accountToken}`) return no(403, 10000);
    if (settling-- > 0) return no(401, 10000);
    if (inAccount === "/d1/database") {
      await options.holdDatabase;
      return databases++ > 0 ? no(403, 7406) : ok({ uuid: "11111111-2222-3333-4444-555555555555" });
    }
    if (inAccount.endsWith("/query")) {
      const { sql } = (await request.json()) as { sql: string };
      seen.sql.push(sql);
      await options.onSql?.(sql);
      return ok([]);
    }
    if (inAccount.endsWith("/assets-upload-session")) {
      const { manifest } = (await request.json()) as { manifest: Record<string, { hash: string }> };
      return ok({ jwt: "asset-session", buckets: [Object.values(manifest).map((m) => m.hash)] });
    }
    if (request.method === "PUT") {
      const form = await request.formData();
      const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as (typeof seen.uploads)[number];
      seen.uploads.push(metadata);
      if (options.failUpload) return no(400, 10021);
      await options.onUpload?.(await (form.get("index.js") as Blob).text(), metadata.bindings);
      return options.refuseAi && metadata.bindings.some((b) => b.type === "ai") ? no(403, 10000) : ok({});
    }
    if (inAccount === "/workers/subdomain") return ok({ subdomain: SECRET.subdomain });
    return inAccount.endsWith("/subdomain") ? ok({ enabled: true }) : no(404, 7003);
  }

  async function app(request: Request, url: URL): Promise<Response> {
    if (url.pathname === "/readyz") {
      const status = options.neverSteady ? (polls++ % 5 === 0 ? 404 : 200) : (FLAPS[polls++] ?? 200);
      return new Response(status === 200 ? "ok" : "Error 1042", { status });
    }
    const key = seen.uploads.at(-1)?.bindings.find((b) => b.name === "POC_ACCESS_KEY")?.text;
    if (url.pathname !== "/api/message-outbox" || request.headers.get("x-poc-key") !== key) return new Response("no", { status: 404 });
    return Response.json({
      messages: [
        { kind: "email-otp", recipient: "visitor@example.test", body: `Your code is ${SECRET.code}.`, createdAt: "2026-12-29T00:00:00.000Z" },
        { kind: "invite", recipient: "other@example.test", body: "123456" },
      ],
    });
  }

  return {
    options,
    seen,
    polls: () => polls,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      seen.urls.push(request.url);
      if (url.hostname === "challenges.cloudflare.com") {
        const body = (await request.json()) as { secret: string; response: string };
        seen.siteverify.push(body);
        if (typeof options.turnstile === "number") return new Response("down", { status: options.turnstile });
        if (options.turnstile) return Response.json(options.turnstile);
        const fresh = body.secret === "turnstile-secret" && body.response.startsWith("good") && !usedTokens.has(body.response);
        usedTokens.add(body.response);
        return Response.json({ success: fresh, hostname: "try.example.test", action: "start-trial" });
      }
      if (url.hostname === "api.cloudflare.com") {
        seen.calls.push(`${request.method} ${url.pathname.replace("/client/v4", "").replace(SECRET.accountId, "<account>")}`);
        return api(request, url);
      }
      if (url.hostname === `tangebricks-trial.${SECRET.subdomain}.workers.dev`) return options.app ? options.app(request) : app(request, url);
      return new Response("unexpected host", { status: 599 });
    },
  };
}
