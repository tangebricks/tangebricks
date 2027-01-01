export const TEMPLATE = "reference-ai-saas";
/** The Worker's name in every trial account (APP in apps/trial-api/src/deploy-template.ts). */
export const WORKER = "tangebricks-trial";

/** The template's one Cron Trigger, which a temporary account refuses (apps/trial-api/test/template.node.test.ts checks it). */
export const CRON = "* * * * *";

/** What to do after a claim, for somebody who closed the tab. */
export const AFTER_CLAIM = "https://github.com/tangebricks/tangebricks/blob/main/docs/after-you-claim.md";

/** The backend's steps, always all eight and in this order. */
export const STEP_IDS = [
  "solve_challenge",
  "create_account",
  "create_database",
  "add_tables",
  "upload_files",
  "upload_app",
  "publish_address",
  "check_address",
] as const;
export type StepId = (typeof STEP_IDS)[number];

export const STEP_TEXT: Record<StepId, string> = {
  solve_challenge: "Solve the puzzle Cloudflare sets to stop abuse",
  create_account: "Create a temporary Cloudflare account",
  create_database: "Create the app's database",
  add_tables: "Add its tables",
  upload_files: "Upload its web page",
  upload_app: "Upload the app itself",
  publish_address: "Give it a web address",
  check_address: "Check that the address answers every time",
};

/** Why a start was refused. The form stays, so the person can try again. */
export const REFUSED: Record<string, { title: string; text: string }> = {
  address_limit: {
    title: "You have used your trials for now",
    text: "Each network can start only a few trials an hour. People who share your connection count too. Please try again in an hour.",
  },
  hourly_limit: { title: "Too many people are trying this right now", text: "We have reached our limit of trials for this hour. Please try again later." },
  bot_check_failed: { title: "The bot check did not pass", text: "Please do it once more, then start again." },
  terms_changed: { title: "Our terms have changed", text: "Reload this page to read the new ones, then start again." },
  lost: { title: "That trial did not start", text: "The trial service has no record of it. You can start again." },
  other: { title: "The trial could not start", text: "The trial service is having trouble. Please try again in a few minutes." },
};

export const FAILED: Record<string, { title: string; text: string }> = {
  busy: { title: "Cloudflare is not giving out trial accounts right now", text: "Nothing was created. Please try again later." },
  trials_off: { title: "Trials were just switched off", text: "Nothing was created. Please come back later." },
  address_not_ready: {
    title: "The app's address did not work in time",
    text: "The app was set up, but its new address did not answer reliably within five minutes. It disappears within an hour. You can start again.",
  },
  interrupted: {
    title: "The setup was interrupted",
    text: "Something stopped it part way through. Anything that was made disappears within an hour. You can start again.",
  },
  deploy_failed: {
    title: "The app could not be set up",
    text: "Something went wrong during the setup. Anything that was made disappears within an hour. You can start again.",
  },
};

/**
 * The privacy notice. Every line states what apps/trial-api really does; test/privacy-notice.node.test.ts fails when the
 * times in its code change. Change both together.
 */
export const PRIVACY_INTRO =
  "This page does not ask for your name or email address. The app asks for an email address when you sign in to it. This page sets no cookies of ours and has no analytics.";
export const PRIVACY: Array<[what: string, text: string]> = [
  [
    "Your network address",
    "We send it to Cloudflare's bot check and do not store it. To limit how many trials one network can start, we store a scrambled code made from it for about an hour. The bot check is Cloudflare's own and also looks at your browser, under Cloudflare's privacy policy.",
  ],
  [
    "Your acceptance",
    "When you accepted our terms and Cloudflare's documents, which version and which documents, and the trial's ID. We keep this for 90 days as a record. It has no name or address in it.",
  ],
  [
    "The way into your app",
    "Its address, the link to keep it, and the key that reads its sign-in codes. We store them encrypted so this page can show them to you. We delete them when you confirm that you have claimed the app, or when the trial ends, after 60 minutes at most.",
  ],
  ["Sign-in codes", "This page asks for them and we pass them on from your app, with the email address each one is for. We do not store them."],
  [
    "How the setup went",
    "The steps, their times and the result, until an hour after the trial ends. Short log lines with part of the trial's ID and results stay for up to 7 days, so we can find faults.",
  ],
  [
    "Recovery history",
    "The Cloudflare storage we use keeps a 30-day recovery history that we cannot switch off, so deleted entries can stay there that long. The way into your app cannot be read from it without the key in this browser tab, which we never store.",
  ],
  [
    "Requests to this page",
    "This page and its server run at Cloudflare, which handles your network address with every request. We keep no log of requests. Cloudflare's traffic and security reports can show us network addresses for a limited time, for example of a request it blocked.",
  ],
  ["In this tab", "Your browser keeps the trial's key, your app's address and how far you got until you close the tab."],
];
export const PRIVACY_APP =
  "What you type into the app is stored in the temporary Cloudflare account, not in ours. Cloudflare says it deletes that account after 60 minutes unless you claim it.";
