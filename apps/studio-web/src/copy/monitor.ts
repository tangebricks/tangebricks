// Story 11.6 (AD-10; EXPERIENCE.md Voice and Tone, Monitor): the plain words of the Monitor page, its health cards, its
// window switch and its tabs. Sentence case; plain words first and the technical term second; every empty state says
// what to do next.

export const MONITOR_COPY = {
  title: "Monitor",
  description: "How your app is doing where it runs: its health, its workflow runs and its logs.",
  loading: "Loading the environment's health",
  windowLabel: "Time window",
  windows: { "24h": "Last 24 hours", "7d": "Last 7 days" },
  cardsLabel: (env: string, window: string) => `${env} health, ${window.toLowerCase()}`,
  tabsLabel: "Monitor views",
  tabs: { runs: "Runs", logs: "Logs", failing: "Failing" },
  cards: {
    /** Story 13.4: a measure the summary doesn't carry: a dash, read out as "Unknown", never 0. */
    unknownValue: "—",
    unknownLabel: "Unknown",
    unknownDetail: "Studio didn't get this number for this window",
    requests: {
      title: "Requests",
      detail: (perMinute: string) => `${perMinute} a minute on average`,
      rare: "Under 0.1 a minute on average",
      /** Story 13.4: the count is there but the per-minute average is not: say so, never "0 a minute". */
      rateUnknown: "Average a minute unknown",
      none: "No requests in this window",
    },
    errors: {
      title: "Server errors",
      term: "5xx",
      detail: (percent: string) => `${percent}% of requests`,
      rare: "Under 0.1% of requests",
      none: "No requests in this window",
      ok: "None",
      some: "Some",
      failing: "Failing",
    },
    latency: {
      title: "Response time",
      term: "p95",
      unit: "ms",
      /** The value when there were no requests to time: a dash, not "0 ms". */
      empty: "–",
      /** Story 13.4: a percentile the summary lacks reads "unknown", never "0 ms". */
      detail: (p50: string | null, p99: string | null) => `p50 ${p50 === null ? "unknown" : `${p50} ms`} · p99 ${p99 === null ? "unknown" : `${p99} ms`}`,
      none: "No requests in this window",
    },
    failures: {
      title: "Workflow failures",
      detail: (total: string) => `of ${total} ${total === "1" ? "run" : "runs"}`,
      none: "No workflow runs in this window",
      ok: "None",
      some: "Some",
      failing: "Failing",
    },
    queues: {
      title: "Queues",
      unit: "waiting",
      detail: (queues: number, failed: string) =>
        `${queues === 1 ? "1 queue" : `${queues} queues`} · ${failed} ${failed === "1" ? "failed message" : "failed messages"}`,
      none: "No queue has reported yet",
      failed: "Failed messages",
    },
    database: {
      title: "Database",
      term: "D1",
      unit: (n: number) => (n === 1 ? "query" : "queries"),
      detail: (p95: string, errors: string) => `p95 ${p95} ms · ${errors} ${errors === "1" ? "error" : "errors"}`,
      none: "No queries in this window",
      errors: "Errors",
    },
  },
  partialTitle: "Cloudflare's analytics aren't in these numbers.",
  partialBody: "They come from what your app recorded itself, so requests Cloudflare answered before your app ran aren't counted. The cards show the rest.",
  /** Story 13.4: about health only, so it never contradicts the project's runs listed below it. */
  notDeployedTitle: (env: string) => `${env} isn't deployed, so there's no health data yet.`,
  notDeployedBody: (env: string) =>
    `Monitor shows how a deployed environment is doing: its requests, errors, speed, workflow failures, queues and database. Deploy to ${env} to start seeing them.`,
  deploy: (env: string) => `Deploy to ${env}`,
  sandboxTitle: "Monitor covers Preview and Production.",
  sandboxBody: "The sandbox is a short free trial on Studio's account and keeps no health data. Show Preview to see how it's doing.",
  showPreview: "Show Preview",
  /** The sandbox on the Logs tab: logs are kept for Preview and Production. */
  logsSandbox: "Logs are kept for Preview and Production. Show Preview to see its logs.",
  /** Story 11.8: the Logs tab. */
  logs: {
    label: (env: string) => `${env} logs`,
    redaction: "Secrets show as [REDACTED]: Studio removes them before a line is stored.",
    levelLabel: "Level",
    levels: { all: "All", error: "Error", warn: "Warning", info: "Info", debug: "Debug" },
    /** A line with no level word at all. */
    unknownLevel: "No level",
    filters: { workflow: "Workflow", run: "Run", node: "Step", workspace: "Workspace", brick: "Brick", q: "Search" },
    anyWorkflow: "All workflows",
    clearFilters: "Clear filters",
    showDetails: "Details",
    hideDetails: "Hide details",
    fields: "Fields",
    errorStack: "Error stack",
    chips: {
      /** Story 13.4: a run is named by its workflow, never by its run_ id. */
      run: (workflow: string | null) => (workflow ? `${workflow} run` : "This run"),
      runAction: (workflow: string | null) => (workflow ? `Replay this ${workflow} run` : "Replay this run"),
      node: (nodeId: string) => `step ${nodeId}`,
      nodeReplay: (nodeId: string) => `Replay the run on step ${nodeId}`,
      nodeFilter: (nodeId: string) => `Show only step ${nodeId}'s lines`,
      brick: (brickId: string) => `brick ${brickId}`,
      brickAction: (brickId: string) => `Show only brick ${brickId}'s lines`,
      workspace: (workspaceId: string) => `workspace ${workspaceId}`,
      workspaceAction: (workspaceId: string) => `Show only workspace ${workspaceId}'s lines`,
    },
    emptyTitle: "No logs yet.",
    emptyBody: "Lines show here once your app logs something in this environment: a request, a workflow step, an error. Open Workflows to test one.",
    emptyFilteredTitle: "No lines match.",
    emptyFilteredBody: "Try another level, workflow, run, step or search.",
    newest: (count: number) => `Showing the newest ${count === 1 ? "line" : `${count} lines`}.`,
    count: (count: number) => `${count} ${count === 1 ? "line" : "lines"}`,
  },
  /** The sandbox on the Runs and Failing tabs: the runs API covers Preview and Production. */
  runsSandbox: "Runs are listed for Preview and Production. Show Preview to see the project's runs.",
  /** The runs API keeps no environment on a run yet: Runs and Failing list the project's runs. */
  projectWide: "Runs from Preview and Production, until runs are kept per environment.",
  /** Under a runs table when the server holds more than its first page. */
  latest: (count: number) => `Showing the latest ${count === 1 ? "run" : `${count} runs`}.`,
  /** Story 11.7: the Runs tab. */
  runs: {
    // The runs API lists the project's runs whatever the environment, so the table is not named after one.
    label: "Workflow runs",
    filters: { status: "Status", workflow: "Workflow", trigger: "Started by", since: "Time" },
    anyStatus: "All",
    anyWorkflow: "All workflows",
    anyTrigger: "All",
    anyTime: "Last 14 days",
    columns: { status: "Status", workflow: "Workflow", trigger: "Started by", when: "When", duration: "Duration", run: "Run" },
    /** Story 13.4: a run is named by its workflow and its time, never by its id. */
    runLabel: (workflow: string, when: string) => (when ? `${workflow} run, ${when.toLowerCase()}` : `${workflow} run`),
    replay: "Replay",
    openRun: (workflow: string, when: string) => (when ? `Replay the ${workflow} run, ${when.toLowerCase()}` : `Replay the latest failed ${workflow} run`),
    /** A run's workflow that the project's list doesn't have (removed, or not loaded). */
    unknownWorkflow: "Unknown workflow",
    emptyTitle: "No runs yet.",
    emptyBody: "Runs show here once a workflow runs, from a trigger or a test. Open Workflows to test one.",
    openWorkflows: "Open Workflows",
    emptyFilteredTitle: "No runs match.",
    emptyFilteredBody: "Try another status, workflow, trigger or time.",
    clearFilters: "Show all runs",
  },
  /** Story 11.7: the Failing tab. */
  failing: {
    workflowsLabel: "Failing workflows",
    workflowsBody: (window: string) => `The 5 workflows with the most failed runs, ${window.toLowerCase()}.`,
    runsLabel: "Failed runs",
    runsBody: (window: string) => `The latest failed runs, ${window.toLowerCase()}, newest first.`,
    columns: { workflow: "Workflow", failed: "Failed runs", last: "Last failed run", when: "When", trigger: "Started by", run: "Run" },
    showRuns: (workflow: string) => `Show failed runs of ${workflow}`,
    nothingTitle: "Nothing is failing.",
    nothingBody: (window: string) => `No workflow run failed ${window.toLowerCase()}. Runs lists every run.`,
    showAllRuns: "Show all runs",
    noHealth:
      "Failing workflows come from a deployed environment's health, so they show here once this environment is deployed. The failed runs below are the project's, from Preview and Production.",
  },
} as const;

/** Story 11.9: Overview's failing workflows, each linking to its failed runs in Monitor. */
export const MONITOR_LINKS_COPY = {
  failingTitle: (workflow: string, count: number) => `${workflow} failed ${count === 1 ? "once" : `${count} times`} in the last 24 hours.`,
  failingBody: "Its failed runs and their errors are in Monitor.",
  failingLink: (workflow: string) => `Show failed runs of ${workflow} in Monitor`,
  failingLinkText: "Show failed runs",
} as const;
