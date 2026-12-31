// Story 12.15 (EXPERIENCE.md Voice and Tone): what the sign-in and sign-up screen says. Plain words, no slogans; the
// password rule is the server's own (Better Auth's minimum length, 8, in apps/studio-api/src/auth.ts).

export const AUTH_COPY = {
  brand: "tangebricks",
  signInHeading: "Sign in to Tangebricks Studio",
  signUpHeading: "Create your Studio account",
  lead: "Design, test and deploy your app's backend.",
  modeLabel: "Sign in or create an account",
  signInTab: "Sign in",
  signUpTab: "Create account",
  name: "Full name",
  namePlaceholder: "Asha Founder",
  email: "Email address",
  emailPlaceholder: "you@example.com",
  password: "Password",
  passwordHelper: "At least 8 characters.",
  signInSubmit: "Sign in",
  signUpSubmit: "Create account",
  signInFailed: "Couldn't sign you in.",
  signUpFailed: "Couldn't create your account.",
  /** Used when the server gives no message of its own. */
  fallbackError: "Authentication failed",
  or: "or",
  github: "Continue with GitHub",
  githubFailed: "Couldn't sign you in with GitHub.",
  githubCancelled: "The sign-in was cancelled.",
  /** One text for every refusal: the reason could tell whether an address has an account here. */
  githubRefused: "GitHub may not have confirmed your email address. Try again, or sign in with your email and password.",
} as const;

/** Story 16.7: what a suspended person, or a member of a suspended organization, reads. */
export const SUSPENDED_COPY = {
  heading: "Your account is suspended",
  lead: "The people who run this Studio suspended your account, so nothing in it works for now. Your projects and data are kept.",
  orgsHeading: "Your organization is suspended",
  orgsLead: "The people who run this Studio suspended it, so nothing in it works for now. Its projects and data are kept.",
  apps: "Apps in your own Cloudflare account are left alone and keep running.",
  contact: (contact: string) => `To ask about it: ${contact}`,
  orgsNotice: (names: string) => `Suspended by the people who run this Studio: ${names}`,
  orgsNoticeMore: "Its projects and data are kept, but nobody can open them for now. Your other organizations work as before.",
  signOut: "Sign out",
} as const;

/** Story 16.7: what a Studio that is run for others says while somebody joins it. */
export const SIGN_UP_COPY = {
  addressRefused: "This Studio takes no new account with this address. Ask the people who run it.",
  suspended: "Your account is suspended by the people who run this Studio. Sign in with your password to see how to ask about it.",
  inviteLead: "This Studio is open to invited people. Give your address: you get a code if you are invited, and a place on the waiting list if not.",
  codeLead: "We send a code to your address first.",
  startSubmit: "Continue",
  sentHeading: "Check your email",
  /** The same words for everybody: the page may not tell whether an address is invited or has an account. */
  sentInvite: (email: string) =>
    `If ${email} is invited, a code is on its way: enter it below. If it is not, you are on the waiting list, and there is nothing more to do. We keep the address for 90 days.`,
  sentCode: (email: string) => `We sent an email to ${email}. Enter the code from it below.`,
  code: "Code from the email",
  otherAddress: "Start again with a new code",
  waitingTitle: "You are on the waiting list.",
  waiting: "This Studio is open to invited people. We keep your address for 90 days. If you get an invitation, sign in again.",
  stopped: "New accounts are stopped in this Studio for now. If you have an account, sign in the way you did before.",
  termsNotSetUp: "This Studio takes no new accounts for now. If you have an account, sign in the way you did before.",
  botWait: "Finish the bot check above the button first.",
  tooMany: "You asked too often. Wait an hour, then try again.",
  signOut: "Sign out",
  botFailedTitle: "The bot check did not finish.",
  botFailed: "An ad blocker or your network may be blocking challenges.cloudflare.com. Try it again, or use another browser.",
  botAgain: "Try the bot check again",
  confirmHeading: "Confirm your email address",
  confirmLead: (email: string) => `This Studio needs a confirmed address before you can change or deploy anything. We send a code to ${email}.`,
  confirmSent: (email: string) => `We sent a code to ${email}. It works for 15 minutes.`,
  confirmFailed: "That didn't work.",
  sendCode: "Send the code",
  newCode: "Send a new code",
  confirmSubmit: "Confirm",
} as const;
