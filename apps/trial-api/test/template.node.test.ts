// The template itself: built from this repository, sent through the whole trial, then run in workerd from exactly what the
// (fake) account received. A person signs in with the code the trial shows.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it } from "vitest";
import { buildTemplate } from "../scripts/build-template.ts";
import { newKey, startBackend } from "./support/harness.ts";

it("the deployed template serves its page and signs a person in with the code the trial shows", async () => {
  const template = await buildTemplate("reference-ai-saas");
  expect(template).toMatchObject({ ai: true, compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"] });
  const b = await startBackend({}, { template });
  let app: Miniflare | undefined;
  try {
    let sql = "";
    b.cloudflare.options.onSql = async (text) => void (sql = text);
    b.cloudflare.options.onUpload = async (code, bindings) => {
      const page = template.assets.find((a) => a.path === "/index.html")!;
      app = new Miniflare(
        convertV4MiniflareOptions({
          modules: [{ type: "ESModule", path: "index.js", contents: code }],
          compatibilityDate: template.compatibilityDate,
          compatibilityFlags: template.compatibilityFlags,
          d1Databases: ["DB"],
          bindings: Object.fromEntries(bindings.filter((x) => x.type === "secret_text").map((x) => [x.name, x.text!])),
          serviceBindings: {
            ASSETS: (request: Request) =>
              new URL(request.url).pathname === "/"
                ? new Response(Buffer.from(page.base64, "base64"), { headers: { "content-type": "text/html" } })
                : new Response("none", { status: 404 }),
          },
        } as never),
      );
      await (await app.getD1Database("DB")).prepare(sql).run();
    };
    const send = async (request: Request) =>
      (await app!.dispatchFetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        ...(request.method === "GET" ? {} : { body: await request.text() }),
      } as never)) as unknown as Response;
    b.cloudflare.options.app = async (request) => {
      const answer = await send(request);
      return new Response(await answer.text(), { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "text/plain" } });
    };

    const key = newKey();
    await b.start(key);
    const ready = await b.until(key, (v) => v.state !== "working", 40_000);
    expect(ready).toMatchObject({ state: "ready" });
    const origin: string = ready.app.url;
    expect(await (await send(new Request(`${origin}/`))).text()).toContain("<html");
    expect((await send(new Request(`${origin}/api/message-outbox`))).status).toBe(404);

    const post = (path: string, body: unknown) =>
      send(new Request(origin + path, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) }));
    const email = "visitor@example.test";
    expect((await post("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
    const { codes } = (await b.call("GET", "/v1/trial/codes", { key })).json;
    expect(codes).toEqual([{ email, code: expect.stringMatching(/^\d{6}$/), sentAt: expect.any(String) }]);
    expect((await post("/api/auth/sign-in/email-otp", { email, otp: codes[0].code, name: "Visitor" })).status).toBe(200);
  } finally {
    await app?.dispose();
    await b.dispose();
  }
}, 90_000);
