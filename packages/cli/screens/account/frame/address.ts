// Where people go after they sign in. The address can come from anyone (a link in an email, another site), so it is
// followed only when it is a page of this app.

const PAGE = "/account/";

/** The full address of `next` when it is a page of this app, else undefined. The API is not a page: opening it can change things. */
export function pageOfThisApp(next: string | null, origin: string): string | undefined {
  if (!next || !next.startsWith("/")) return undefined;
  let url: URL;
  let path: string;
  try {
    url = new URL(next, origin);
    path = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  if (url.origin !== origin) return undefined;
  // What the server would make of it: %61pi is api. A path that is encoded twice is nobody's page.
  const plain = path.toLowerCase().replace(/[/\\]+/g, "/");
  if (path.includes("%") || plain === "/api" || plain.startsWith("/api/")) return undefined;
  // The whole address, never the path alone: a path may start with // and would then name another site.
  return url.href;
}

/** The address of a screen; `next` is where to go once that screen is done. */
export function addressOf(screen: string, next?: string | null): string {
  return `${PAGE}${next ? `?next=${encodeURIComponent(next)}` : ""}#/${screen}`;
}

/** The screen an address names, and what follows it: `#/invite/abc` is "invite" and "abc". */
export function screenOf(hash: string): { name: string; rest: string } {
  const [name = "", ...rest] = hash.replace(/^#\/?/, "").split("/");
  return { name, rest: rest.join("/") };
}
