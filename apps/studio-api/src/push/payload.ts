// Story 12.7 (architecture AD-8): the one place a push payload is made. Its shape is closed: { title, url }.
//
// Owner decision (2026-12-11, option B): the title names the project and the agent, and says " (risky)" when the
// server's risk level is risky: 'Acme shop: agent "Claude Desktop" suggests a change', 'Acme shop: agent "Claude
// Desktop" needs your approval (risky)'. The agent's name is the agent's own text, so it is quoted after the word
// "agent" (security review): it can't pose as Studio. It never carries anything from the item: no summary, diff, SQL, ops, secrets, table names or risk
// reasons. The builder reads only the named fields below, so nothing else a caller holds can reach a title.
//
// Names are one plain line: control, format and line-break characters go, whitespace is collapsed, each is capped. A
// missing name falls back to the ticket's fixed sentence ("An agent suggested a change"). The url is the item's deep
// link, /p/<project>/inbox/<item>, in the exact form the service worker (public/sw.js) opens; anything else gives no
// payload (no push).

export interface PushPayload {
  title: string;
  url: string;
}

export interface PushPayloadInput {
  /** The project slug (the deep link's first part). */
  project: string;
  /** The Inbox item's id (the deep link's last part). */
  itemId: string;
  kind: "proposal" | "approval";
  /** The server's risk level is risky (AD-9). Only the level, never the reasons. */
  risky: boolean;
  /** The project's display name; the slug stands in when it has none. */
  projectName?: string | null;
  /** The agent's name (its MCP client name). */
  agentName?: string | null;
  /** An approval request's action (deploy, promote, ...), for the fixed sentence when the agent has no name. */
  action?: string | null;
}

/** sw.js shows at most 120 characters. */
export const PUSH_TITLE_MAX = 120;
const NAME_MAX = 40;
/** The deep link parts, as sw.js's DEEP_LINK accepts them. */
const PROJECT_SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,127}$/;

const APPROVAL_FALLBACKS: Record<string, string> = {
  deploy: "An agent asks to deploy",
  promote: "An agent asks to promote",
  rollback: "An agent asks to roll back",
  revert: "An agent asks to revert the blueprint",
  sandbox_deploy: "An agent asks to deploy the sandbox",
  promote_to_byoc: "An agent asks to move the sandbox",
  import: "An agent asks to import a blueprint",
};

function cut(value: string, max: number): string {
  const chars = [...value];
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : value;
}

/** A name as one plain line, capped; null when nothing is left. */
function plainName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return line ? cut(line, NAME_MAX) : null;
}

/** The payload for one new Inbox item, or null when its deep link can't be made. */
export function buildPushPayload(input: PushPayloadInput): PushPayload | null {
  const { project, itemId, kind, risky } = input;
  if (typeof project !== "string" || !PROJECT_SLUG.test(project)) return null;
  if (typeof itemId !== "string" || !ITEM_ID.test(itemId)) return null;
  if (kind !== "proposal" && kind !== "approval") return null;
  const projectName = plainName(input.projectName) ?? project;
  // The agent names itself, so its name is quoted and labelled: it can't read as Studio's own words. Its own quotes go.
  const agent = plainName(typeof input.agentName === "string" ? input.agentName.replace(/["\u201c\u201d\u201e\u201f\u00ab\u00bb]/g, "'") : null);
  let sentence: string;
  if (kind === "proposal") {
    sentence = agent ? `agent "${agent}" suggests a change` : "An agent suggested a change";
  } else {
    const action = typeof input.action === "string" ? input.action : "";
    sentence = agent ? `agent "${agent}" needs your approval` : (APPROVAL_FALLBACKS[action] ?? "An agent asks for your approval");
  }
  const suffix = risky === true ? " (risky)" : "";
  const title = `${cut(`${projectName}: ${sentence}`, PUSH_TITLE_MAX - suffix.length)}${suffix}`;
  return { title, url: `/p/${project}/inbox/${itemId}` };
}
