// Runs the trial backend in workerd (Miniflare): real Durable Objects, storage and alarms, every outgoing request
// answered by the fake, and every log line kept.
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import type { Template } from "../../src/deploy-template.ts";
import { TRIAL_TERMS_VERSION } from "../../src/env.ts";
import { fakeCloudflare } from "./fake-cloudflare.ts";

export const ORIGIN = "https://try.example.test";
const TEMPLATE: Template = {
  code: "export default {}",
  compatibilityDate: "2026-10-01",
  compatibilityFlags: ["nodejs_compat"],
  ai: true,
  migrations: [{ name: "0001_a.sql", sql: "CREATE TABLE a (id INTEGER)" }],
  assets: [{ path: "/index.html", base64: btoa("<h1>hi</h1>") }],
};
const bundled = build({
  entryPoints: [fileURLToPath(new URL("./worker.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  target: "es2022",
  conditions: ["workerd", "worker", "browser"],
  external: ["cloudflare:*", "node:*"],
  write: false,
  logLevel: "silent",
}).then((out) => out.outputFiles[0]!.text);

export const newKey = (): string => randomBytes(32).toString("base64url");
export const nameOf = (key: string): string => createHash("sha256").update(key).digest("hex");

export async function startBackend(vars: Record<string, string> = {}, options: { template?: false | Template } = {}) {
  const cloudflare = fakeCloudflare();
  const logs: string[] = [];
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "worker.js", contents: await bundled }],
      compatibilityDate: "2026-10-01",
      bindings: {
        TRIALS_ENABLED: "true",
        TRIALS_PER_HOUR: "10",
        TRIALS_PER_ADDRESS_PER_HOUR: "2",
        ALLOWED_ORIGINS: ORIGIN,
        TURNSTILE_SITE_KEY: "site-key",
        TURNSTILE_SECRET_KEY: "turnstile-secret",
        TRIAL_SEAL_KEY: "test-only-seal-key-0123456789abcdef",
        ...vars,
      },
      durableObjects: { TRIALS: { className: "TrialDO", useSQLite: true }, GATE: { className: "TrialGateDO", useSQLite: true } },
      serviceBindings: { TEMPLATES: () => (options.template === false ? new Response("none", { status: 404 }) : Response.json(options.template ?? TEMPLATE)) },
      outboundService: (request: Request) => cloudflare.fetch(request),
      handleStructuredLogs: (line: { message: string }) => void logs.push(line.message),
    } as never),
  );
  const call = async (method: string, path: string, init: { key?: string; body?: unknown; ip?: string; headers?: Record<string, string> } = {}) => {
    const response = (await mf.dispatchFetch(`https://trial.example.test${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        "cf-connecting-ip": init.ip ?? "203.0.113.7",
        ...(init.key ? { authorization: `Bearer ${init.key}` } : {}),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    } as never)) as unknown as Response;
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: (text ? JSON.parse(text) : null) as any };
  };
  const inside = async (binding: "TRIALS" | "GATE", method: string, name: string, ...args: unknown[]) =>
    (await call("POST", `/__do/${binding}/${method}`, { body: { name, args } })).json;
  let tokens = 0;
  const start = (key: string, init: { ip?: string; body?: Record<string, unknown> } = {}) =>
    call("POST", "/v1/trial", {
      key,
      ...(init.ip ? { ip: init.ip } : {}),
      body: {
        template: "reference-ai-saas",
        acceptCloudflareTerms: true,
        acceptTrialTerms: TRIAL_TERMS_VERSION,
        turnstileToken: `good-${tokens++}`,
        ...init.body,
      },
    });
  const until = async (key: string, done: (view: any) => boolean, ms = 15_000) => {
    for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 25))) {
      const { json } = await call("GET", "/v1/trial", { key });
      if (json && done(json)) return json;
      if (Date.now() > end) throw new Error(`the trial never got there: ${JSON.stringify(json)}`);
    }
  };
  const ended = (key: string) => until(key, (view) => view.state !== "working");
  return { mf, cloudflare, logs, call, inside, start, until, ended, peek: (key: string) => inside("TRIALS", "peek", nameOf(key)), dispose: () => mf.dispose() };
}
