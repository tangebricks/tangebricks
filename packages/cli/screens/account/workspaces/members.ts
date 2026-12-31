import { api, ask } from "../frame/api.ts";
import { go, load } from "../frame/app.ts";
import type { Page, Screen } from "../frame/app.ts";
import { button, form, h, linkTo, text } from "../frame/ui.ts";
import {
  COMMON,
  RANK,
  ROLE_MAY,
  ROLE_NAME,
  aRole,
  at,
  bold,
  choice,
  enc,
  inWorkspace,
  line,
  uncertain,
  named,
  partOf,
  refusal,
  sure,
  withChoices,
} from "./parts.ts";
import type { Role, Workspace } from "./parts.ts";

interface Member {
  userId: string;
  role: Role;
  joinedAt: string | number | null;
}

const membersOf = async (page: Page, workspace: Workspace): Promise<Member[] | undefined> =>
  (await load(page, () => api.get("/api/workspaces/{id}/members", { path: { id: workspace.id } }), COMMON))?.members;

/** The app's API gives the ids of people, not their names. */
const who = (page: Page, { userId, joinedAt }: Member): string =>
  userId === page.person?.id ? `You (${page.person.email ?? page.person.displayName ?? "no name"})` : `Somebody who joined ${at(joinedAt)}`;

export const members: Screen = {
  name: "members",
  title: "People in a workspace",
  for: "signed-in",
  async show(page) {
    const workspace = await inWorkspace(page, "members");
    if (!workspace) return;
    const all = await membersOf(page, workspace);
    if (!all) return;
    page.add(
      h(
        "ul",
        { class: "cards" },
        ...all.map((one) =>
          h(
            "li",
            {},
            h("div", {}, bold(who(page, one)), h("p", { class: "hint" }, ROLE_NAME[one.role]), h("p", { class: "hint" }, `User ID: ${one.userId}`)),
            // Only somebody above another person can change something about them.
            RANK[workspace.role] > RANK[one.role] &&
              !workspace.suspended &&
              h(
                "a",
                { href: `#/member/${enc(workspace.id)}/${enc(one.userId)}`, "aria-label": `Change or remove: ${who(page, one)}, ${ROLE_NAME[one.role]}` },
                "Change or remove",
              ),
          ),
        ),
      ),
      ...(all.length > 1 ? [text("There are no names here, only when somebody joined and their user ID. Everybody sees their own ID on this page.")] : []),
      h("h2", {}, "What people may do"),
      h("dl", {}, ...(["owner", "admin", "member"] as const).flatMap((role) => [h("dt", {}, ROLE_NAME[role]), h("dd", {}, ROLE_MAY[role])])),
      h("p", {}, h("a", { href: `#/invites/${enc(workspace.id)}` }, "Invite somebody")),
      h("p", {}, h("a", { href: `#/workspace/${enc(workspace.id)}` }, "Leave, or change the workspace")),
    );
  },
};

export const member: Screen = {
  name: "member",
  title: "Change or remove a person",
  for: "signed-in",
  async show(page) {
    const workspace = await inWorkspace(page, "members");
    if (!workspace) return;
    const id = partOf(page.rest, 1);
    const all = await membersOf(page, workspace);
    if (!all) return;
    const one = all.find(({ userId }) => userId === id);
    const list = `members/${enc(workspace.id)}`;
    const back = h("p", {}, linkTo(list, "Back to the people in this workspace"));
    if (!one) return page.add(text("This person is not in the workspace."), back);
    page.add(h("p", {}, bold(who(page, one)), `, ${ROLE_NAME[one.role].toLowerCase()}. User ID: ${one.userId}`));
    if (RANK[workspace.role] <= RANK[one.role])
      return page.add(text(`Only somebody who may do more than ${aRole(one.role)} can change this. Ask an owner of the workspace.`), back);
    const path = { id: workspace.id, userId: one.userId };
    const setRole = async (wanted: "member" | "admin"): Promise<string | undefined | void> => {
      const answer = await ask(api.patch("/api/workspaces/{id}/members/{userId}", { path, body: { role: wanted } }));
      if (!page.shown()) return undefined;
      if (answer.ok) return go(list, `Saved. This person is ${aRole(answer.data.role)} now.`);
      return refusal(answer, {
        NO_ANSWER: "No clear answer came, so the role may be changed or not. You can safely save it again.",
        CONFLICT: "Somebody else changed this person meanwhile. Go back to the list to see how it is now.",
      });
    };
    page.add(h("h2", {}, "What this person may do"));
    if (workspace.role === "owner") {
      const role = choice(
        "Role",
        (["member", "admin"] as const).map((value) => ({ value, label: ROLE_NAME[value], about: ROLE_MAY[value] })),
        one.role === "admin" ? "admin" : "member",
      );
      page.add(
        withChoices(
          form([], "Save the role", async () => {
            const wanted = role.value();
            if (one.role === "admin" && wanted === "member")
              return sure(
                page,
                [
                  line("The person (", who(page, one), ") becomes a member of ", bold(named(workspace.name)), " at once."),
                  "API keys with what an admin may do, and invites for admins, stop working if this person made them.",
                ],
                "Make this person a member",
                () => setRole(wanted),
                () => go(`member/${enc(workspace.id)}/${enc(one.userId)}`),
              );
            return setRole(wanted);
          }),
          role.box,
        ),
        text("It counts at once. Nobody can be made an owner here: remove the person, then invite them again as an owner."),
      );
    } else page.add(text("Only an owner of the workspace can change what a member may do."));
    page.add(
      h("h2", {}, "Remove this person"),
      button(
        "Remove from the workspace",
        () =>
          sure(
            page,
            [
              line("This removes the person (", who(page, one), ") from ", bold(named(workspace.name)), "."),
              "They lose access at once. API keys and invites they made here stop working. Other things they made in the workspace stay.",
              "Invites that other people made still work. If this person may have seen such a link, take that invite back too.",
            ],
            "Remove this person",
            async () => {
              const answer = await ask(api.delete("/api/workspaces/{id}/members/{userId}", { path }));
              if (!page.shown()) return undefined;
              if (answer.ok) return go(list, "This person is not in the workspace any more.");
              // They or you left meanwhile: the list says which.
              if (answer.error.code === "NOT_FOUND") return go(list, "This was changed meanwhile. Here is how it is now.");
              if (uncertain(answer)) return "No clear answer came, so the person may be removed or not. You can safely try again.";
              return refusal(answer, { FORBIDDEN: "You may not remove this person: their role is not below yours any more." });
            },
            () => go(`member/${enc(workspace.id)}/${enc(one.userId)}`),
          ),
        "danger",
      ),
      back,
    );
  },
};
