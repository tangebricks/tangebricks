// Story 13.1 (audit P0-1): the words of the promote sheet, which moves a running sandbox to the person's own Cloudflare
// account. Only what the promote answer reports is claimed: no times, prices or lock-in, and no product domain.

export const PROMOTE_COPY = {
  title: "Move the sandbox to your Cloudflare account",
  description: "Studio deploys the sandbox's build to your own Cloudflare account, then removes the sandbox.",
  accountTitle: "Cloudflare account",
  token: "API token",
  tokenHelper: "A token that can edit Workers scripts, D1 and Queues. Leave it empty to use the account this project already deploys to.",
  accountId: "Account ID",
  accountIdHelper: "Needed when the token reaches more than one account.",
  accountName: "Account name",
  accountNameHelper: "Optional. How Studio names this account.",
  cancel: "Cancel",
  move: "Move to my account",
  moving: "Moving the sandbox",
  done: "Done",
  failed: "The sandbox wasn't moved",
  movedTitle: "The sandbox's build now runs in your Cloudflare account",
  reused: "Studio deployed the sandbox's build as it was.",
  rebuilt: "Studio built it again for your account.",
  removed: { true: "The sandbox was removed.", false: "The sandbox is still running.", unknown: "Studio couldn't tell whether the sandbox was removed." },
  buildTitle: "Build",
  sandboxBuild: "Sandbox build",
  accountBuild: "Build in your account",
  sandboxRemoved: "Sandbox removed",
  removedWord: { true: "Yes", false: "No", unknown: "Unknown" },
  url: "Address",
} as const;
