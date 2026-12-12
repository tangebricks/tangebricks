import type { AgentScope } from "../api.ts";

// Story 11.13 (AD-10; EXPERIENCE.md Voice and Tone, Agents): the plain words of the Agents page. Agents are named;
// each scope says what it lets the agent do, and a change says its effect before it is made.

export const AGENT_SCOPES: readonly AgentScope[] = ["read", "edit", "deploy", "connect"];

const AGENTS_SCOPE_WORDS: Record<AgentScope, { label: string; does: string; doing: string }> = {
  read: { label: "Read", does: "see this project", doing: "seeing this project" },
  edit: { label: "Edit", does: "make changes", doing: "making changes" },
  deploy: { label: "Deploy", does: "ask to deploy", doing: "asking to deploy" },
  connect: { label: "Connections", does: "manage connections", doing: "managing connections" },
};

export const AGENTS_COPY = {
  title: "Agents",
  description: "The coding agents connected to this project, what each may do, and when each was last seen.",
  listLabel: "Connected agents",
  filterLabel: "Which agents",
  filters: { active: "Active", revoked: "Revoked" },
  loading: "Loading the agents",
  connect: "Connect an agent",
  emptyTitle: "No agents yet",
  emptyBody:
    "An agent is a coding tool, like Claude Code, that works on this project through Studio. It suggests changes for you to review, and asks before anything risky.",
  emptyRevokedTitle: "No revoked agents",
  emptyRevokedBody: "Agents you revoke show here, so you can see what they could do and when they were last seen.",
  readOnlyTitle: "Owners and admins manage agents",
  words: { active: "Active", revoked: "Revoked" },
  project: (project: string) => `Project ${project}`,
  actsFor: (name: string) => `Acts for ${name}`,
  actsForUnknown: "Acts for a member who left this organization",
  lastSeen: (age: string) => `Last seen ${age}`,
  neverSeen: "Not seen yet",
  revokedAt: (age: string) => `Revoked ${age}`,
  scopesLabel: (agent: string) => `What ${agent} may do`,
  scopes: {
    read: { label: "Read", description: "See this project: its bricks, data tables, workflows and history." },
    edit: { label: "Edit", description: "Make changes. Risky ones wait for your review in Inbox." },
    deploy: { label: "Deploy", description: "Ask to deploy. Every deploy waits for your approval." },
    connect: { label: "Connections", description: "Manage the Cloudflare account Studio deploys with." },
  } satisfies Record<AgentScope, { label: string; description: string }>,
  lastScope: "An agent keeps at least one scope. Revoke it to stop it.",
  ownerOnly: "Only an owner can turn this on for an agent that acts for an owner.",
  saving: "Saving the change",
  confirmOn: (agent: string, scope: AgentScope) => ({
    title: `Let ${agent} ${AGENTS_SCOPE_WORDS[scope].does}?`,
    consequence: `${agent} will be able to ${AGENTS_SCOPE_WORDS[scope].does} from its next call.`,
    confirmLabel: `Turn on ${AGENTS_SCOPE_WORDS[scope].label.toLowerCase()}`,
  }),
  confirmOff: (agent: string, scope: AgentScope) => ({
    title: `Stop ${agent} ${AGENTS_SCOPE_WORDS[scope].doing}?`,
    consequence: `${agent} won't be able to ${AGENTS_SCOPE_WORDS[scope].does} from its next call. You can turn it on again here.`,
    confirmLabel: `Turn off ${AGENTS_SCOPE_WORDS[scope].label.toLowerCase()}`,
  }),
  revoke: "Revoke",
  revokeTitle: (agent: string) => `Revoke ${agent}?`,
  revokeBody: (agent: string, project: string) =>
    `${agent} can no longer reach ${project}, from its next call. To use it again, connect it again. This can't be undone.`,
  revokeConfirm: (agent: string) => `Revoke ${agent}`,
  revoked: (agent: string) => `${agent} is revoked.`,
  changed: (agent: string) => `${agent}'s scopes are saved.`,
};

/**
 * Story 11.14 (EXPERIENCE.md Agents: "Connect an agent"; AD-10): the Connect an agent sheet. What an agent may do
 * without approval follows the server's rules: an agent's change is a suggested change unless it is safe to apply, and
 * the risky kinds (PROPOSAL_REQUIRED: money, removing things, brick upgrades, anything while production is live) always
 * wait in Inbox; deploys, promotes, rollbacks, reverts and imports are approval requests.
 */
export const CONNECT_AGENT_COPY = {
  title: "Connect an agent",
  description: "Give a coding agent its own token for this project, then add Studio to the agent. Studio shows when it connects.",
  nameLabel: "Agent name",
  nameHelper: "How the agent shows on this page and in Inbox.",
  nameRequired: "Give the agent a name.",
  defaultName: "Claude Code",
  scopesLegend: "What it may do",
  scopesHelper: "You can change these later on this page.",
  scopesRequired: "Choose at least one.",
  canTitle: "Without asking you",
  can: [
    "Read this project: its bricks, data tables, workflows and history.",
    "Suggest changes, which wait in Inbox for you to accept.",
    "Make safe changes to the project straight away, if you let it edit. Nothing ships until you deploy.",
  ],
  cannotTitle: "Only after you say yes",
  cannot: [
    "Changes to money, removing things, brick upgrades, and any change while production is live: these are always suggested changes for you to accept in Inbox.",
    "Deploys, promotes, rollbacks, reverts and imports: the agent asks, and the request waits in Inbox for your approval.",
  ],
  issue: "Create the token",
  issuing: "Creating the token",
  cancel: "Cancel",
  done: "Done",
  tokenTitle: "Copy the token now. Studio shows it only once.",
  tokenBody: "It lets the agent act for you in this project. Keep it out of files you commit. To stop it, revoke the agent here.",
  tokenLabel: "Agent token",
  claudeCodeTitle: "Claude Code",
  claudeCodeBody: "Run this in your project's folder:",
  claudeCodeLabel: "Claude Code command, with the token",
  otherTitle: "Other MCP clients",
  otherBody: "Add this to the client's MCP configuration (for example .mcp.json):",
  otherLabel: "MCP client configuration, with the token",
  copy: "Copy",
  copyToken: "Copy the token",
  copyClaudeCode: "Copy the Claude Code command",
  copyOther: "Copy the MCP configuration",
  copied: (what: string) => `Copied ${what}.`,
  copyFailed: "Couldn't copy. Select the text and copy it yourself.",
  // Closing with the token never copied (the agent not connected yet): the token stays valid on the server.
  closeUncopied: {
    title: "Close without copying the token?",
    consequence: "You haven't copied the token. If you close, you'll need to revoke it and create a new one.",
    confirm: "Close anyway",
    cancel: "Keep it open",
  },
  copiedWhat: { token: "the token", claudeCode: "the Claude Code command", other: "the MCP configuration" },
  checkTitle: "Connection",
  waiting: (agent: string) => `Waiting for ${agent} to connect…`,
  waitingBody: "Run the command, then ask the agent anything about this project. This updates on its own.",
  connected: (agent: string) => `${agent} is connected.`,
  connectedBody: "It's listed on this page. What it suggests waits in Inbox.",
} as const;
