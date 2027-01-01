// What a signed-in person sees: their workspace, "Ask the AI" and an API key to try. Start here to build your product.
// Every number on the screen comes from the app's API, and every value is written as text, never as HTML.
import { $, DOCS, api, errorCode, fields, isLocal, onClick, onSubmit, reason, say, status, whileBusy } from "./common.js";

let workspaces = [];
let current = null;
/** Goes up when everything is cleared, such as by signing out. An answer to a call from before that is dropped. */
let visit = 0;
/** The id of the API key shown on the page. The key itself is only ever in the page, and is not stored anywhere. */
let shownKeyId = null;

const inWords = (credits) => `${credits.toLocaleString("en")} ${credits === 1 ? "credit" : "credits"}`;

/** Loads the person's workspaces and shows one: `preferredId`, the one already open, or the first. */
export async function showWorkspaces(preferredId = current?.id) {
  const asked = visit;
  const res = await api("GET", "/api/workspaces");
  if (visit !== asked) return;
  if (!res.ok) {
    // What an earlier person or workspace left is not shown in its place.
    clearWorkspaces();
    status(`Your workspaces could not be loaded. Reload the page to try again. What happened: ${reason(res)}`);
    return;
  }
  workspaces = res.data.workspaces;
  $("workspace-select").replaceChildren(...workspaces.map((ws) => new Option(ws.name, ws.id)));
  if (workspaces.length === 0) {
    current = null;
    showCreateForm(true);
    return;
  }
  await openWorkspace(workspaces.find((ws) => ws.id === preferredId) ?? workspaces[0]);
}

/** Takes everything about the person and their workspaces off the page, as after signing out. */
export function clearWorkspaces() {
  visit++;
  workspaces = [];
  current = null;
  clearResults();
  $("create-workspace").hidden = true;
  $("workspace").hidden = true;
  $("workspace-select").replaceChildren();
  for (const id of ["role", "plan", "credits"]) $(id).textContent = "";
  $("create-workspace").reset();
  $("prompt").value = $("prompt").defaultValue;
}

async function openWorkspace(workspace) {
  current = workspace;
  clearResults();
  showCreateForm(false);
  $("workspace-select").value = workspace.id;
  $("role").textContent = workspace.role;
  $("plan").textContent = "";
  $("credits").textContent = "Loading…";
  await Promise.all([readPlan(workspace), readCredits(workspace)]);
}

async function readPlan(workspace) {
  const plan = await api("GET", "/api/subscriptions/current", undefined, workspace.id);
  if (current === workspace) $("plan").textContent = plan.data?.subscription?.plan?.name ?? "";
}

/** Reads the workspace's credits, shows them and returns them, or null when they could not be read. */
async function readCredits(workspace) {
  const res = await api("GET", "/api/wallet", undefined, workspace.id);
  const balance = res.ok ? res.data.currentBalance : null;
  if (current === workspace) $("credits").textContent = balance === null ? "Could not be read" : inWords(balance);
  return balance;
}

/** Takes off the page what belongs to one workspace: the answer and the API key. */
function clearResults() {
  say($("ask-message"), "");
  $("answer").hidden = true;
  for (const id of ["answer-text", "answer-model", "credits-before", "answer-cost", "credits-after"]) $(id).textContent = "";
  say($("key-message"), "");
  clearKey();
}

// ---- Creating a workspace

/** Shows the form: as the first step for somebody with no workspace, or on request next to the ones they have. */
function showCreateForm(show) {
  const first = workspaces.length === 0;
  $("create-workspace").hidden = !show;
  $("workspace").hidden = show;
  $("create-cancel").hidden = first;
  $("create-title").textContent = first ? "First, create a workspace" : "Create another workspace";
}

onSubmit("create-workspace", async (form) => {
  const asked = visit;
  const res = await api("POST", "/api/workspaces", fields(form));
  if (visit !== asked) return;
  if (!res.ok) {
    status(`Could not create the workspace: ${reason(res)}`);
    return;
  }
  const { workspace } = res.data;
  form.reset();
  status(`Workspace "${workspace.name}" created.`);
  await showWorkspaces(workspace.id);
  $("prompt").focus();
});

$("create-another").addEventListener("click", () => {
  showCreateForm(true);
  $("workspace-name").select();
});

$("create-cancel").addEventListener("click", () => {
  showCreateForm(false);
  $("create-another").focus();
});

$("workspace-select").addEventListener("change", (event) => openWorkspace(workspaces.find((ws) => ws.id === event.target.value)));

// ---- Ask the AI

$("ask").addEventListener("submit", (event) => {
  event.preventDefault();
  // Only one question at a time, also after switching to another workspace.
  if ($("ask-button").getAttribute("aria-disabled") === "true") say($("ask-message"), "Still waiting for the answer to your last question…");
  whileBusy($("ask-button"), () => ask(current, $("prompt").value));
});

async function ask(workspace, prompt) {
  status("");
  $("answer").hidden = true;
  say($("ask-message"), "Waiting for the answer…");
  const before = await readCredits(workspace);
  if (current !== workspace) return;
  const res = await api("POST", "/api/ai/generate", { prompt }, workspace.id);
  const after = await readCredits(workspace);
  // The person opened another workspace, or signed out, in the meantime.
  if (current !== workspace) return;
  if (!res.ok) {
    const problem = askProblem(res);
    say($("ask-message"), problem.text, problem.link);
    return;
  }
  say($("ask-message"), "");
  const { text, costCredits, billed, model } = res.data.result;
  $("answer-text").textContent = text || "The AI answered with no text.";
  $("answer-model").textContent = model;
  $("credits-before").textContent = before === null ? "Could not be read" : inWords(before);
  $("answer-cost").textContent = billed ? inWords(costCredits) : "Not charged";
  $("credits-after").textContent = after === null ? "Could not be read" : inWords(after);
  $("answer").hidden = false;
}

const AI_SETUP = { href: `${DOCS}docs/quick-start.md#run-it-locally`, label: "How to turn the AI on locally" };
const AI_GUIDE = { href: `${DOCS}bricks/llm-gateway/README.md`, label: "How the AI is set up" };
const LIMITS_GUIDE = { href: `${DOCS}bricks/llm-gateway/README.md#cost-caps-story-35`, label: "How the daily limits work" };
const PAYMENTS_GUIDE = { href: `${DOCS}bricks/subscription-plans/README.md`, label: "How plans and payments work" };

/** What went wrong when asking the AI, and what to do about it. */
function askProblem(res) {
  const code = errorCode(res);
  if (code === "NOT_CONFIGURED") {
    return { text: "No AI is connected to this app yet, so nothing was asked or charged. The rest of the app works without it.", link: AI_GUIDE };
  }
  if (code === "PROVIDER_ERROR" && isLocal && !res.data.chargedCredits) {
    return { text: "The AI did not answer. It runs on Cloudflare, so npm run dev has none. Everything else here works.", link: AI_SETUP };
  }
  if (code === "PROVIDER_ERROR" || code === "PROVIDER_TIMEOUT") {
    const charged = res.data.chargedCredits ? `This call cost ${inWords(res.data.chargedCredits)}.` : "You were not charged.";
    return { text: `The AI did not answer. ${charged} Try again in a minute.` };
  }
  if (res.status === 402) {
    return {
      text: "This workspace does not have enough credits for an answer. A plan adds credits each month, and a bigger plan adds more.",
      link: PAYMENTS_GUIDE,
    };
  }
  if (code === "DAILY_CAP_REACHED") {
    const why = LIMIT_REACHED[res.data.scope] ?? LIMIT_REACHED.unknown;
    return {
      text: `${why} This question was not asked and nothing was charged. You can ask again from ${clockTime(res.data.resetAt)}.`,
      link: LIMITS_GUIDE,
    };
  }
  if (code === "SPEND_CAP_REACHED") return { text: `${reason(res)}. Nothing was charged.` };
  return { text: commonProblem(res, "You do not have permission to ask the AI in this workspace. Ask its owner or an admin.") };
}

/** The app's daily limits on AI answers, by the `scope` of the answer that refused one. */
const LIMIT_REACHED = {
  workspace: "This workspace has used its AI answers for today.",
  unpaid: "Today's AI answers for workspaces that have not paid are used up. They share one limit, so others may have used it.",
  app: "This app's AI answers for today are used up, for everybody who uses it.",
  unknown: "Today's AI answers are used up.",
};

/** When the limits start again, as the person's own time, such as "5:30 AM". Without a time in the answer: the next day in UTC. */
function clockTime(resetAt) {
  let when = new Date(resetAt ?? NaN);
  if (Number.isNaN(when.getTime())) {
    when = new Date();
    when.setUTCHours(24, 0, 0, 0);
  }
  return when.toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" });
}

/** The problems any call for a workspace can have. */
function commonProblem(res, forbidden) {
  if (res.status === 401) return "Your session has ended. Reload the page and sign in again.";
  if (res.status === 429) return "That was a lot of requests in a short time. Wait a minute and try again.";
  if (errorCode(res) === "WORKSPACE_SUSPENDED") return "This workspace is suspended, so it cannot be used right now.";
  if (errorCode(res) === "TWO_FACTOR_SETUP_REQUIRED") return "This workspace asks its members to use two-factor sign-in. Turn it on for your account first.";
  if (res.status === 403) return forbidden;
  return `That did not work: ${reason(res)}`;
}

// ---- An API key to try

onClick("key-create", () => createKey(current));

async function createKey(workspace) {
  status("");
  say($("key-message"), "");
  const body = { name: "Try it in a terminal", scopes: ["read"], expiresDays: 1 };
  const res = await api("POST", "/api/api-keys", body, workspace.id);
  if (current !== workspace) {
    // Nobody will see this key, so it does not stay. After signing out it cannot be deleted from here: it ends after a day.
    if (res.ok) await api("DELETE", `/api/api-keys/${encodeURIComponent(res.data.key.id)}`, undefined, workspace.id);
    return;
  }
  if (!res.ok) {
    say($("key-message"), commonProblem(res, "Only an owner or admin of this workspace can create API keys."));
    return;
  }
  shownKeyId = res.data.key.id;
  $("key-command").textContent = `curl -H "Authorization: Bearer ${res.data.rawKey}" ${window.location.origin}/api/wallet`;
  $("key-start").hidden = true;
  $("key-result").hidden = false;
  say($("key-message"), "Key created. It is shown only this once.");
  $("key-copy").focus();
}

function clearKey() {
  shownKeyId = null;
  $("key-command").textContent = "";
  $("key-start").hidden = false;
  $("key-result").hidden = true;
}

onClick("key-copy", async () => {
  try {
    await navigator.clipboard.writeText($("key-command").textContent);
    say($("key-message"), "Copied. Paste it into a terminal.");
  } catch {
    say($("key-message"), "The browser did not allow copying. Select the command and copy it yourself.");
  }
});

onClick("key-delete", async () => {
  const workspace = current;
  const res = await api("DELETE", `/api/api-keys/${encodeURIComponent(shownKeyId)}`, undefined, workspace.id);
  if (current !== workspace) return;
  if (!res.ok) {
    say($("key-message"), commonProblem(res, "Only an owner or admin of this workspace can delete API keys."));
    return;
  }
  clearKey();
  say($("key-message"), "Key deleted. It no longer works.");
  $("key-create").focus();
});
