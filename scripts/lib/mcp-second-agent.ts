// Story 3.8: a second AI agent operating a built app through the app's own MCP server (/mcp), with the official MCP
// client and nothing but a scoped API key. Used by benchmark line 12 (scripts/agent-bench.ts) and by the live reference app
// proof (scripts/live-studio-deploy.ts --blueprint reference-ai-saas), so the two judge the same thing.
//
// The agent knows only what tools/list tells it. It finds an entity's create and read tools (POST <collection> and GET
// <collection>/{id}), builds a valid create from the create tool's body schema alone (the same payload builder the
// benchmark uses on openapi.json, so relations are created first through their own create tools), calls the create
// tool, then the read tool, and checks the row came back. With a read-only key as well, it checks that key sees no write
// tool and that a write it calls anyway is refused.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createFromOpenApi } from "../../packages/assembler/src/openapi-sample.ts";
import type { OpenApiLike, PostAnswer } from "../../packages/assembler/src/openapi-sample.ts";

interface McpAgentTool {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean };
  description?: string;
}

/**
 * One tool call the agent made, as the agent saw it: the tool and the route's HTTP status, or null when no status came
 * back (a tool error with no structured result, or a call whose client threw: `attempted`). A null status matches
 * whatever an audit lists for that tool.
 */
export interface KnownToolCall {
  tool: string;
  status: number | null;
  /** The client threw (the app may still have written the call's rows). */
  attempted?: true;
}

interface McpAgent {
  protocolVersion: string | undefined;
  tools: McpAgentTool[];
  /** Every tool call this agent made, in order (story 3.9: the calls an audit of the key must list). */
  calls: KnownToolCall[];
  call(name: string, args: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown>; isError: boolean }>;
  close(): Promise<void>;
}

export interface McpAgentOptions {
  /** The app's origin; the agent talks to `${origin}/mcp`. */
  origin: string;
  key: string;
  /** How requests reach the app (the live run's guarded fetch, or a test's stand-in). */
  fetch: (request: Request) => Promise<Response>;
  /** Headers every request carries besides the key (a stub-identity preview's access key, for example). */
  headers?: Record<string, string>;
  clientName?: string;
}

/** Connects (initialize, then the initialized notification) and lists the tools. */
async function connectMcpAgent(options: McpAgentOptions): Promise<McpAgent> {
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", options.origin), {
    requestInit: { headers: { authorization: `Bearer ${options.key}`, ...options.headers } },
    fetch: (input, init) => options.fetch(new Request(input instanceof URL ? input.toString() : (input as string), init as RequestInit)),
  });
  const client = new Client({ name: options.clientName ?? "second-agent", version: "1.0.0" });
  await client.connect(transport);
  const tools: McpAgentTool[] = [];
  for (let cursor: string | undefined, pages = 0; pages < 20; pages += 1) {
    const page = await client.listTools(cursor ? { cursor } : {});
    tools.push(...(page.tools as McpAgentTool[]));
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  const calls: KnownToolCall[] = [];
  return {
    protocolVersion: transport.protocolVersion,
    tools,
    calls,
    async call(name, args) {
      let result: { structuredContent?: { status?: unknown; body?: unknown }; isError?: boolean; content?: Array<{ text?: string }> };
      try {
        result = (await client.callTool({ name, arguments: args })) as typeof result;
      } catch (error) {
        calls.push({ tool: name, status: null, attempted: true });
        throw error;
      }
      const structured = result.structuredContent;
      const status = typeof structured?.status === "number" ? structured.status : 0;
      calls.push({ tool: name, status: status > 0 ? status : null });
      const body =
        structured?.body && typeof structured.body === "object" ? (structured.body as Record<string, unknown>) : { text: result.content?.[0]?.text ?? "" };
      return { status, body, isError: result.isError === true };
    },
    close: () => client.close(),
  };
}

const bodySchemaOf = (tool: McpAgentTool) => (tool.inputSchema.properties?.body ?? undefined) as Record<string, unknown> | undefined;

/** The tools as an OpenAPI-like document: each POST create tool with its body schema, each GET item tool. */
function openApiFromTools(tools: McpAgentTool[], pathOf: (tool: McpAgentTool) => string | undefined): OpenApiLike {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const tool of tools) {
    const path = pathOf(tool);
    if (!path) continue;
    if (tool.name.startsWith("create_") && bodySchemaOf(tool)) {
      paths[path] = { ...paths[path], post: { operationId: tool.name, requestBody: { content: { "application/json": { schema: bodySchemaOf(tool) } } } } };
    } else if (tool.annotations?.readOnlyHint && path.endsWith("/{id}")) {
      paths[path] = { ...paths[path], get: { operationId: tool.name } };
    }
  }
  return { paths, components: { schemas: {} } };
}

/** The path a tool calls, read from its description ("Calls <METHOD> <path> ..."). */
function toolPath(tool: McpAgentTool): string | undefined {
  return /Calls (?:GET|POST|PUT|PATCH|DELETE) (\S+)/.exec(tool.description ?? "")?.[1];
}

export interface SecondAgentReport {
  outcome: "pass" | "partial" | "fail";
  evidence: string;
  detail: {
    protocolVersion: string | null;
    toolCount: number;
    entity: string | null;
    create: { tool: string; status: number; id: string | null; path?: string } | null;
    read: { tool: string; status: number; sameRow: boolean } | null;
    readOnlyKey: { toolCount: number; writeToolsListed: number; writeRefusedStatus: number; writeRefusedCode: string | null } | null;
    /** Story 3.9: every tool call each key made, in order (what `pnpm app:audit` must list for that key). */
    calls: { full: KnownToolCall[]; readOnly: KnownToolCall[] };
  };
}

/**
 * Benchmark line 12: a second agent operates the app through its MCP server with a scoped key. Pass when it initializes,
 * lists tools, creates a row of an entity and reads it back through MCP alone, and a read-only key lists no write tool
 * and its write is refused. Without a read-only key the line is partial at best.
 */
export async function secondAgentViaMcp(options: McpAgentOptions & { readKey?: string; entity?: string }): Promise<SecondAgentReport> {
  const detail: SecondAgentReport["detail"] = {
    protocolVersion: null,
    toolCount: 0,
    entity: null,
    create: null,
    read: null,
    readOnlyKey: null,
    calls: { full: [], readOnly: [] },
  };
  const fail = (why: string): SecondAgentReport => ({ outcome: "fail", evidence: `second agent over /mcp: ${why}`, detail });
  let agent: McpAgent;
  try {
    agent = await connectMcpAgent(options);
  } catch (error) {
    return fail(`could not connect (${error instanceof Error ? error.message.slice(0, 200) : String(error)})`);
  }
  detail.calls.full = agent.calls;
  try {
    detail.protocolVersion = agent.protocolVersion ?? null;
    detail.toolCount = agent.tools.length;
    const spec = openApiFromTools(agent.tools, toolPath);
    const createTools = new Map(agent.tools.filter((t) => t.name.startsWith("create_")).map((t) => [toolPath(t), t]));
    const entityTool = agent.tools.find(
      (t) => t.name.startsWith("create_") && spec.paths?.[`${toolPath(t)}/{id}`]?.get && (!options.entity || t.name === `create_${options.entity}`),
    );
    if (!entityTool) return fail(`${agent.tools.length} tools listed, but no ${options.entity ? `${options.entity} ` : ""}entity create and read tool pair`);
    const entity = entityTool.name.slice("create_".length);
    detail.entity = entity;
    const post = async (path: string, body: Record<string, unknown>): Promise<PostAnswer> => {
      const tool = createTools.get(path);
      if (!tool) return { status: 0, body: { error: `no create tool for ${path}` } };
      const answer = await agent.call(tool.name, { body });
      return { status: answer.status, body: answer.body };
    };
    let built;
    try {
      built = await createFromOpenApi(spec, entity, post, { label: "second agent" });
    } catch (error) {
      return fail(`creating ${entity}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    }
    detail.create = { tool: entityTool.name, status: built.status, id: built.id, path: built.path };
    if (built.status !== 201 || !built.id) return fail(`${entityTool.name} answered ${built.status}`);
    const readTool = (spec.paths?.[`${built.path}/{id}`]?.get as { operationId?: string } | undefined)?.operationId;
    if (!readTool) return fail(`no read tool for ${built.path}/{id}`);
    const read = await agent.call(readTool, { id: built.id });
    const sameRow = read.status === 200 && (read.body.item as { id?: unknown } | undefined)?.id === built.id;
    detail.read = { tool: readTool, status: read.status, sameRow };
    if (!sameRow) return fail(`${readTool} answered ${read.status}`);

    if (options.readKey) {
      const reader = await connectMcpAgent({ ...options, key: options.readKey, clientName: "second-agent-read-only" });
      detail.calls.readOnly = reader.calls;
      try {
        const writeListed = reader.tools.filter((t) => t.annotations?.readOnlyHint !== true).length;
        const refused = await reader.call(entityTool.name, { body: built.row });
        const code = ((refused.body.error as { code?: unknown } | undefined)?.code as string | undefined) ?? null;
        detail.readOnlyKey = { toolCount: reader.tools.length, writeToolsListed: writeListed, writeRefusedStatus: refused.status, writeRefusedCode: code };
        if (writeListed > 0 || refused.status !== 403 || !refused.isError)
          return fail(`the read-only key lists ${writeListed} write tools, and its write answered ${refused.status}`);
      } finally {
        await reader.close().catch(() => {});
      }
    }
    if (!detail.readOnlyKey)
      return {
        outcome: "partial",
        evidence: `second agent over the app's /mcp (MCP ${detail.protocolVersion ?? "?"}): ${entityTool.name} ${built.status}, ${readTool} ${read.status} (same row); partial: no read-only key, so the scope refusal was not checked`,
        detail,
      };
    const readOnly = detail.readOnlyKey
      ? `; a read-only key lists ${detail.readOnlyKey.toolCount} read tools only and its ${entityTool.name} is refused ${detail.readOnlyKey.writeRefusedStatus} ${detail.readOnlyKey.writeRefusedCode ?? ""}`.trimEnd()
      : "";
    return {
      outcome: "pass",
      evidence: `second agent over the app's /mcp (MCP ${detail.protocolVersion ?? "?"}, scoped API key): ${agent.tools.length} tools; ${entityTool.name} ${built.status}, ${readTool} ${read.status} (same row)${readOnly}`,
      detail,
    };
  } catch (error) {
    // A call that threw (the connection dropped, say) is still in detail.calls, as attempted, for line 11 to match.
    return fail(`a tool call failed (${error instanceof Error ? error.message.slice(0, 200) : String(error)})`);
  } finally {
    await agent.close().catch(() => {});
  }
}
