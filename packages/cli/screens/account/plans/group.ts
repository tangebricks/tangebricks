// subscription-plans: the plan of a workspace.
import type { ScreenGroup } from "../frame/app.ts";
import { plan } from "./plan.ts";

export const group: ScreenGroup = {
  screens: [plan],
  links: [{ screen: "plan", label: "Plan", about: "See what a workspace pays for, change it or cancel it." }],
};
