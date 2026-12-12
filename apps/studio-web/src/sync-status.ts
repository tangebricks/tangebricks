import type { SyncStatus } from "./types.ts";

// Story 7.9: honest sync status. Studio is Offline when it cannot reach its server, Saving while one of the builder's
// own changes is on its way, and Saved otherwise. The connection side lives here, in one monitor fed by the real
// signals: the project WebSocket (useLiveProjectSync), the browser's `offline`/`online` events (listened to here, once,
// for the life of the page) and Studio's own API requests (studioFetch in api.ts).
//
// Offline holds when any of these does (review pass 1):
//   (a) the browser says it is offline;
//   (b) the project socket has been down for OFFLINE_AFTER_MS or more, with no HTTP answer from Studio's server since
//       it went down;
//   (c) a Studio request failed at the network level (no HTTP response) while the socket was not open, with no HTTP
//       answer since.
// A socket frame, or any HTTP answer (a 5xx too: an answer is not offline), ends (b) and (c) and restarts (b)'s clock.
// A socket counts as up again only after a frame or after staying open for OFFLINE_AFTER_MS, so a socket that opens and
// drops again keeps its "down since" time: a flapping server shows Offline. A request failure while the socket is open
// is ignored, so one blocked fetch never shows Offline on a healthy connection. The "down since" time survives a project
// switch (the next project's socket inherits it until it is really up); sign-out resets everything.
// syncStatusOf turns the monitor's answer and the save state into the one status the environment chip and the offline
// banner read (store.ts keeps it).

/** How long the socket must be down before Studio says Offline: inside the 5s the story allows. */
export const OFFLINE_AFTER_MS = 4_000;

export interface ConnectionMonitor {
  /** The project socket opened (or reopened). It counts as up after a frame or OFFLINE_AFTER_MS open. */
  socketOpened(): void;
  /** The project socket closed; Studio is reconnecting. */
  socketClosed(): void;
  /** There is no project socket now (project switch, no project open). The "down since" time is kept. */
  socketGone(): void;
  /** A frame arrived on the project socket: the server is reachable and the socket is up. */
  frame(): void;
  /** A Studio request got an HTTP answer, of any status. */
  answered(): void;
  /** A Studio request failed at the network level (no HTTP response). Ignored while the socket is open. */
  requestFailed(): void;
  /** The browser's `offline` (true) and `online` (false) events. */
  setBrowserOffline(offline: boolean): void;
  /** Forgets everything (sign-out); the browser's state is read again. */
  reset(): void;
  isOffline(): boolean;
  /** Called whenever isOffline() changes; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export interface MonitorClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const REAL_CLOCK: MonitorClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** What the browser says now: offline only when it says so. */
function browserSaysOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export function createConnectionMonitor(clock: MonitorClock = REAL_CLOCK, browserOfflineAtStart = false): ConnectionMonitor {
  let browserOffline = browserOfflineAtStart;
  let socket: "none" | "open" | "down" = "none";
  /** When the socket went down, until it is really up again (a frame, or OFFLINE_AFTER_MS open). */
  let downSince: number | null = null;
  /** When the current socket opened, while it is open. */
  let openedAt: number | null = null;
  let requestDown = false;
  let offline = false;
  let timer: unknown = null;
  const listeners = new Set<() => void>();

  const set = (next: boolean) => {
    if (next === offline) return;
    offline = next;
    for (const listener of listeners) listener();
  };
  const update = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    const now = clock.now();
    if (socket === "open" && openedAt !== null && now - openedAt >= OFFLINE_AFTER_MS) {
      // Open long enough to count as up.
      downSince = null;
      requestDown = false;
    }
    set(browserOffline || requestDown || (downSince !== null && now - downSince >= OFFLINE_AFTER_MS));
    // Look again when (b) starts to hold, or when an open socket has stayed open long enough to count as up.
    let due = Number.POSITIVE_INFINITY;
    if (downSince !== null && now - downSince < OFFLINE_AFTER_MS) due = downSince + OFFLINE_AFTER_MS;
    if ((downSince !== null || requestDown) && socket === "open" && openedAt !== null) due = Math.min(due, openedAt + OFFLINE_AFTER_MS);
    if (due !== Number.POSITIVE_INFINITY) timer = clock.setTimeout(update, Math.max(0, due - now));
  };

  return {
    socketOpened() {
      socket = "open";
      openedAt = clock.now();
      update();
    },
    socketClosed() {
      if (socket !== "down" && downSince === null) downSince = clock.now();
      socket = "down";
      openedAt = null;
      update();
    },
    socketGone() {
      socket = "none";
      openedAt = null;
      update();
    },
    frame() {
      downSince = null;
      requestDown = false;
      update();
    },
    answered() {
      requestDown = false;
      // The server answered: restart (b)'s clock; with no socket to wait for, there is nothing left to time.
      if (downSince !== null) downSince = socket === "none" ? null : clock.now();
      update();
    },
    requestFailed() {
      if (socket === "open") return;
      requestDown = true;
      update();
    },
    setBrowserOffline(next) {
      browserOffline = next;
      update();
    },
    reset() {
      socket = "none";
      downSince = null;
      openedAt = null;
      requestDown = false;
      browserOffline = browserSaysOffline();
      update();
    },
    isOffline: () => offline,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Studio's one connection monitor. */
export const connection = createConnectionMonitor(REAL_CLOCK, browserSaysOffline());

// The browser's word, heard for the life of the page, so it never goes stale while the shell is not mounted.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("offline", () => connection.setBrowserOffline(true));
  window.addEventListener("online", () => connection.setBrowserOffline(false));
}

/** A request that failed without any HTTP response: fetch rejects with a TypeError (an abort is not one). */
export function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError;
}

// Saves made outside the store's commit path (import, retention settings, pins) count as Saving while in flight.
let pendingSaves = 0;
const saveListeners = new Set<() => void>();

export function pendingSaveCount(): number {
  return pendingSaves;
}

export function onPendingSavesChange(listener: () => void): () => void {
  saveListeners.add(listener);
  return () => saveListeners.delete(listener);
}

/** Runs one save, counting it as pending until it settles. */
export async function trackSave<T>(work: () => Promise<T>): Promise<T> {
  pendingSaves += 1;
  for (const listener of saveListeners) listener();
  try {
    return await work();
  } finally {
    pendingSaves -= 1;
    for (const listener of saveListeners) listener();
  }
}

/** The one sync status: Offline wins, then Saving while a change is in flight, else Saved. */
export function syncStatusOf(offline: boolean, saving: boolean): SyncStatus {
  if (offline) return "Offline";
  return saving ? "Saving" : "Saved";
}
