import { describe, expect, it } from "vitest";
import { IntegrationManifestSchema } from "@tangebricks/assembler";
import type { IntegrationManifestFile, IntegrationPagination } from "@tangebricks/assembler";
import type { ExecutionContext } from "@tangebricks/sdk";
import { importIntegrationCore } from "@tangebricks/integrations/worker";
import type { CurationConfig } from "@tangebricks/integrations/worker";
import cashfreeSpec from "../../../proof/corpus/extra/cashfree-pg-min.openapi.json";
import { IntegrationCallError, callOperation, createIntegrationOperationExecutor } from "../src/index.ts";

// Story 6.14: every altered name reaches the wire under its original name (header, query, path, cookie, body), and
// pagination follows pages only when the operation's default or the run's `followPages` says so.

const ui = { displayName: "Fixture", category: "developer", summary: "Fixture", maturity: "beta" as const, maturityReason: "Test fixture" };

function manifestOf(operations: unknown[], allowedHosts = ["api.example.com"]): IntegrationManifestFile {
  return IntegrationManifestSchema.parse({
    manifestVersion: 2,
    kind: "integration",
    app: "fixture",
    version: "1.0.0",
    ui,
    auth: { type: "none" },
    baseUrl: "https://api.example.com",
    allowedHosts,
    operations,
    fidelity: { specHash: `sha256:${"0".repeat(64)}`, importerVersion: "2.0.0", level: "exact", unsupported: [] },
  });
}

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function recordingFetcher(pages: Array<{ body: unknown; headers?: Record<string, string> }>) {
  const calls: Recorded[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const raw = init?.headers;
    const headers: Record<string, string> =
      raw instanceof Headers ? Object.fromEntries(raw.entries()) : Array.isArray(raw) ? Object.fromEntries(raw) : ((raw as Record<string, string>) ?? {});
    calls.push({ url: String(input), headers, body: String(init?.body ?? "") });
    const page = pages[Math.min(calls.length - 1, pages.length - 1)]!;
    return new Response(JSON.stringify(page.body), { status: 200, headers: { "content-type": "application/json", ...page.headers } });
  };
  return { calls, fetcher };
}

function ctxWith(inputs: Record<string, unknown>): ExecutionContext {
  return {
    workspaceId: "ws_test",
    nodeId: "node_1",
    runId: "run_1",
    idempotencyKey: "run_1:node_1",
    data: {},
    inputs,
    payload: {},
    secret: () => {
      throw new Error("not configured");
    },
    binding: () => {
      throw new Error("not configured");
    },
    connection: (() => ({})) as ExecutionContext["connection"],
    log: { debug: async () => {}, info: async () => {}, warn: async () => {}, error: async () => {} },
  };
}

describe("Story 6.14 runtime wire names", () => {
  const manifest = manifestOf([
    {
      operationId: "update_thing_post",
      label: "Update thing",
      method: "POST",
      path: "/things/{thing-id}",
      params: [
        { name: "thing_id", wireName: "thing-id", in: "path", dataType: "string", required: true },
        { name: "x_api_version", wireName: "x-api-version", in: "header", dataType: "string" },
        { name: "filter_status_", wireName: "filter[status]", in: "query", dataType: "string" },
        { name: "session_id", wireName: "session-id", in: "cookie", dataType: "string" },
      ],
      body: { contentType: "application/json", fields: [{ name: "billing_address", wireName: "billing-address", dataType: "string" }] },
      response: {},
      sideEffects: "write",
    },
  ]);

  it("sends header, query, path, cookie and body under their original wire names", async () => {
    const { calls, fetcher } = recordingFetcher([{ body: { ok: true } }]);
    const executor = createIntegrationOperationExecutor(manifest, manifest.operations[0]!, { fetcher });
    await executor(ctxWith({ thing_id: "th_1", x_api_version: "2025-01-01", filter_status_: "paid", session_id: "s1", billing_address: "1 Main St" }));

    expect(calls).toHaveLength(1);
    const { url, headers, body } = calls[0]!;
    expect(new URL(url).pathname).toBe("/things/th_1");
    expect(url).toContain("filter%5Bstatus%5D=paid");
    expect(url).not.toContain("filter_status_");
    expect(headers["x-api-version"]).toBe("2025-01-01");
    expect(headers["x_api_version"]).toBeUndefined();
    expect(headers["cookie"]).toBe("session-id=s1");
    expect(JSON.parse(body)).toEqual({ "billing-address": "1 Main St" });
  });

  it("a missing path param names the placeholder", async () => {
    const { fetcher } = recordingFetcher([{ body: {} }]);
    await expect(callOperation(manifest, "update_thing_post", {}, { fetcher })).rejects.toThrow(/INTEGRATION_MISSING_PARAM.*thing-id/);
  });
});

const pageOf = (ids: string[], hasMore: boolean) => ({ body: { data: ids.map((id) => ({ id })), has_more: hasMore } });

function listManifest(pagination: Partial<IntegrationPagination>, allowedHosts?: string[]) {
  return manifestOf(
    [
      {
        operationId: "listThings",
        label: "List things",
        method: "GET",
        path: "/things",
        params: [{ name: "starting_after", in: "query", dataType: "string" }],
        response: {},
        pagination,
        sideEffects: "read",
      },
    ],
    allowedHosts,
  );
}

const auto: Partial<IntegrationPagination> = {
  style: "lastItemCursor",
  paramName: "starting_after",
  responsePath: "data",
  itemIdPath: "id",
  hasMorePath: "has_more",
  maxPages: 5,
  followPages: false,
};

describe("Story 6.14 followPages", () => {
  it("auto-detected pagination fetches one page and exposes nextCursor by default", async () => {
    const manifest = listManifest(auto);
    const { calls, fetcher } = recordingFetcher([pageOf(["a", "b"], true), pageOf(["c"], false)]);
    const res = await callOperation(manifest, "listThings", {}, { fetcher });
    expect(calls).toHaveLength(1);
    expect(res.pagesFetched).toBe(1);
    expect(res.truncated).toBe(true);
    expect(res.nextCursor).toBe("b");
  });

  it("followPages: true follows up to maxPages and marks truncated at the cap", async () => {
    const manifest = listManifest({ ...auto, maxPages: 2 });
    const { calls, fetcher } = recordingFetcher([pageOf(["a"], true), pageOf(["b"], true), pageOf(["c"], true)]);
    const res = await callOperation(manifest, "listThings", {}, { fetcher, followPages: true });
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!.url).searchParams.get("starting_after")).toBe("a");
    expect(res.truncated).toBe(true);
    expect(res.nextCursor).toBe("b");
    expect((res.body as any).data).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("the node's followPages input opts in, and stops when the last page says so", async () => {
    const manifest = listManifest(auto);
    const { calls, fetcher } = recordingFetcher([pageOf(["a"], true), pageOf(["b"], false)]);
    const executor = createIntegrationOperationExecutor(manifest, manifest.operations[0]!, { fetcher });
    const out = await executor(ctxWith({ followPages: true }));
    expect(calls).toHaveLength(2);
    expect(out.truncated).toBe(false);
    expect(out.pagesFetched).toBe(2);
    expect(calls.every((c) => !new URL(c.url).searchParams.has("followPages"))).toBe(true);
  });

  it("curated pagination (no followPages default) keeps following pages", async () => {
    const { followPages: _f, ...curated } = auto;
    const manifest = listManifest({ ...curated, maxPages: 3 });
    const { calls, fetcher } = recordingFetcher([pageOf(["a"], true), pageOf(["b"], true), pageOf(["c"], false)]);
    const res = await callOperation(manifest, "listThings", {}, { fetcher });
    expect(calls).toHaveLength(3);
    expect(res.truncated).toBe(false);
    // and a run can still opt out
    const single = recordingFetcher([pageOf(["a"], true)]);
    const one = await callOperation(manifest, "listThings", {}, { fetcher: single.fetcher, followPages: false });
    expect(single.calls).toHaveLength(1);
    expect(one.nextCursor).toBe("a");
  });

  it("a Link next URL outside allowedHosts is refused when following", async () => {
    const manifest = listManifest({ style: "link", responsePath: ".", maxPages: 5, followPages: false });
    const { fetcher } = recordingFetcher([{ body: [{ id: "a" }], headers: { link: '<https://evil.example.net/things?page=2>; rel="next"' } }]);
    await expect(callOperation(manifest, "listThings", {}, { fetcher, followPages: true })).rejects.toBeInstanceOf(IntegrationCallError);
    await expect(callOperation(manifest, "listThings", {}, { fetcher, followPages: true })).rejects.toThrow(/INTEGRATION_HOST_FORBIDDEN/);
    // not following never touches the next URL
    const res = await callOperation(manifest, "listThings", {}, { fetcher });
    expect(res.truncated).toBe(true);
  });
});

describe("Story 6.14 real importer to runtime (cashfree-pg-min)", () => {
  it("imports the fixture with the importer and sends header, query and body names as the spec wrote them", async () => {
    const curation = {
      app: "cashfree",
      specProvenance: "upstream",
      ui: { ...ui, category: "billing" },
      auth: { type: "none" },
      baseUrl: "https://api.cashfree.com/pg",
      allowedHosts: ["api.cashfree.com"],
      includeOperations: ["create_order_post"],
    } as CurationConfig;
    const { manifest } = importIntegrationCore({
      spec: cashfreeSpec as Record<string, unknown>,
      curation,
      mode: "lenient",
      specHash: `sha256:${"0".repeat(64)}`,
    });
    const op = manifest.operations[0]!;
    expect(op.operationId).toBe("create_order_post");

    const { calls, fetcher } = recordingFetcher([{ body: { ok: true } }]);
    const executor = createIntegrationOperationExecutor(manifest, op, { fetcher });
    await executor(ctxWith({ x_client_id: "cf_1", x_client_secret: "cs_1", filter_status_: "paid", billing_address: "1 Main St" }));

    expect(calls).toHaveLength(1);
    const { url, headers, body } = calls[0]!;
    expect(headers["x-client-id"]).toBe("cf_1");
    expect(headers["x_client_id"]).toBeUndefined();
    expect(url).toContain("filter%5Bstatus%5D=paid");
    expect(url).not.toContain("filter_status_");
    expect(JSON.parse(body)).toEqual({ "billing-address": "1 Main St" });
  });
});

describe("Story 6.14 absolute next cursors and link continuation", () => {
  const withParams = (pagination: Partial<IntegrationPagination>, params: unknown[], allowedHosts?: string[]) =>
    manifestOf(
      [{ operationId: "listThings", label: "List things", method: "GET", path: "/things", params, response: {}, pagination, sideEffects: "read" }],
      allowedHosts,
    );

  it("offset: starting at 100, nextCursor is 100 plus the items read", async () => {
    const manifest = withParams({ style: "offset", paramName: "offset", responsePath: "data", hasMorePath: "has_more", maxPages: 5, followPages: false }, [
      { name: "offset", in: "query", dataType: "number" },
    ]);
    const { calls, fetcher } = recordingFetcher([pageOf(["a", "b", "c"], true)]);
    const res = await callOperation(manifest, "listThings", { offset: 100 }, { fetcher });
    expect(new URL(calls[0]!.url).searchParams.get("offset")).toBe("100");
    expect(res.nextCursor).toBe("103");
    // followed pages continue from the absolute offset too
    const follow = recordingFetcher([pageOf(["a", "b"], true), pageOf(["c"], false)]);
    await callOperation(manifest, "listThings", { offset: 100 }, { fetcher: follow.fetcher, followPages: true });
    expect(new URL(follow.calls[1]!.url).searchParams.get("offset")).toBe("102");
  });

  it('page: starting at page 3, nextCursor is "4"', async () => {
    const manifest = withParams({ style: "page", paramName: "page", responsePath: "data", nextCursorPath: "has_more", maxPages: 5, followPages: false }, [
      { name: "page", in: "query", dataType: "number" },
    ]);
    const { fetcher } = recordingFetcher([pageOf(["a"], true)]);
    const res = await callOperation(manifest, "listThings", { page: 3 }, { fetcher });
    expect(res.nextCursor).toBe("4");
  });

  it("link: a next URL fed back is fetched only when its host is allowed", async () => {
    const manifest = withParams({ style: "link", responsePath: ".", maxPages: 5, followPages: false }, []);
    const first = recordingFetcher([{ body: [{ id: "a" }], headers: { link: '<https://api.example.com/things?page=2>; rel="next"' } }]);
    const res = await callOperation(manifest, "listThings", {}, { fetcher: first.fetcher });
    expect(res.nextCursor).toBe("https://api.example.com/things?page=2");

    const executor = createIntegrationOperationExecutor(manifest, manifest.operations[0]!, { fetcher: first.fetcher });
    await executor(ctxWith({ pageUrl: res.nextCursor }));
    expect(first.calls.at(-1)!.url).toBe("https://api.example.com/things?page=2");

    const foreign = recordingFetcher([{ body: [] }]);
    await expect(callOperation(manifest, "listThings", {}, { fetcher: foreign.fetcher, pageUrl: "https://evil.example.net/things?page=2" })).rejects.toThrow(
      /INTEGRATION_HOST_FORBIDDEN/,
    );
    await expect(callOperation(manifest, "listThings", {}, { fetcher: foreign.fetcher, pageUrl: "http://api.example.com/things?page=2" })).rejects.toThrow(
      /INTEGRATION_HOST_FORBIDDEN/,
    );
    expect(foreign.calls).toHaveLength(0);
  });
});
