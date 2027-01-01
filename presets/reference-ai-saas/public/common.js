// What both scripts of this page share: calling the app's API and saying what happened.

/** Where the documentation this page links to lives. */
export const DOCS = "https://github.com/tangebricks/tangebricks/blob/main/";

export const $ = (id) => document.getElementById(id);

/** True under `npm run dev`. */
export const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);

/**
 * Calls the app's own API with the session cookie. Never throws: when no answer came (offline, or the app is not
 * running) `status` is 0. Pass `workspaceId` for anything that belongs to a workspace.
 */
export async function api(method, path, body, workspaceId) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (workspaceId) headers["x-workspace-id"] = workspaceId;
  let res;
  try {
    res = await fetch(path, { method, credentials: "same-origin", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    return { ok: false, status: 0, data: null };
  }
  const data = await res.json().catch(() => null);
  // core-auth also returns the session token in the body, for clients without cookies. This page never keeps it: the
  // HttpOnly cookie carries the session.
  if (data && typeof data === "object") delete data.token;
  return { ok: res.ok, status: res.status, data };
}

/** The error code of an answer. Some bricks answer { error: { code } }, others { code }. */
export const errorCode = (res) => res.data?.error?.code ?? res.data?.code ?? null;

/** Why a call failed, in words. */
export function reason(res) {
  if (res.status === 0) return "the app could not be reached. Check your connection and try again.";
  const error = res.data?.error;
  return res.data?.message || error?.message || (typeof error === "string" && error) || `the app answered with an error (HTTP ${res.status}).`;
}

/** Writes a message as text (never as HTML), with an optional link: { href, label }. */
export function say(element, text, link) {
  element.replaceChildren(text);
  if (!link) return;
  const anchor = document.createElement("a");
  anchor.href = link.href;
  anchor.textContent = link.label;
  element.append(" ", anchor);
}

/** The message at the top of the page, brought into sight when there is one. */
export function status(text) {
  say($("status"), text);
  if (text) $("status").scrollIntoView({ block: "nearest" });
}

export const fields = (form) => Object.fromEntries(new FormData(form).entries());

/** Runs `work` once, however often the button is pressed. The button stays focusable, so the keyboard keeps its place. */
export async function whileBusy(button, work) {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  try {
    await work();
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

/** Runs `work(form)` when a form is sent, once however often Enter is pressed. */
export function onSubmit(id, work) {
  $(id).addEventListener("submit", (event) => {
    event.preventDefault();
    whileBusy(event.target.querySelector('button[type="submit"]'), () => work(event.target));
  });
}

/** Runs `work()` when a button is pressed, once however often it is pressed. */
export function onClick(id, work) {
  $(id).addEventListener("click", () => whileBusy($(id), work));
}
