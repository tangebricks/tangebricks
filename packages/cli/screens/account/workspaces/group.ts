// multi-workspace: the places people share, who is in them, and invites.
import type { ScreenGroup } from "../frame/app.ts";
import { arrive, invite, invites } from "./invites.ts";
import { member, members } from "./members.ts";
import { workspace, workspaces } from "./workspaces.ts";

export const group: ScreenGroup = {
  screens: [workspaces, workspace, members, member, invites, invite],
  links: [
    { screen: "workspaces", label: "Workspaces", about: "The places in this app that you share with other people. Make one, or change its settings." },
    { screen: "members", label: "People in a workspace", about: "See who is in it, and what each of them may do." },
    { screen: "invites", label: "Invites", about: "Bring somebody into a workspace with a link." },
  ],
  arrive,
};
