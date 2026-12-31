// Story 16.8: the words of the pages where a person downloads their data or deletes their account, and an owner does so with
// an organization. They promise only what the server does (docs/export-your-data.md, docs/sign-up-controls.md).
import { countOf } from "./count.ts";

const DOCS = "https://github.com/tangebricks/tangebricks/blob/main/docs";

const APPS_KEEP_RUNNING =
  "Apps in your own Cloudflare account keep running, with their databases and files. Studio doesn't touch them. Delete them in Cloudflare if you don't want them any more.";

export const ACCOUNT_COPY = {
  menuItem: "Your account",
  title: "Your account",
  back: "Back to Studio",
  openAccount: "Download your data or delete your account",
  who: { heading: "Who you are", name: "Name", email: "Email address" },
  organizations: {
    heading: "Your organizations",
    lead: "Open one to download or delete it, or to make somebody an owner.",
    role: (role: string) => `Your role: ${role}.`,
    suspended: "Suspended by the people who run this Studio.",
  },

  download: {
    exportDocs: `${DOCS}/export-your-data.md`,
    docsLink: "What is in the file, and what is not",
    complete:
      'The file\'s last entry is "end". If "complete" is true there, nothing is missing. If it is false, "end" names what is missing and the address to get it. If there is no "end", the download was cut off: download it again.',
    started: "Studio is making the file. Your browser shows when it is saved. A large file can take some time.",
    starting: "The download has just started.",
    failedTitle: "There is no file.",
    unreachable: "Studio didn't answer. Check your connection, then try again.",
    signInTitle: "Sign in again first.",
    signIn: "The file holds everything at once, so Studio gives it only within ten minutes after you sign in. You come back to this page.",
    signInButton: "Sign out and sign in again",
    confirmFirst: "Confirm your email address first. Until then Studio gives no file.",
    confirmButton: "Confirm the address",
    tooMany: "You downloaded many files. Wait an hour, then try again.",
    person: {
      heading: "Download your data",
      lead: "One JSON file with what Studio keeps about you, and everything in organizations where you are the only member.",
      leaves: "Not in it: passwords, the values of secrets, other people's email addresses, runs and logs, and the data of your apps.",
      button: "Download your data",
    },
    organization: {
      heading: "Download the organization",
      lead: "One JSON file with its projects and their history, its members by name, its connections by name, and its activity log.",
      leaves: "Not in it: the values of secrets, email addresses of members, runs and logs, and the data of your apps.",
      button: "Download the organization",
    },
  },

  remove: {
    goesTitle: "What Studio deletes",
    staysTitle: "What stays",
    runsTitle: "What keeps running",
    runs: APPS_KEEP_RUNNING,
    downloadFirst:
      "This can't be undone. If you want to keep something, download it first. Wait until your browser has saved the file: deleting ends a download that still runs.",
    goToDownload: "Go to the download",
    deleting: "Studio is deleting it. Keep this page open.",
    checking: "Studio didn't answer. Checking what happened. Keep this page open.",
    failedTitle: "Nothing was deleted.",
    notDone: "Studio didn't answer in time, and it is still there. Check your connection, then try again.",
    unknownTitle: "Studio can't be reached.",
    unknown: "It is not clear yet whether it was deleted. Check again before you do anything else.",
    checkAgain: "Check again",
    previews: (n: number) => `${countOf(n, "preview", "previews")} could not be stopped and may still answer for a while.`,
    environments: "These environments keep running in your own Cloudflare account:",
    environment: (project: string, env: string, account: string | null) =>
      `${project}, ${env === "production" ? "production" : env === "preview" ? "preview" : env}${account ? `, on ${account}` : ""}`,
    environmentsLost: "Studio's list of environments that keep running was lost with the answer. Look in your Cloudflare account.",
    notConfirmedTitle: "Cloudflare did not confirm that Studio's access has ended.",
    notConfirmed: (n: number) =>
      `${countOf(n, "connection", "connections")} not confirmed. Open Manage OAuth authorizations in Cloudflare and revoke Studio there.`,
    notConfirmedLink: "Manage OAuth authorizations",
    notConfirmedUrl: "https://dash.cloudflare.com/?to=/profile/access-management/authorization",
  },

  person: {
    heading: "Delete your account",
    goes: [
      "Your name, email address, password and ways to sign in",
      "Every organization where you are the only member, with its projects and their history",
      "Your place in all other organizations",
      "Agent tokens you made. Those you made for others stop working.",
    ],
    stays: [
      "Organizations with other members go on without you, with what you did there. It names you only by a random id.",
      "Text that somebody typed, such as the name of a project.",
      "A log of what was done in the deleted organizations, by random ids. Nobody can open it in Studio.",
      "If this Studio limits usage, what you used counts for a new account with the same address.",
      "Cloudflare accounts you connected for an organization that goes on stay connected there.",
    ],
    alone: (names: readonly string[]) => `You are the only member of ${countOf(names.length, "organization", "organizations")}. Deleted with your account:`,
    organizationsChanged:
      "You are now the only member of these organizations too, so they would be deleted with your account. Look at the list again, then decide.",
    otherAccount: "This browser is signed in to another account now. Reload the page to see which one.",
    confirmLabel: (email: string) => `Type ${email} to confirm`,
    confirmHelper: "Your email address, as shown.",
    typeFirst: "Type your email address first.",
    mismatch: "Type your email address as shown.",
    password: "Your password",
    passwordFirst: "Give your password first.",
    forgotReset: 'Forgot it? Sign out, then choose "Forgot your password?" on the sign-in page.',
    forgot: (contact: string | null) =>
      `Forgot it? This Studio can't send email, so it can't set a new one. Ask the people who run this Studio${contact ? `: ${contact}` : ""}. Until you know it, you can't delete your account here.`,
    submit: "Delete your account",
    loading: "Checking how you sign in...",
    loadFailed: "Studio couldn't check how you sign in.",
    signInTitle: "Sign in again first.",
    signIn: "You have no password in Studio, so a new sign-in shows that it is you. Come back and delete your account within ten minutes.",
    wrongPassword: "That password is wrong.",
    tooMany: "You tried this many times. Wait an hour, then try again.",
    onlyOwner:
      "You are the only owner of these organizations, and other people are in them. In each one, make somebody else an owner or delete the organization. Then try again.",
    suspended: (contact: string | null) =>
      `These organizations would be deleted with your account, but the people who run this Studio suspended them. Ask them about it${contact ? `: ${contact}` : "."}`,
    suspendedToo: (contact: string | null) => `Suspended by the people who run this Studio, so you can't change it. Ask them${contact ? `: ${contact}` : "."}`,
    deployRunning:
      "A deploy or rollback is running in these organizations, which would be deleted with your account. Wait until it has ended, then try again. One that was cut off stops counting after five minutes.",
    changed: "Something about your account changed at the same moment. Try again.",
    others: (n: number) => countOf(n, "other member", "other members"),
    doneTitle: "Your account is deleted.",
    done: "You are signed out, and nobody can use the account any more.",
    unfinished:
      "Some contents must still be removed from this Studio. You don't have to do anything, and you can't: the people who run this Studio finish it, or its daily clean-up does if they turned that on.",
    readNow: "This page is shown only once. Note what you need before you close it.",
    otherTab: "It was deleted from another tab. What keeps running is listed there.",
    likelyTitle: "Your account is most likely deleted.",
    likely:
      "This browser is not signed in to it any more, which is what happens when the account is deleted, but Studio's answer got lost. To be sure, try to sign in with your email address and password: that doesn't work for a deleted account. With GitHub, Studio treats you as somebody new when the account is gone.",
    deletedOrganizations: "Deleted with your account:",
    leftOrganizations: "These organizations go on without you:",
    accountsKept: "Cloudflare accounts you connected that stay connected to an organization:",
    account: (name: string | null, organization: string) => `${name || "An account without a name"}, in ${organization}`,
    toSignIn: "Go to the sign-in page",
  },

  organization: {
    title: (name: string) => name,
    description: "The organization's members, its data, and its end.",
    membersHeading: "Members",
    section: "Organization",
    sectionLead: "Download everything Studio keeps of this organization, or delete it with all its projects.",
    open: "Open the organization's page",
    ownersOnlyTitle: "Only an owner can download or delete it.",
    ownersOnly: (owners: readonly string[]) => (owners.length > 0 ? `Ask ${owners.join(", ")}.` : "Ask an owner of the organization."),
    heading: "Delete the organization",
    goes: [
      "All its projects, with their history, sandboxes and test data",
      "Its secrets, connections, agent tokens and open invites",
      "Studio's copy of its Cloudflare tokens. A sign-in with Cloudflare is ended there too.",
      "The access of every member. Members keep their own accounts.",
    ],
    stays: ["A log of who did what, by random ids. Nobody can open it in Studio then.", "Tokens you made yourself in Cloudflare. Delete them there."],
    confirmLabel: (name: string) => `Type ${name} to confirm`,
    confirmHelper: "The organization's name, as shown.",
    typeFirst: "Type the organization's name first.",
    mismatch: "Type the organization's name as shown.",
    submit: "Delete the organization",
    deployRunning:
      "A deploy or rollback of one of its projects is running. Wait until it has ended, then try again. One that was cut off stops counting after five minutes.",
    suspended: "The people who run this Studio suspended it, so you can't delete it now. Ask them about it.",
    notOwner: "You are not an owner of it any more. Ask an owner.",
    goneTitle: "You are not in this organization any more.",
    gone: "Somebody deleted it, or took you out of it.",
    doneTitle: (name: string) => `${name} is deleted.`,
    done: "Nobody can open it or its projects any more.",
    unfinishedTitle: (name: string) => `${name} is not completely deleted yet.`,
    unfinished: (projects: number) =>
      `Nobody can open it any more, but ${projects > 0 ? `the contents of ${countOf(projects, "project", "projects")}` : "some of its contents"} must still be removed. Finish it here. If you leave this page, the people who run this Studio have to finish it.`,
    finish: "Finish deleting",
    finishFailedTitle: "That did not finish it.",
    finishFailed:
      "Studio didn't answer, or you are signed out. Check your connection, then try again. If it keeps failing, the people who run this Studio can finish it.",
    others: (n: number) => `${countOf(n, "other person", "other people")} lost access to it. Studio doesn't tell them: let them know.`,
    toAccount: "Your account",
  },

  signIn: {
    downloadTitle: "Sign in to download your data.",
    download: "You have ten minutes for it after you sign in. Studio takes you back to the page.",
    deleteTitle: "Sign in to delete your account.",
    delete: "The new sign-in shows that it is you. This page deleted nothing. Studio takes you back to the page.",
  },
} as const;
