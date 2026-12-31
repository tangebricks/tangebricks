// What every screen about a workspace uses: which workspace it is about, what the roles may do, and asking before a change.
//
// The workspace is in the address of the screen (`#/members/<id>`). So each tab of the browser has its own, loading the
// page again or signing in again stays in it, and nothing is stored. The id is no secret: the app decides who may enter.
import type { ApiError } from "../../client/api.ts";
import { api, isSignedOut, useWorkspace, words } from "../frame/api.ts";
import { load, sessionEnded } from "../frame/app.ts";
import type { Page } from "../frame/app.ts";
import { button, form, h, linkTo, say, text, when } from "../frame/ui.ts";

export type Role = "owner" | "admin" | "member";
export interface Workspace {
  id: string;
  name: string;
  role: Role;
  suspended: boolean;
  createdAt: string | number | null;
}

export const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };
export const ROLE_NAME: Record<Role, string> = { member: "Member", admin: "Admin", owner: "Owner" };
/** What a role may do unless the app's own rules say something else: change these words when yours do. */
export const ROLE_MAY: Record<Role, string> = {
  member: "Uses the app together with the others. Cannot invite people or change settings.",
  admin: "Also invites and removes members, and changes the name and the settings, such as API keys and the plan.",
  owner: "May do everything, also delete the workspace, remove admins and invite other owners.",
};
export const isAdmin = (workspace: Workspace): boolean => RANK[workspace.role] >= RANK.admin;
/** "an admin", for the middle of a sentence. */
export const aRole = (role: Role): string => (role === "member" ? "a member" : role === "admin" ? "an admin" : "an owner");

/** A name somebody typed. It is only text, and letters that are written from right to left do not turn the rest around. */
export const named = (name: string): HTMLElement => h("bdi", {}, name);
export const enc = encodeURIComponent;
/**
 * The date and time of a value the app stored. A text without a time zone is UTC. An app that keeps its workspaces in
 * tables of its own can have a number there, of seconds or milliseconds, or nothing.
 */
export function at(stored: string | number | null): string {
  if (stored === null) return "an unknown day";
  if (typeof stored === "number") return when(new Date(stored < 1e11 ? stored * 1000 : stored).toISOString());
  return when(/^\d{4}-\d\d-\d\d \d\d:/.test(stored) ? `${stored.replace(" ", "T")}Z` : stored);
}

/** Refusals every workspace has. */
export const COMMON: Record<string, string> = {
  TWO_FACTOR_SETUP_REQUIRED: "This workspace wants two-factor sign-in from you. Go to your account and turn on two-factor sign-in, then come back.",
  WORKSPACE_SUSPENDED: "This workspace is stopped, so nothing in it can be changed. Ask the people who run this app.",
  FORBIDDEN_PERMISSION: "You may not do this in this workspace. Ask one of its owners.",
  FORBIDDEN: "You may not do this in this workspace. Ask one of its owners.",
  NOT_FOUND: "This is not there any more. Load the page again to see how it is now.",
};

/** What to say about a refused change. A session that is over goes to the sign-in, and then there is nothing to say. */
export function refusal(answer: { status: number; error: ApiError }, own: Record<string, string> = {}): string | undefined {
  if (isSignedOut(answer.status, answer.error)) {
    sessionEnded();
    return undefined;
  }
  if (uncertain(answer) && !own[answer.error.code] && own.NO_ANSWER) return own.NO_ANSWER;
  return words(answer, { ...COMMON, ...own });
}

/** The part of the address after the screen's name, as it was before it was put there. */
export function partOf(rest: string, index: number): string {
  try {
    return decodeURIComponent(rest.split("/")[index] ?? "");
  } catch {
    return "";
  }
}

/** The workspace this page showed last, for the links on the first screen. Forgotten when the page is loaded again. */
let last: string | undefined;

/**
 * The workspace a screen is about: the one in its address, else the only one there is, else the last one. When it is not
 * known it shows the list to choose from, and answers undefined. Every later call of this screen is for that workspace.
 */
export async function inWorkspace(page: Page, screen: string): Promise<Workspace | undefined> {
  useWorkspace(undefined);
  const answer = await load(page, () => api.get("/api/workspaces"));
  if (!answer) return undefined;
  const all: Workspace[] = answer.workspaces;
  const asked = partOf(page.rest, 0);
  const workspace = asked ? all.find(({ id }) => id === asked) : all.length === 1 ? all[0] : all.find(({ id }) => id === last);
  if (!workspace) {
    if (asked) page.add(text("This workspace does not exist any more, or you are not in it."));
    if (all.length > 0) page.add(...choose(screen, all));
    else
      page.add(
        text("A workspace is a place in this app that you share with other people. You are in none yet."),
        h("p", {}, linkTo("workspaces", "Make a workspace")),
      );
    return undefined;
  }
  last = workspace.id;
  useWorkspace(workspace.id);
  if (!asked) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#/${screen}/${enc(workspace.id)}`);
  page.add(
    h("p", { class: "workspace" }, "Workspace: ", h("strong", {}, named(workspace.name)), `. You are ${aRole(workspace.role)}.`),
    ...(all.length > 1
      ? [
          h(
            "div",
            { class: "row" },
            button("Choose another workspace", () => {
              const [first, ...rest] = choose(screen, all);
              page.instead(first!, ...rest);
            }),
          ),
        ]
      : []),
    ...(workspace.suspended ? [h("p", { class: "problem" }, COMMON.WORKSPACE_SUSPENDED)] : []),
  );
  return workspace;
}

const choose = (screen: string, all: readonly Workspace[]): HTMLElement[] => [
  text("Choose the workspace:"),
  h(
    "ul",
    { class: "links" },
    ...all.map(({ id, name, role, createdAt }) =>
      h("li", {}, h("a", { href: `#/${screen}/${enc(id)}` }, named(name)), h("p", { class: "hint" }, `${ROLE_NAME[role]}. Made ${at(createdAt)}`)),
    ),
  ),
];

export interface Choice<Value extends string> {
  value: Value;
  label: string;
  about?: string;
}

let choices = 0;
/** One of a few answers, all of them in sight. Put it into a form with `withChoices`. */
export function choice<Value extends string>(question: string, options: readonly Choice<Value>[], chosen: Value) {
  const id = `choice${++choices}`;
  const inputs = options.map(({ value, about }, i) =>
    h("input", { type: "radio", name: id, id: `${id}-${i}`, value, checked: value === chosen, "aria-describedby": about && `${id}-${i}-about` }),
  );
  const box = h(
    "fieldset",
    {},
    h("legend", {}, question),
    ...options.map(({ label, about }, i) =>
      h(
        "div",
        { class: "choice" },
        inputs[i],
        h("div", {}, h("label", { for: `${id}-${i}` }, label), about !== undefined && h("p", { class: "hint", id: `${id}-${i}-about` }, about)),
      ),
    ),
  );
  return { box, value: () => options[inputs.findIndex((input) => input.checked)]!.value };
}

/** The form with these choices above its button. */
export function withChoices(element: HTMLFormElement, ...boxes: readonly HTMLElement[]): HTMLFormElement {
  element.querySelector(".problem")!.before(...boxes);
  return element;
}

/**
 * Asks before something is done that is hard to undo: says what will happen, with a button that does it and one that does
 * not. `act` answers what went wrong, or nothing when it dealt with the rest.
 */
export function sure(
  page: Page,
  about: readonly (Node | string)[],
  label: string,
  act: () => Promise<string | undefined | void>,
  back: () => void,
  kind: "main" | "danger" = "danger",
): void {
  const [first, ...rest] = about.map((part) => (part instanceof HTMLUListElement ? part : h("p", {}, part)));
  page.instead(first!, ...rest, form([], label, act, kind), button("Go back, change nothing", back));
  say("");
}

/** A text that is shown once, such as a new key, with a button to copy it. */
export function once(page: Page, about: readonly (Node | string)[], secret: string, done: () => void): void {
  const [first, ...rest] = about.map((part) => h("p", {}, part));
  page.instead(
    first!,
    ...rest,
    h("p", {}, h("code", { class: "key" }, secret)),
    h(
      "div",
      { class: "row" },
      button(
        "Copy",
        async () => {
          const copied = await navigator.clipboard.writeText(secret).then(
            () => true,
            () => false,
          );
          say(copied ? "Copied." : "Your browser does not let this page copy. Select the text and copy it.");
        },
        "main",
      ),
      button("I have it, go on", done),
    ),
  );
  say("");
}

/** The strong text of a sentence: `bold(named(name))`. */
export const bold = (part: Node | string): HTMLElement => h("strong", {}, part);
/** A sentence of several parts. */
export const line = (...parts: (Node | string)[]): HTMLElement => h("span", {}, ...parts);
/** Whether nobody knows if the app did it: no answer came, the app failed on the way, or the answer cannot be read. */
export const uncertain = (answer: { ok?: boolean; status: number }): boolean => answer.ok !== true && (answer.status < 400 || answer.status >= 500);
