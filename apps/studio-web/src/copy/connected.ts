import type { ConnectedWindow } from "../navigation.ts";

// Story 11.19 (AD-10; EXPERIENCE.md Voice and Tone): the plain words of the Connected apps page. An existing app that
// runs bricks moves onto them one route group at a time; the page shows each group's state, traffic and errors. The
// status key and the analytics token are secrets: Studio keeps them, the browser never reads them back, and replacing
// one says plainly that the one on file stops being used.

/** What the overview's `status.error` codes mean (the app's status endpoint could not be read). */
export const STATUS_ERROR_TEXT: Record<string, string> = {
  STATUS_UNAVAILABLE: "The app's status endpoint did not answer. Check the base URL, the status key, and that the app mounts the endpoint.",
  STATUS_REFUSED: "Refused: the status URL, or a redirect from it, points at a private or local address.",
  STATUS_INVALID: "The status endpoint answered with something that is not the documented status shape.",
  STATUS_TOO_LARGE: "The status endpoint's answer is larger than 64 KB.",
  STATUS_KEY_UNREADABLE: "Studio could not read the stored status key. Enter it again with Replace key or token; the app and its flip dates stay.",
};

/** What the overview's `traffic.error` codes mean (Analytics Engine could not be read). */
export const TRAFFIC_ERROR_TEXT: Record<string, string> = {
  ANALYTICS_FORBIDDEN: "The Cloudflare token cannot read Analytics Engine. Give it the Account Analytics: Read permission.",
  ANALYTICS_UNAVAILABLE: "Cloudflare's Analytics Engine did not answer. Try refreshing in a minute.",
  TOKEN_UNAVAILABLE:
    "The Cloudflare token for this app was revoked or removed. Choose an active token with Replace key or token; the app and its flip dates stay.",
  ANALYTICS_TOO_LARGE: "Analytics Engine answered with more than 1 MB. The dataset has too many distinct route groups to show.",
  INVALID_DATASET: "The stored dataset name is not valid.",
  GUARD_REFUSED: "Studio refused to send the query.",
};

const WINDOW_WORDS: Record<ConnectedWindow, string> = { "24h": "24 hours", "7d": "7 days", "30d": "30 days" };

export const CONNECTED_COPY = {
  title: "Connected apps",
  description: "Existing apps moving onto bricks one route group at a time, with each group's state, traffic and errors.",
  noOrg: "Choose an organization to see its connected apps.",
  listLabel: "Connected apps",
  loading: "Loading the connected apps",
  emptyTitle: "No connected apps yet",
  emptyBody:
    "Connect an app you already run to watch it move onto bricks: which route groups answer from bricks, shadow or the app, and how each one's errors compare.",
  emptyReadOnlyBody: "An owner, admin or builder connects an app you already run; you can then follow its move onto bricks here.",
  pickTitle: "Choose an app",
  pickBody: "Pick an app on the left to see its migration timeline.",
  goneTitle: "That app is not connected any more",
  goneBody: "It was removed, or the link names an app in another organization. Pick one from the list.",
  secondary: (app: { baseUrl: string; dataset: string; statusKeyHint: string }) => `${app.baseUrl} · dataset ${app.dataset} · key ${app.statusKeyHint}`,
  readOnlyTitle: "You can see the connected apps, not change them",
  overviewLoading: "Loading the overview",
  timelineHeading: (name: string) => `Migration timeline: ${name}`,
  windowLabel: "Traffic window",
  windows: WINDOW_WORDS,
  refresh: "Refresh",
  refreshing: "Refreshing…",
  bricksInUse: "Bricks in use",
  noBricks: "None reported.",
  statusUnreadable: "The app's status could not be read",
  statusFallback: (code: string) => `The status endpoint could not be read (${code}).`,
  trafficUnreadable: "Traffic could not be read",
  trafficFallback: (code: string) => `Traffic could not be read (${code}).`,
  timelineLabel: (name: string, window: ConnectedWindow) => `Route groups of ${name}, over the last ${WINDOW_WORDS[window]}`,
  timelineEmptyTitle: "No route groups yet",
  timelineEmptyBody: "The switch names none and no traffic was counted in this window.",
  columns: { group: "Group", state: "State", share: "Traffic share", errors: "Error rate" },
  states: { brick: "On bricks", shadow: "Shadow", app: "App", unknown: "Unknown" },
  requests: (count: number) => `${count.toLocaleString("en-US")} ${count === 1 ? "request" : "requests"}`,
  facts: { baseUrl: "Base URL", dataset: "Analytics Engine dataset", key: "Status key on file", connected: "Connected" },

  add: "Add app",
  addTitle: "Connect an existing app",
  addDescription:
    "Studio reads the app's status endpoint with its status key, and its route-handler traffic from Analytics Engine with a Cloudflare token from this organization's vault. Neither the key nor the token is ever sent back to your browser.",
  addSection: "The app",
  secretsSection: "How Studio reads it",
  name: "Name",
  baseUrl: "Base URL",
  baseUrlHelper: "The app's https address, such as https://app.example.",
  statusKey: "Status key",
  statusKeyHelper: "The key the app's status endpoint accepts. Studio stores it encrypted; it is never shown again.",
  dataset: "Analytics Engine dataset",
  datasetHelper: "Lower-case letters, digits and underscores, starting with a letter.",
  token: "Cloudflare token",
  tokenHelper: "An active token from this organization's vault, with Account Analytics: Read.",
  noTokenTitle: "Save an analytics token first",
  noTokenBody: "It needs only Account Analytics: Read on the account that holds the app's dataset.",
  addToken: "Add an analytics token",
  connect: "Connect app",
  cancel: "Cancel",
  addFailed: "The app was not connected",
  required: (what: string) => `Enter the ${what.toLowerCase()}.`,
  baseUrlInvalid: "Enter an https address, such as https://app.example.",
  datasetInvalid: "Use lower-case letters, digits and underscores, starting with a letter.",
  tokenMissing: "Choose a token, or add an analytics token first.",
  added: (name: string) => `Connected ${name}.`,

  tokenTitle: "Add an analytics token",
  tokenDescription:
    "Make a Cloudflare API token with only Account Analytics: Read on the account that holds the app's dataset. It is stored encrypted in this organization's vault and is not used for deploys.",
  accountId: "Cloudflare account ID",
  accountIdHelper: "The 32-character account ID.",
  accountIdInvalid: "Enter the 32-character account ID (letters a to f and digits).",
  accountName: "Account name (optional)",
  tokenValue: "Analytics token",
  tokenValueHelper: "Paste it once. Studio stores it encrypted and never shows it again.",
  tokenValueInvalid: "Paste the whole token (at least 8 characters).",
  saveToken: "Save analytics token",
  tokenFailed: "The token was not saved",
  tokenSaved: (name: string) => `Saved the analytics token for ${name}.`,

  replace: "Replace key or token",
  replaceTitle: (name: string) => `Replace the key or token for ${name}`,
  replaceDescription: "Replace the status key, the analytics token, or both. A field left empty keeps what is on file. The app and its flip dates stay.",
  replaceKeySection: "Status key",
  newStatusKey: "New status key",
  keyOnFile: (hint: string) => `Key on file: ${hint}. Leave empty to keep it.`,
  replaceKeyWarning:
    "When you replace it, Studio stops using the key on file at once and keeps no copy of it. The app must already accept the new key, or its status can't be read.",
  replaceTokenSection: "Analytics token",
  replaceToken: "Analytics token (from the vault)",
  keepToken: "Keep the current token",
  analyticsOnly: " · analytics only",
  current: " (current)",
  replaceTokenHelper: "Studio reads traffic with the chosen token from now on. The old token stays in the vault until you revoke it.",
  replaceEmpty: "Enter a new status key, choose another token, or both.",
  replaceSubmit: "Replace",
  replaceFailed: "Nothing was replaced",
  replaced: (hint: string) => `Replaced. Key on file: ${hint}.`,
  tokensFailed: "The Cloudflare tokens could not be loaded",
  close: "Close",

  remove: "Remove",
  removeTitle: (name: string) => `Remove ${name}?`,
  removeBody: (name: string) =>
    `Studio stops reading ${name}'s status and traffic and deletes its stored status key. The app itself keeps running; connect it again to follow it.`,
  removeConfirm: (name: string) => `Remove ${name}`,
  removed: (name: string) => `Removed ${name}.`,
  actionsLabel: (name: string) => `Actions for ${name}`,
} as const;
