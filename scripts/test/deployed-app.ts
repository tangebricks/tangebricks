// The deployed app for an offline rehearsal: the very text Studio uploaded to the fake Cloudflare, run in this process on the
// fake's own D1 with the secrets the fake was given. So after a rollback it is really the older code that answers. What Node
// does not show is a Worker's CPU limit, and Cloudflare's own delays.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { FakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import type { D1Like, D1Result, D1Statement } from "../../packages/sdk/src/index.ts";

/** Node asks for `duplex` when a request is made with a stream as its body; Workers do not. */
const LIKE_A_WORKER = `const Request = new Proxy(globalThis.Request, {
  construct(target, [input, init]) {
    if (!init?.body) return new target(input, init);
    const { method, headers, body, redirect, signal } = init;
    return new target(input, { method, headers, body, redirect, signal, duplex: "half" });
  },
});
`;

type App = {
  default: {
    fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>;
    scheduled?(controller: unknown, env: unknown, ctx: unknown): Promise<unknown>;
  };
};
interface Api {
  token: string;
  accountId: string;
}

/** The fake's D1 as a binding, over the REST route the drill reads it with. */
function binding(fake: FakeCloudflare, api: Api, uuid: string): D1Like {
  const send = async (batch: Array<{ sql: string; params: unknown[] }>): Promise<D1Result[]> => {
    const res = await fake.fetch(
      new Request(`https://api.cloudflare.com/client/v4/accounts/${api.accountId}/d1/database/${uuid}/query`, {
        method: "POST",
        headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
        body: JSON.stringify({ batch }),
      }),
    );
    const body = (await res.json()) as { result?: D1Result[]; errors?: Array<{ message: string }> };
    if (!res.ok) throw new Error(`D1_ERROR: ${body.errors?.[0]?.message ?? res.status}`);
    return body.result!;
  };
  const inside = new WeakMap<object, { sql: string; params: unknown[] }>();
  const statement = (sql: string, params: unknown[] = []): D1Statement => {
    const one = async () => (await send([{ sql, params }]))[0]!;
    const made = {
      bind: (...values: unknown[]) => statement(sql, values),
      first: async () => (await one()).results?.[0] ?? null,
      run: one,
      all: one,
    } as unknown as D1Statement;
    inside.set(made, { sql, params });
    return made;
  };
  return {
    prepare: (sql) => statement(sql),
    batch: (list) => send(list.map((s) => inside.get(s)!)),
    exec: async (sql) => void (await send([{ sql, params: [] }])),
  } as D1Like;
}

export function deployedApp(fake: FakeCloudflare, api: Api) {
  const dir = mkdtempSync(join(tmpdir(), "deployed-app-"));
  const loaded = new Map<string, Promise<App>>();
  const load = (code: string) => {
    const hash = createHash("sha256").update(code).digest("hex");
    let app = loaded.get(hash);
    if (!app) {
      const file = join(dir, `${hash}.mjs`);
      const runtime = join(dir, "workers.mjs");
      writeFileSync(
        runtime,
        "export class WorkflowEntrypoint {}\nexport class DurableObject {}\nexport class WorkerEntrypoint {}\nexport const env = {};\nexport class NonRetryableError extends Error {}\n",
      );
      writeFileSync(file, LIKE_A_WORKER + code.replaceAll(/(["'])cloudflare:(?:workers|workflows)\1/g, JSON.stringify(pathToFileURL(runtime).href)));
      app = import(/* @vite-ignore */ pathToFileURL(file).href) as Promise<App>;
      loaded.set(hash, app);
    }
    return app;
  };
  /** The version of a Worker that is live, with its env; null when there is no such Worker. */
  const running = async (script: string) => {
    const code = fake.codeOf(script);
    const version = fake.deployedVersionSecrets(script).at(-1);
    if (!code || !version) return null;
    const plain = ((fake.metadataOf(script)?.bindings ?? []) as Array<{ name: string; type: string; text?: string }>).filter((b) => b.type === "plain_text");
    const database = fake.state().databases.find((d) => d.name === `${script}-db`)!;
    const later: Array<Promise<unknown>> = [];
    const env = {
      ...Object.fromEntries(plain.map((b) => [b.name, b.text])),
      ...fake.versionSecretEnv(script, version.versionId),
      DB: binding(fake, api, database.uuid),
    };
    return { app: await load(code), env, later };
  };
  return {
    /** One firing of a Worker's Cron Trigger: "none" when it has no handler for it. */
    async cron(script: string, at: number): Promise<"ok" | "exception" | "none"> {
      const { app, env } = (await running(script))!;
      if (!app.default.scheduled) return "none";
      const controller = { scheduledTime: at, cron: "* * * * *", noRetry() {} };
      return app.default.scheduled(controller, env, { waitUntil() {} }).then(
        () => "ok" as const,
        () => "exception" as const,
      );
    },
    async fetch(request: Request): Promise<Response> {
      const found = await running(new URL(request.url).hostname.split(".")[0]!);
      if (!found) return new Response("error code: 1042", { status: 404 });
      const { app, env, later } = found;
      const headers = new Headers(request.headers);
      headers.set("cf-connecting-ip", "192.0.2.1");
      const response = await app.default.fetch(new Request(request, { headers }), env, {
        waitUntil: (work: Promise<unknown>) => void later.push(work),
        passThroughOnException() {},
      });
      await Promise.allSettled(later);
      return response;
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
