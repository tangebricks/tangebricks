// Story 16.9: a forgotten password, and changing it on the account page. The words say only what the server does
// (apps/studio-api/src/password.ts, docs/sign-up-controls.md).
export const PASSWORD_COPY = {
  newPassword: "New password",
  submit: "Set the new password",
  changedTitle: "Your password is changed.",
  forgot: {
    link: "Forgot your password?",
    heading: "Set a new password",
    lead: "Give the email address of your account. We send a code to it.",
    ask: (contact: string | null) =>
      `This Studio can't send email, so it can't set a new password for you. Ask the people who run it${contact ? `: ${contact}` : "."}`,
    send: "Send the code",
    /** The same words for everybody: the page may not tell whether an address has an account. */
    sent: (email: string) =>
      `If ${email} has an account, an email is on its way. If it has a code, enter it below within 15 minutes. Keep this page open: the code works only here. No email? Perhaps you signed up with another address.`,
    effect:
      "Every browser that is signed in to your account is signed out. Agent tokens go on working: you end them on the page of your organization. If your address was never confirmed, they end too.",
    again: "Ask for a new code",
    back: "Back to the sign-in",
    notSent: "No code was sent.",
    notChanged: "Your password was not changed.",
    done: "Sign in with it now.",
    unknown: "It is not clear whether the password was changed. Go back and try to sign in with the new one.",
    loading: "Checking how this Studio sends email. If nothing happens, reload the page.",
  },
  change: {
    heading: "Change your password",
    lead: "You stay signed in here. Every other browser is signed out, and notifications on your devices are off until you turn them on again.",
    tokens: "Agent tokens go on working. An owner or admin ends them on the page of the organization.",
    current: "Your password now",
    submit: "Change the password",
    wrong: "That is not your password now.",
    length: "Choose a new password of 8 to 128 characters.",
    tooMany: "You tried this many times. Wait an hour, then try again.",
    failedTitle: "Your password was not changed.",
    unknownTitle: "Studio didn't answer.",
    unknown: "It is not clear whether the password was changed. Try to sign in with the new one in another browser before you try again here.",
    done: "Every other browser is signed out.",
  },
} as const;
