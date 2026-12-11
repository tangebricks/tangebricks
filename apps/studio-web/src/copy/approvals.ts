// Story 8.5 (EXPERIENCE.md Inbox, approval-request detail; Voice and Tone): an approval request in plain words. An
// approval request is what an agent asks for when an action needs a person: deploy, promote, roll back, revert, the
// sandbox deploy, the move to your own Cloudflare account, an import over the project. The titles match the server's
// Inbox event titles (studio-api inbox-events `approvalInboxTitle`), so the pop-up and the Inbox say the same thing.

type ApprovalAction = "deploy" | "promote" | "rollback" | "revert" | "sandbox_deploy" | "promote_to_byoc" | "import";

const ENV_NAMES: Record<string, string> = { production: "production", preview: "preview", sandbox: "the sandbox" };

/** An environment as a sentence names it ("production", "the sandbox"); an unknown one as it is. */
function envName(env: string | null): string {
  return env ? (ENV_NAMES[env] ?? env) : "";
}

/** An environment as a fact names it ("Production"). */
export function envLabel(env: string | null): string {
  if (!env) return "None";
  return env.charAt(0).toUpperCase() + env.slice(1);
}

const TITLES: Record<ApprovalAction, (env: string | null, target: string | null) => string> = {
  deploy: (env) => (env ? `Deploy to ${env}` : "Deploy"),
  promote: (env) => (env ? `Promote to ${env}` : "Promote"),
  rollback: (env) => (env ? `Roll back ${env}` : "Roll back"),
  revert: (_env, target) => (target && /^\d+$/.test(target) ? `Revert to revision ${target}` : "Revert to an earlier revision"),
  sandbox_deploy: () => "Deploy the sandbox",
  promote_to_byoc: () => "Move the sandbox to your Cloudflare account",
  import: () => "Replace this project with an imported one",
};

/** The request's one-line action: "Deploy to production". */
export function approvalTitle(action: string, env: string | null, target: string | null): string {
  const title = TITLES[action as ApprovalAction];
  return title ? title(env, target) : action.replace(/_/g, " ");
}

/** The one sentence the detail leads with: "Claude Code asks to deploy revision 42 to production." */
export function approvalSentence(agent: string, action: string, env: string | null, target: string | null, revision: number | null): string {
  const rev = revision !== null ? `revision ${revision}` : "the current revision";
  const where = envName(env);
  switch (action) {
    case "deploy":
      return `${agent} asks to deploy ${rev}${where ? ` to ${where}` : ""}.`;
    case "promote":
      return `${agent} asks to promote ${rev}${where ? ` to ${where}` : ""}.`;
    case "rollback":
      return `${agent} asks to roll back ${where || "an environment"}.`;
    case "revert":
      return target && /^\d+$/.test(target)
        ? `${agent} asks to revert your app to revision ${target}.`
        : `${agent} asks to revert your app to an earlier revision.`;
    case "sandbox_deploy":
      return `${agent} asks to deploy ${rev} to the sandbox.`;
    case "promote_to_byoc":
      return `${agent} asks to move the sandbox to your Cloudflare account.`;
    case "import":
      return `${agent} asks to replace this project with an imported one.`;
    default:
      return `${agent} asks to ${action.replace(/_/g, " ")}.`;
  }
}

/** What happens after approving (EXPERIENCE.md: "Your agent runs it after you approve."). */
export const AFTER_APPROVING = "Your agent runs it after you approve.";

/** Why the actions of an expired request are disabled. */
export const EXPIRED_REASON = "This request expired. Ask the agent to request it again.";

const MINUTE = 60_000;

/**
 * The countdown, in whole minutes rounded up (a part minute counts as one, so it never reads less time than is left):
 * "Expires in 12 min" under an hour, then hours and minutes, "Expires in 1 h" and "Expires in 1 h 59 min" (never
 * "60 min"), and "Expired" once `expiresAt` has passed.
 */
export function expiryLabel(expiresAt: string, now: number): string {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return "";
  const left = at - now;
  if (left <= 0) return "Expired";
  const minutes = Math.ceil(left / MINUTE);
  if (minutes < 60) return `Expires in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `Expires in ${hours} h` : `Expires in ${hours} h ${rest} min`;
}

/** What happened to a request that is no longer waiting, as its status word. */
export const APPROVAL_OUTCOME = {
  approved: { status: "ok", word: "Approved" },
  rejected: { status: "neutral", word: "Rejected" },
  consumed: { status: "ok", word: "Used" },
  expired: { status: "warn", word: "Expired" },
} as const;

/** What a screen reader hears when an open request is decided or expires. */
export const APPROVAL_OUTCOME_SENTENCE = {
  approved: "Approved. Your agent can run it now.",
  rejected: "Rejected. Nothing runs.",
  consumed: "Used. Your agent ran it.",
  expired: "Expired. Ask the agent to request it again.",
  unknown: "Studio can't tell what happened to this request.",
} as const;

/** The Inbox's empty states, by the kind filter and whether done items show. */
export const INBOX_EMPTY = {
  all: {
    pending: {
      title: "Your coding agent's suggested changes wait here for your review.",
      body: "Connect a coding agent and ask it for a change. Nothing changes in your app until you accept it, and nothing ships until you approve it.",
    },
    done: { title: "Suggested changes you accept or reject move here.", body: "Nothing has been decided yet." },
  },
  suggestions: {
    pending: {
      title: "Your coding agent's suggested changes wait here for your review.",
      body: "Connect a coding agent and ask it for a change. Nothing changes in your app until you accept it.",
    },
    done: { title: "Suggested changes you accept or reject move here.", body: "Nothing has been accepted or rejected yet." },
  },
  approvals: {
    pending: {
      title: "Approval requests wait here: deploys and other actions your coding agent can't run without you.",
      body: "Nothing waits for your approval right now.",
    },
    done: { title: "Approval requests you approve or reject, and those that expire, move here.", body: "Nothing has been decided yet." },
  },
} as const;

/** The bound plan's sections with nothing recorded for them. */
export const PLAN_NOT_RECORDED = "Not recorded with this request.";

/** Review fix 3: the server keeps each migration's name, size, sha256 and whether it can delete data, not its SQL. */
export const SQL_NOT_STORED = "The SQL text isn't stored with this request; this is its fingerprint.";

/** Review fix 1: where the code of public page files an approval covers can be read. */
export const CODE_REVIEW_LINK = "Read the files in History";

/** Review fix 1: when no revision can be linked, where the code is. */
export const CODE_REVIEW_NO_LINK = "The files' text isn't stored with this request. Ask the agent for them before you approve.";

/** Review fix 2: the approval requests could not be listed. */
export const APPROVALS_FAILED = "Approval requests couldn't load.";

/** Review fix 2: an item opened by its address while the approval requests could not be listed. */
export const ITEM_FAILED = "This item couldn't load.";
