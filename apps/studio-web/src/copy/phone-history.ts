// Story 12.9: the phone History's words (EXPERIENCE.md History; Form factor: the phone is read-only, so every place the
// desktop page offers an action says where to do it instead).

export const PHONE_HISTORY_COPY = {
  title: "History",
  description: "Every change to your app and every deploy, newest first.",
  loading: "Loading the history",
  listLabel: "Changes and deploys",
  error: "Studio couldn't load the history.",
  filters: {
    label: "Filters",
    type: "Type",
    time: "Time",
    author: "Author",
    clear: "Clear filters",
    types: [
      { value: undefined, label: "All" },
      { value: "changes", label: "Changes" },
      { value: "deploys", label: "Deploys" },
    ],
    times: [
      { value: undefined, label: "Any time" },
      { value: "24h", label: "24 hours" },
      { value: "7d", label: "7 days" },
      { value: "30d", label: "30 days" },
    ],
    anyone: "Anyone",
  },
  empty: {
    title: "Every change to your app and every deploy shows here.",
    body: "Change something on a computer, or accept a suggested change in the Inbox, and it appears here.",
    overview: "Go to Overview",
  },
  emptyFiltered: "Nothing in the history matches these filters.",
  older: (n: number) => `Studio shows the latest ${n} ${n === 1 ? "change" : "changes"} and the deploys made since then. Older history isn't listed here.`,
  retention: {
    title: "Data retention settings",
    body: "How long runs and logs are kept is set on a computer.",
    link: "Open on desktop",
  },
  back: "Back to History",
  changed: "What this changed",
  changedLoading: "Loading what this changed",
  changedError: "Studio couldn't work out what this changed.",
  latest: "Latest",
  missing: {
    title: "This change no longer exists.",
    body: "It may be older than the history Studio shows. Go back to History and pick another change.",
  },
  desktop: {
    title: "Open on desktop",
    undo: "Undoing this change is done on a computer. Open this link there to undo it.",
    revert: "Going back to this revision, or comparing it with another, is done on a computer. Open this link there.",
    linkLabel: "This revision's link",
  },
  deploy: {
    to: (env: string) => `To ${env}`,
    showRevision: (n: number) => `Show revision ${n}`,
  },
} as const;
