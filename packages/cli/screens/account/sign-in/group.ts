// core-auth: signing in and up, and a person's own account.
import type { ScreenGroup } from "../frame/app.ts";
import { deleteAccount } from "./delete-account.ts";
import { arrive } from "./pending.ts";
import { confirmSignIn, forgotPassword, newPassword } from "./links.ts";
import { sessions } from "./sessions.ts";
import { backFromService, secondStep, signIn, signUp } from "./sign-in.ts";
import { twoFactor } from "./two-factor.ts";

export const group: ScreenGroup = {
  screens: [backFromService, signIn, signUp, secondStep, forgotPassword, newPassword, confirmSignIn, sessions, twoFactor, deleteAccount],
  links: [
    { screen: "sessions", label: "Where you are signed in", about: "See your devices, and sign out the ones you do not know." },
    { screen: "two-factor", label: "Two-factor sign-in", about: "Ask for a code from your phone as well when you sign in." },
    { screen: "delete-account", label: "Delete your account", about: "Remove your account from this app." },
  ],
  arrive,
};
