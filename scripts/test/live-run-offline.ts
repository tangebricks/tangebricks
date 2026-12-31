// Loaded with `node --import` before scripts/live-studio-deploy.ts: the command then runs as it is, with a fake Cloudflare for
// the network. It presses Ctrl+C itself, twice, while the first database is being created: Windows can't send a process one.
// What is left in the fake account at the end is written to the file in LIVE_RUN_LEFT.
import { writeFileSync } from "node:fs";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";

const fake = createFakeCloudflare({ token: process.env.CLOUDFLARE_API_TOKEN!, accountId: process.env.CLOUDFLARE_ACCOUNT_ID!, tokenKind: "user" });
let pressed = false;
globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
  const request = new Request(input, init);
  const { hostname, pathname } = new URL(request.url);
  if (hostname !== "api.cloudflare.com") return new Response("{}", { status: 200 });
  const answer = await fake.fetch(request);
  if (!pressed && request.method === "POST" && pathname.endsWith("/d1/database")) {
    pressed = true;
    process.emit("SIGINT");
    process.emit("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return answer;
}) as typeof fetch;
process.on("exit", () => {
  const { scripts, databases, workflows } = fake.state();
  writeFileSync(process.env.LIVE_RUN_LEFT!, JSON.stringify({ pressed, left: [...scripts, ...databases, ...workflows].map((r) => r.name) }));
});
