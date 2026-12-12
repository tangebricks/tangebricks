// Story 8.6 (EXPERIENCE.md Interaction Primitives, Notifications phase 1; Voice and Tone): what Studio says when an
// agent's suggested change or approval request reaches an open tab. Agents are named ("Claude Code suggests a change"),
// the item keeps its plain title, and nothing here carries diff contents, SQL or secrets (AD-8): a browser notification
// shows only these lines.

/** What arrived: a suggested change or an approval request. */
export type ArrivalKind = "proposal" | "approval";

/** What an approval request asks for, as a noun ("Claude Code's deploy needs approval"). */
const APPROVAL_NOUNS: Record<string, string> = {
  deploy: "deploy",
  promote: "promote",
  rollback: "rollback",
  revert: "revert",
  sandbox_deploy: "sandbox deploy",
  promote_to_byoc: "move to your Cloudflare account",
  import: "import",
};

/** Who reads the headline: someone who can approve requests (the default), or not (a viewer). */
export interface HeadlineOptions {
  /** False for someone who cannot approve: an approval request is worded without promising they can act. */
  canApprove?: boolean;
  /** The approval request's action ("deploy"), for that wording. */
  action?: string;
}

/**
 * The first line of a pop-up card and the browser notification's title: "Claude Code suggests a change", "Claude Code
 * asks for approval"; for someone who cannot approve, "Claude Code's deploy needs approval".
 */
export function arrivalHeadline(kind: ArrivalKind, agent: string, options: HeadlineOptions = {}): string {
  if (kind !== "approval") return `${agent} suggests a change`;
  if (options.canApprove === false) return `${agent}'s ${APPROVAL_NOUNS[options.action ?? ""] ?? "request"} needs approval`;
  return `${agent} asks for approval`;
}

/** What the live region reads for one arrival: "New in Inbox: Claude Code suggests a change. Add a refunds table." */
export function arrivalAnnouncement(kind: ArrivalKind, agent: string, title: string, options: HeadlineOptions = {}): string {
  const line = title.trim();
  return `New in Inbox: ${arrivalHeadline(kind, agent, options)}.${line ? ` ${line.endsWith(".") ? line : `${line}.`}` : ""}`;
}

/** The in-context permission ask, shown with the first pop-up (never on load). */
export const NOTIFICATION_ASK = {
  text: "Get a browser notification when an agent needs you and this tab is in the background.",
  allow: "Turn on notifications",
  decline: "Not now",
} as const;
