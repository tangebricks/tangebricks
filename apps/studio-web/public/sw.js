// Story 12.6 (architecture AD-8; EXPERIENCE.md Notifications phase 2): Studio's service worker. Plain JavaScript, no
// build step. It exists only for web push: it never caches anything and has no fetch handler, so pages and API answers
// always come from the network.
//
// - push: the payload is exactly { title, url } (12.7's payload builder). Anything else is ignored. The notification
//   shows the title only (no body: the payload never carries the item's words) and keeps the link in its data. One tag
//   per project, so a newer push for the same project replaces the older notification instead of stacking.
// - notificationclick: opens only a same-origin Studio deep link (/p/<project>/inbox or /p/<project>/inbox/<item>). An
//   open tab already on that link is focused; a Studio tab already on an Inbox page is moved there (an Inbox page holds
//   no unsaved edits); otherwise a new window opens it, so a tab with work in it is never navigated away. A link to any other origin or path is
//   never opened. The page fetches the item itself, after sign-in.
// - pushsubscriptionchange: the browser rotated the subscription; it is renewed with the same key, and the page sends
//   the new one to Studio the next time it loads (push-subscribe.ts refresh).
// - Updates: a new sw.js installs and activates at once (skipWaiting, clients.claim). It holds no cache and no state,
//   so taking over mid-session is safe and nobody is left on an old version. The page registers it with
//   updateViaCache "none" and the host serves it with Cache-Control: no-cache.

const TITLE_MAX = 120;
const URL_MAX = 512;
const DEEP_LINK = /^\/p\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/inbox(?:\/([A-Za-z0-9][A-Za-z0-9_:.-]{0,127}))?$/;

/** The same-origin deep link a payload or a notification names, as an absolute URL, or null. */
function deepLink(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > URL_MAX) return null;
  let url;
  try {
    url = new URL(value, self.location.origin);
  } catch {
    return null;
  }
  if (url.origin !== self.location.origin) return null;
  const match = DEEP_LINK.exec(url.pathname);
  if (!match) return null;
  return { href: `${self.location.origin}${url.pathname}`, project: match[1] };
}

/** The push payload if it is exactly { title, url } with a plain title and a Studio deep link; otherwise null. */
function readPayload(data) {
  if (!data) return null;
  let body;
  try {
    body = data.json();
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== "title" || keys[1] !== "url") return null;
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (title.length === 0 || title.length > TITLE_MAX) return null;
  const link = deepLink(body.url);
  if (!link) return null;
  return { title, link };
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const payload = readPayload(event.data);
  if (!payload) return;
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      tag: `studio-project:${payload.link.project}`,
      data: { url: payload.link.href },
    }),
  );
});

/** The tab shows an Inbox page (/p/<project>/inbox...), which holds no edits a navigation could lose. */
function onInboxPage(client) {
  try {
    return DEEP_LINK.test(new URL(client.url).pathname);
  } catch {
    return false;
  }
}

async function openDeepLink(href) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const studio = windows.filter((client) => {
    try {
      return new URL(client.url).origin === self.location.origin;
    } catch {
      return false;
    }
  });
  const exact = studio.find((client) => client.url === href);
  if (exact) return exact.focus();
  for (const client of studio.filter(onInboxPage)) {
    if (typeof client.navigate !== "function") continue;
    try {
      const moved = await client.navigate(href);
      if (moved) return moved.focus();
    } catch {
      // Not controlled by this worker: try the next tab, then a new window.
    }
  }
  return self.clients.openWindow(href);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  const link = deepLink(data && typeof data === "object" ? data.url : null);
  if (!link) return;
  event.waitUntil(openDeepLink(link.href));
});

self.addEventListener("pushsubscriptionchange", (event) => {
  const key = event.oldSubscription && event.oldSubscription.options ? event.oldSubscription.options.applicationServerKey : null;
  if (!key) return;
  event.waitUntil(self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch(() => undefined));
});
