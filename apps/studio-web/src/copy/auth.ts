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
