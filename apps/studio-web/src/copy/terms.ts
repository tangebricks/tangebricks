// Story 16.9: what Studio says about the terms of the people who run it. The terms themselves are theirs, at their address.

export const TERMS_COPY = {
  terms: "Terms",
  privacy: "Privacy policy",
  box: (leastAge: number | undefined) => (leastAge ? `I am at least ${leastAge} and I accept the terms` : "I accept the terms"),
  tick: "Read the terms and tick the box above the button first.",
  githubNote: "If you are new here, Studio asks you to accept the terms after GitHub.",
  heading: "Accept the terms",
  lead: "The people who run this Studio ask you to accept their terms. They are new, or they have changed since you last accepted them.",
  without:
    "Without accepting you can still look at your projects, download your data, delete your projects, organizations and account, and sign out. You can't change, run, plan or deploy anything. Your agents and apps go on as before.",
  submit: "Accept and continue",
  look: "Look around without accepting",
  looking: "You haven't accepted the terms",
  lookingMore: "You can look, download and delete, and nothing else. Reload the page to accept them.",
  failed: "That didn't work.",
  signOut: "Sign out",
} as const;
