// What a signed-in person sees: their workspace, "Ask the AI" and an API key to try. Start here to build your product.
// Every number on the screen comes from the app's API, and every value is written as text, never as HTML.
import { $, DOCS, api, errorCode, fields, isLocal, reason, say, status, whileBusy } from "./common.js";

let workspaces = [];
let current = null;
/** The id of the API key shown on the page. The key itself is only ever in the page, and is not stored anywhere. */
let shownKeyId = null;

const inWords = (credits) => `${credits.toLocaleString("en")} ${credits === 1 ? "credit" : "credits"}`;

/** Loads the person's workspaces and shows one: `preferredId`, the one already open, or the first. */
export async function showWorkspaces(preferredId = current?.id) {
  const res = await api("GET", "/api/workspaces");
  if (!res.ok) {
    status(`Could not load your workspaces: ${reason(res)}`);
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

/** Forgets everything about the person who signed out. */
export function clearWorkspaces() {
  workspaces = [];
  current = null;
  clearResults();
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
  // The plan is read first: a new workspace gets its plan's free credits on the first request that reads its plan.
  const plan = await api("GET", "/api/subscriptions/current", undefined, workspace.id);
  if (current?.id === workspace.id) $("plan").textContent = plan.data?.subscription?.plan?.name ?? "";
  await readCredits(workspace);
}

/** Reads the workspace's credits, shows them and returns them, or null when they could not be read. */
async function readCredits(workspace) {
  const res = await api("GET", "/api/wallet", undefined, workspace.id);
  const balance = res.ok ? res.data.currentBalance : null;
  if (current?.id === workspace.id) $("credits").textContent = balance === null ? "Could not be read" : inWords(balance);
  return balance;
}

function clearResults() {
  say($("ask-message"), "");
  $("answer").hidden = true;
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

$("create-workspace").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.target;
  whileBusy($("create-button"), async () => {
    const res = await api("POST", "/api/workspaces", fields(form));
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
  whileBusy($("ask-button"), () => ask(current, $("prompt").value));
});

async function ask(workspace, prompt) {
  status("");
  $("answer").hidden = true;
  say($("ask-message"), "Waiting for the answer…");
  const before = await readCredits(workspace);
  const res = await api("POST", "/api/ai/generate", { prompt }, workspace.id);
  const after = await readCredits(workspace);
  // The person opened another workspace, or signed out, in the meantime.
  if (current?.id !== workspace.id) return;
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
const PAYMENTS_GUIDE = { href: `${DOCS}bricks/subscription-plans/README.md`, label: "How plans and payments work" };

/** What went wrong when asking the AI, and what to do about it. */
function askProblem(res) {
  const code = errorCode(res);
  if (code === "NOT_CONFIGURED") {
    return { text: "No AI is connected to this app yet, so nothing was asked or charged. The rest of the app works without it.", link: AI_GUIDE };
  }
  if (code === "PROVIDER_ERROR" && isLocal) {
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
  // The app's own message says whose daily limit it is and when it starts again.
  if (code === "DAILY_CAP_REACHED" || code === "SPEND_CAP_REACHED") return { text: `${reason(res)}. Nothing was charged.` };
  return { text: commonProblem(res, "You do not have permission to ask the AI in this workspace. Ask its owner or an admin.") };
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

$("key-create").addEventListener("click", (event) => whileBusy(event.currentTarget, () => createKey(current)));

async function createKey(workspace) {
  status("");
  say($("key-message"), "");
  const body = { name: "Try it in a terminal", scopes: ["read"], expiresDays: 1 };
  const res = await api("POST", "/api/api-keys", body, workspace.id);
  if (current?.id !== workspace.id) return;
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

$("key-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("key-command").textContent);
    say($("key-message"), "Copied. Paste it into a terminal.");
  } catch {
    say($("key-message"), "The browser did not allow copying. Select the command and copy it yourself.");
  }
});

$("key-delete").addEventListener("click", (event) =>
  whileBusy(event.currentTarget, async () => {
    const workspace = current;
    const res = await api("DELETE", `/api/api-keys/${encodeURIComponent(shownKeyId)}`, undefined, workspace.id);
    if (current?.id !== workspace.id) return;
    if (!res.ok) {
      say($("key-message"), commonProblem(res, "Only an owner or admin of this workspace can delete API keys."));
      return;
    }
    clearKey();
    say($("key-message"), "Key deleted. It no longer works.");
    $("key-create").focus();
  }),
);
