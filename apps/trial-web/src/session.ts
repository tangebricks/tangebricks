// What this tab remembers, so a reload does not lose the trial. The claim link is never part of it.

const NAME = "tangebricks-trial";

export interface Session {
  /** Opens the trial at the backend. Gone once the app is claimed. */
  key?: string;
  /** When the start was sent. */
  sentAt: number;
  /** The backend has answered for this trial at least once. */
  known?: boolean;
  /** The app's address, kept because the backend deletes its copy. */
  appUrl?: string;
  /** Cloudflare refused AI for this app, so it was set up without it. */
  aiOff?: boolean;
  /** The visitor said the app is in their account now. */
  claimed?: boolean;
}

export const newKey = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace("=", "");

export function loadSession(): Session | null {
  try {
    const session = JSON.parse(sessionStorage.getItem(NAME) ?? "null") as Session | null;
    return session && (session.key || session.claimed) ? session : null;
  } catch {
    return null;
  }
}

/** False when the browser refuses storage: the trial then lives only as long as the page does. */
export function saveSession(session: Session | null): boolean {
  try {
    if (session) sessionStorage.setItem(NAME, JSON.stringify(session));
    else sessionStorage.removeItem(NAME);
    return true;
  } catch {
    return false;
  }
}
