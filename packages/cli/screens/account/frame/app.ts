// The frame: which screen is shown, who is signed in, and what happens when that changes.
import type { ApiAnswer } from "../../client/api.ts";
import { settings } from "../settings.ts";
import { addressOf, pageOfThisApp, screenOf } from "./address.ts";
import { api, ask, isSignedOut, useWorkspace, words } from "./api.ts";
import { button, h, linkTo, say, text } from "./ui.ts";

export interface Person {
  id: string;
  email: string | null;
  displayName: string | null;
}

/** What a screen gets. */
export interface Page {
  /** Puts parts on the screen. Does nothing once the person has gone to another screen. */
  add(...parts: Node[]): void;
  /** Takes everything off but the heading, to show the next step. */
  clear(): void;
  /** Whether this screen is still the one shown; ask after every wait before you do more. */
  shown(): boolean;
  /** The signed-in person. On a screen for everyone it can be null. */
  person: Person | null;
  /** What follows the screen's name in the address: "abc" for `#/invite/abc`. */
  rest: string;
}

export interface Screen {
  /** Its address: `/account/#/<name>`. */
  name: string;
  /** The heading, and the title of the browser's tab. */
  title: string;
  /** "signed-in" sends everyone else to the sign-in screen, and back here afterwards. */
  for: "everyone" | "signed-in";
  show(page: Page): Promise<void> | void;
}

export interface ScreenGroup {
  screens: Screen[];
  /** The group's links on the first screen (`/account/`). */
  links?: Array<{ screen: string; label: string; about: string }>;
  /**
   * For links that bring a secret after the # (`/account/#reset-token=...`): keep it in memory and answer the screen to
   * show. The frame then takes it out of the address.
   */
  arrive?(hash: URLSearchParams, search: URLSearchParams): string | undefined;
}

let groups: readonly ScreenGroup[] = [];
let person: Person | null = null;
/** Counts the screens shown, so that a slow answer never writes on the next screen. */
let turn = 0;
/** Said on the next screen. */
let notice = "";

const next = () => new URLSearchParams(window.location.search).get("next");
/** Where the person is now, as a `next`. */
const here = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

/** Goes to a screen. `words` are said there; `then` is where to go once it is done (kept from the address when left out). */
export function go(screen: string, words = "", then: string | null = next()): void {
  notice = words;
  window.history.pushState(null, "", addressOf(screen, then));
  void render();
}

/** Like `go`, for a screen the person cannot see now: the browser's back button does not lead to it again. */
function sendTo(screen: string, words: string, then: string | null): void {
  notice = words;
  window.history.replaceState(null, "", addressOf(screen, then));
  void render();
}

/** After a sign-in: to where the person wanted to go, or to the page in settings.ts. */
export function signedIn(): void {
  const target = pageOfThisApp(next(), window.location.origin) ?? new URL(settings.afterSignIn, window.location.origin).href;
  window.location.replace(target);
  // The same address again loads nothing by itself.
  if (target === window.location.href) void render();
}

/** The session is over: sign in, then come back to this screen. */
export function sessionEnded(): void {
  person = null;
  useWorkspace(undefined);
  sendTo("sign-in", "You were signed out. Sign in to go on.", here());
}

/** For a change that wants a fresh sign-in: signs out, then in again, then back to this screen. */
export function signInAgain(why: string): Node[] {
  return [
    text(why),
    button(
      "Sign in again",
      async () => {
        const back = here();
        const answer = await ask(api.post("/api/auth/logout"));
        if (!answer.ok && !isSignedOut(answer.status, answer.error)) return say(words(answer));
        person = null;
        useWorkspace(undefined);
        go("sign-in", "Sign in again to go on.", back);
      },
      "main",
    ),
  ];
}

export async function signOut(): Promise<void> {
  const answer = await ask(api.post("/api/auth/logout"));
  if (!answer.ok && !isSignedOut(answer.status, answer.error)) return say(`You are still signed in. ${words(answer)}`);
  person = null;
  useWorkspace(undefined);
  go("sign-in", "You are signed out.", null);
}

const whoIsIt = () => ask(api.get("/api/auth/me"));

/**
 * Ask before every change: is the person this screen shows still the one signed in? Another tab can have signed in
 * somebody else. When not, the page starts again and the answer is false.
 */
export async function stillYou(): Promise<boolean> {
  const answer = await whoIsIt();
  if (answer.ok && answer.data.user.id === person?.id) return true;
  if (answer.ok) window.location.reload();
  else if (isSignedOut(answer.status, answer.error)) sessionEnded();
  else say(words(answer));
  return false;
}

/**
 * Loads what a screen shows: says "Loading", then answers the data. When it fails it says why, with a button to try
 * again, and answers undefined. A session that ended goes to the sign-in screen. What was said before is said again.
 */
export async function load<T>(page: Page, call: () => Promise<ApiAnswer<T>>, own: Record<string, string> = {}): Promise<T | undefined> {
  const said = document.getElementById("status")?.textContent ?? "";
  say("Loading…");
  const answer = await ask(call());
  if (!page.shown()) return undefined;
  say(said);
  if (answer.ok) return answer.data;
  if (isSignedOut(answer.status, answer.error)) sessionEnded();
  else page.add(failed(words(answer, own)));
  return undefined;
}

const failed = (why: string) =>
  h(
    "div",
    { class: "problem", role: "alert" },
    text(why),
    button("Try again", () => render(), "main"),
  );

function firstScreen(): Screen {
  return {
    name: "",
    title: "Your account",
    for: "signed-in",
    show(page) {
      page.add(text(`You are signed in as ${page.person?.email ?? page.person?.displayName ?? "a user"}.`));
      const links = groups.flatMap((group) => group.links ?? []);
      page.add(
        h("ul", { class: "links" }, ...links.map(({ screen, label, about }) => h("li", {}, linkTo(screen, label), h("p", { class: "hint" }, about)))),
        button("Sign out", signOut),
      );
    },
  };
}

/** A link that brought a secret: its group keeps it, and the address loses it before anything else happens. */
function arrivals(): void {
  const hash = window.location.hash.startsWith("#/") ? "" : window.location.hash.slice(1);
  const search = new URLSearchParams(window.location.search);
  for (const group of groups) {
    const screen = group.arrive?.(new URLSearchParams(hash), search);
    if (screen !== undefined) return window.history.replaceState(null, "", addressOf(screen, search.get("next")));
  }
}

async function render(): Promise<void> {
  const mine = ++turn;
  arrivals();
  const { name, rest } = screenOf(window.location.hash);
  const screens = [firstScreen(), ...groups.flatMap((group) => group.screens)];
  const screen = screens.find((one) => one.name === name);
  const main = document.getElementById("main")!;
  const heading = h("h1", { tabindex: "-1" }, screen?.title ?? "This page does not exist");
  main.replaceChildren(heading);
  document.title = `${heading.textContent} · ${settings.name}`;
  const said = notice;
  notice = "";
  say(said || "Loading…");
  if (mine > 1) heading.focus();
  const page: Page = {
    add: (...parts) => page.shown() && main.append(...parts),
    clear: () => page.shown() && main.replaceChildren(heading),
    shown: () => mine === turn,
    person: null,
    rest,
  };
  if (!screen) {
    say("");
    return page.add(h("p", {}, linkTo("", "Go to your account")));
  }
  const answer = await whoIsIt();
  if (!page.shown()) return;
  if (answer.ok) person = answer.data.user;
  else if (isSignedOut(answer.status, answer.error)) person = null;
  else {
    say("");
    return page.add(failed(words(answer)));
  }
  page.person = person;
  const account = document.getElementById("account");
  if (account) account.hidden = !person || name === "";
  if (!person && screen.for === "signed-in") return sendTo("sign-in", said, window.location.hash.length > 2 ? here() : next());
  say(said);
  await screen.show(page);
}

export function start(all: readonly ScreenGroup[]): void {
  groups = all;
  const home = document.getElementById("home");
  if (home) {
    home.textContent = settings.name;
    home.setAttribute("href", settings.home);
  }
  window.addEventListener("hashchange", () => void render());
  window.addEventListener("popstate", () => void render());
  // The browser can show a page as it was before the person signed out.
  window.addEventListener("pageshow", (event) => event.persisted && window.location.reload());
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || !person) return;
    const before = turn;
    const answer = await whoIsIt();
    if (turn !== before) return;
    if (answer.ok && answer.data.user.id !== person?.id) window.location.reload();
    else if (!answer.ok && isSignedOut(answer.status, answer.error)) sessionEnded();
  });
  void render();
}
