// Story 14.10: the official MCP client (@modelcontextprotocol/sdk) connects to an assembled app by OAuth, with nothing set up
// by hand: discovery, registration, consent, tools/list, a tool call, a refresh and a revoked connection.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { ORIGIN, answer, as, freshApp, hiddenFields, leavesTo, openConsent, run, send } from "./support/mcp-oauth-app.ts";

const CALLBACK = "http://127.0.0.1:33418/callback";

test("the official MCP client signs in with OAuth and works, until the person ends the connection", { timeout: 60_000 }, async () => {
  const { alice, wsA } = await freshApp();
  const saved: Record<string, any> = {};
  let visited: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: {
      client_name: "Official client",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    },
    clientInformation: () => saved.client,
    saveClientInformation: (value) => void (saved.client = value),
    tokens: () => saved.tokens,
    saveTokens: (value) => void (saved.tokens = value),
    redirectToAuthorization: (url) => void (visited = url),
    saveCodeVerifier: (value) => void (saved.verifier = value),
    codeVerifier: () => saved.verifier,
  };
  const fetcher = (url: string | URL, init?: RequestInit) => send(String(url), init);
  const transport = () => new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: provider, fetch: fetcher });

  const first = transport();
  await expect(new Client({ name: "official", version: "1.0.0" }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
  expect(saved.client.client_id).toBeTypeOf("string");
  const page = await openConsent(alice, visited!.searchParams);
  const text = await page.text();
  expect(text).toContain("a program on this computer");
  const allowed = await answer(alice, { ...hiddenFields(text), workspace: wsA, access: "write", decision: "allow" });
  const back = (await leavesTo(allowed))!;
  expect(back.origin + back.pathname).toBe(CALLBACK);
  await first.finishAuth(back.searchParams.get("code")!);

  const client = new Client({ name: "official", version: "1.0.0" });
  await client.connect(transport());
  expect((await client.listTools()).tools.map((t) => t.name)).toContain("create_notes");
  expect((await client.callTool({ name: "create_notes", arguments: { body: { body: "from the official client" } } })).isError).toBeFalsy();
  expect(JSON.stringify(await client.callTool({ name: "list_notes", arguments: {} }))).toContain("from the official client");

  // The access token runs out: the client refreshes on its own.
  const before = saved.tokens.access_token;
  await run("UPDATE mcpo_grants SET access_expires_at = 1");
  expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  expect(saved.tokens.access_token).not.toBe(before);

  // While the workspace is suspended the client is told so, and keeps its tokens: afterwards it goes on as before.
  const kept = saved.tokens.refresh_token;
  await run("UPDATE mw_workspaces SET suspended = 1 WHERE id = ?", wsA);
  await run("UPDATE mcpo_grants SET access_expires_at = 1");
  await expect(client.listTools()).rejects.toThrow(/suspended/i);
  expect(saved.tokens.refresh_token).toBe(kept);
  await run("UPDATE mw_workspaces SET suspended = 0 WHERE id = ?", wsA);
  expect((await client.listTools()).tools.length).toBeGreaterThan(0);

  const [mine] = ((await (await as(alice, "/api/mcp-oauth/connections")).json()) as { connections: Array<{ id: string; name: string }> }).connections;
  expect(mine!.name).toBe("Official client");
  expect((await as(alice, `/api/mcp-oauth/connections/${mine!.id}`, { method: "DELETE" })).status).toBe(200);
  await expect(client.listTools()).rejects.toThrow();
});
