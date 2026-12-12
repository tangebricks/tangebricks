import { describe, expect, test } from "vitest";
import { createHttpCloudflareApiClient } from "../src/index.ts";
import { createRequestBudget } from "../src/provisioner/index.ts";
import { createFakeCloudflare } from "./support/fake-cloudflare.ts";

// Story 11.22, live: right after a Worker's first upload, Cloudflare's versions list was empty (the version was created
// 2 s before Studio read the list, and listed moments later), and Studio's deploy failed with "uploaded but Cloudflare
// lists no version for it". putScript now reads an empty list again a bounded few times before it calls the upload failed.

const TOKEN = "cfut_LagT3stT0kEnVers1onsL1stEmptyAfterUpl0adQx9";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const SCRIPT = "px-lag-script";
const VERSIONS = new RegExp(`/workers/scripts/${SCRIPT}/versions$`);

/** The fake Cloudflare, whose versions list answers empty for the first `emptyReads` reads. */
function lagging(emptyReads: number) {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT });
  let reads = 0;
  const fetch = async (request: Request): Promise<Response> => {
    if (request.method === "GET" && VERSIONS.test(new URL(request.url).pathname)) {
      reads += 1;
      if (reads <= emptyReads)
        return new Response(JSON.stringify({ success: true, errors: [], messages: [], result: { items: [] } }), {
          headers: { "content-type": "application/json" },
        });
    }
    return fake.fetch(request);
  };
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);
  const budget = createRequestBudget({ now: () => 0, sleep });
  const cp = createHttpCloudflareApiClient({ fetch, now: () => 0, sleep, budgetFor: () => budget });
  return { fake, cp, sleeps, reads: () => reads };
}

const upload = { code: "export default { fetch() { return new Response('ok'); } };", sha256: "a".repeat(64) };

describe("putScript when Cloudflare's versions list lags the upload", () => {
  test("an empty list is read again, and the version listed moments later is the one returned", async () => {
    const lag = lagging(2);
    const out = await lag.cp.putScript(ACCOUNT, TOKEN, SCRIPT, upload);
    expect(lag.reads()).toBe(3);
    // The id is the one Cloudflare now lists for the upload (read once more, past the lag).
    expect(await lag.cp.listScriptVersionIds!(ACCOUNT, TOKEN, SCRIPT)).toEqual([out.versionId]);
    expect(lag.sleeps).toEqual(expect.arrayContaining([1000, 2000]));
    expect(lag.sleeps).not.toContain(4000);
  });

  test("a list that stays empty fails after four reads (bounded), naming the Worker", async () => {
    const lag = lagging(Number.MAX_SAFE_INTEGER);
    await expect(lag.cp.putScript(ACCOUNT, TOKEN, SCRIPT, upload)).rejects.toThrow(`the Worker ${SCRIPT} was uploaded but Cloudflare lists no version for it`);
    expect(lag.reads()).toBe(4);
    expect(lag.sleeps).toEqual(expect.arrayContaining([1000, 2000, 4000]));
  });

  test("a version listed at once is not read again and nothing waits", async () => {
    const lag = lagging(0);
    await lag.cp.putScript(ACCOUNT, TOKEN, SCRIPT, upload);
    expect(lag.reads()).toBe(1);
    expect(lag.sleeps).toEqual([]);
  });
});
