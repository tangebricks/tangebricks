import { api, ask } from "../frame/api.ts";
import { go, load } from "../frame/app.ts";
import type { Page, Screen } from "../frame/app.ts";
import { button, form, h, say, text } from "../frame/ui.ts";
import { refused } from "../sign-in/two-factor.ts";
import { forYou } from "./invites.ts";
import {
  COMMON,
  ROLE_MAY,
  ROLE_NAME,
  aRole,
  at,
  bold,
  choice,
  enc,
  inWorkspace,
  isAdmin,
  line,
  uncertain,
  named,
  refusal,
  sure,
  withChoices,
} from "./parts.ts";
import type { Workspace } from "./parts.ts";

const NAME = { name: "name", label: "Name of the workspace", maxLength: 100 } as const;

export const workspaces: Screen = {
  name: "workspaces",
  title: "Workspaces",
  for: "signed-in",
  async show(page) {
    const answer = await load(page, () => api.get("/api/workspaces"));
    if (!answer) return;
    const all: Workspace[] = answer.workspaces;
    page.add(text("A workspace is a place in this app that you share with other people. What is in one is not seen in another."));
    if (all.length === 0) page.add(text("You are in no workspace yet."));
    else
      page.add(
        h(
          "ul",
          { class: "links" },
          ...all.map(({ id, name, role, createdAt, suspended }) =>
            h(
              "li",
              {},
              h("a", { href: `#/workspace/${enc(id)}` }, named(name)),
              h("p", { class: "hint" }, `You are ${aRole(role)}. Made ${at(createdAt)}${suspended ? ". Stopped" : ""}`),
            ),
          ),
        ),
      );
    page.add(
      h("h2", {}, "Make a workspace"),
      form([{ ...NAME, hint: "For example your company or your team. You become its owner." }], "Make the workspace", async ({ name }) => {
        const made = await ask(api.post("/api/workspaces", { body: { name: name! } }));
        if (!page.shown()) return undefined;
        if (made.ok) return go(`workspace/${enc(made.data.workspace.id)}`, "The workspace is made, and you are its owner.");
        // Trying again could make a second one, so the list is shown first.
        if (uncertain(made)) return go("workspaces", "No clear answer came, so the workspace may be made or not. Look at the list before you try again.");
        return refusal(made, { VALIDATION_ERROR: "Type a name of 1 to 100 letters." });
      }),
    );
    await forYou(page);
  },
};

const RULES = [
  { value: "off", label: "Nobody has to", about: "Everybody decides for their own account." },
  { value: "admins", label: "Owners and admins", about: "Members can go on without it." },
  { value: "everyone", label: "Everybody" },
] as const;

export const workspace: Screen = {
  name: "workspace",
  title: "Your workspace",
  for: "signed-in",
  async show(page) {
    const one = await inWorkspace(page, "workspace");
    if (!one) return;
    const path = { id: one.id };
    const here = () => go(`workspace/${enc(one.id)}`);
    if (one.suspended) {
      if (one.role === "owner") page.add(text("If somebody began to delete it, delete it again to finish that."), ...deleting(page, one));
      return;
    }
    page.add(
      text(`${ROLE_NAME[one.role]}: ${ROLE_MAY[one.role]}`),
      h(
        "ul",
        { class: "links" },
        h("li", {}, h("a", { href: `#/members/${enc(one.id)}` }, "The people in it")),
        h("li", {}, h("a", { href: `#/invites/${enc(one.id)}` }, "Invites")),
      ),
      h("h2", {}, "Name"),
    );
    if (isAdmin(one))
      page.add(
        form([{ ...NAME, value: one.name, hint: "Everybody in the workspace sees the new name." }], "Save the name", async ({ name }) => {
          const answer = await ask(api.patch("/api/workspaces/{id}", { path, body: { name: name! } }));
          if (!page.shown()) return undefined;
          if (answer.ok) return go(`workspace/${enc(one.id)}`, "The name is saved.");
          return refusal(answer, {
            VALIDATION_ERROR: "Type a name of 1 to 100 letters.",
            NO_ANSWER: "No clear answer came, so the name may be saved or not. You can safely save it again.",
          });
        }),
      );
    else page.add(text("Only an owner or an admin can change the name."));

    await twoFactorRule(page, one, here);
    if (!page.shown()) return;

    page.add(
      h("h2", {}, "Leave"),
      button("Leave this workspace", () =>
        sure(
          page,
          [
            line("You leave ", bold(named(one.name)), "."),
            "You lose access at once, and API keys and invites you made here stop working. The workspace stays for the others. To come back you need an invite.",
          ],
          "Leave the workspace",
          async () => {
            const answer = await ask(api.delete("/api/workspaces/{id}/members/{userId}", { path: { id: one.id, userId: page.person!.id } }));
            if (!page.shown()) return undefined;
            if (answer.ok || answer.error.code === "NOT_FOUND") return go("workspaces", "You are not in that workspace any more.");
            if (uncertain(answer)) return "No clear answer came, so you may have left or not. You can safely try again.";
            return refusal(answer, { LAST_OWNER: "You are its only owner, so you cannot leave. Invite another owner first, or delete the workspace." });
          },
          here,
        ),
      ),
      h("h2", {}, "Delete the workspace"),
    );
    if (one.role !== "owner") return page.add(text("Only an owner can delete the workspace."));
    page.add(...deleting(page, one));
  },
};

const deleting = (page: Page, one: Workspace): HTMLElement[] => {
  const path = { id: one.id };
  return [
    text("This deletes the workspace and everything in it, for everybody. It cannot be undone."),
    form(
      [{ name: "sure", label: "Type the name of the workspace to go on" }],
      "Delete the workspace",
      async ({ sure: typed }) => {
        if (typed !== one.name.trim()) return `Type the name as it is written above: ${one.name}`;
        const answer = await ask(api.delete("/api/workspaces/{id}", { path }));
        if (!page.shown()) return undefined;
        if (answer.ok) return go("workspaces", "The workspace is deleted.");
        if (uncertain(answer) || answer.error.code === "NOT_FOUND") {
          const now = await ask(api.get("/api/workspaces"));
          if (!page.shown()) return undefined;
          if (now.ok && !now.data.workspaces.some(({ id }) => id === one.id)) return go("workspaces", "The workspace is not there any more.");
          return "It is not certain that everything is deleted: a part of it may be gone already. Delete it again to finish.";
        }
        return refusal(answer, {
          SUBSCRIPTION_ACTIVE:
            "This workspace has a plan that is charged again and again. End it at once on the page “Plan”. If it is canceled already, choose the free plan there to end it now. If the page shows the free plan, choose the plan somebody tried to pay for: then you can cancel it. Nothing was deleted.",
          SUBSCRIPTION_STARTING:
            "Somebody has started to pay for a plan, and it is not known yet whether it was paid. Close the payment page on the page “Plan”, or try again later. If this stays, ask the people who run this app. Nothing was deleted.",
        });
      },
      "danger",
    ),
  ];
};

async function twoFactorRule(page: Page, one: Workspace, here: () => void): Promise<void> {
  page.add(h("h2", {}, "Two-factor sign-in"));
  const path = { id: one.id };
  const now = await load(page, () => api.get("/api/workspaces/{id}/two-factor", { path }), COMMON);
  if (!now) return;
  if (one.role !== "owner") {
    const rule = { off: "Nobody has to use it", admins: "Owners and admins have to use it", everyone: "Everybody has to use it" }[now.rule];
    return page.add(text(`${rule} in this workspace. Only an owner can change that.`));
  }
  const save = async (rule: typeof now.rule, stopApiKeys: boolean): Promise<string | undefined> => {
    const answer = await ask(api.put("/api/workspaces/{id}/two-factor", { path, body: { rule, stopApiKeys } }));
    if (!page.shown()) return undefined;
    if (answer.ok) {
      go(`workspace/${enc(one.id)}`, "The rule is saved.");
      return undefined;
    }
    if (refused(page, answer.status, answer.error)) return undefined;
    if (answer.error.code === "API_KEYS_WOULD_STOP") {
      const keys = (answer.error.body as { apiKeys?: Array<{ name?: unknown }> } | undefined)?.apiKeys ?? [];
      sure(
        page,
        [
          "Nothing is changed yet. With this rule, these API keys stop working, because the people who made them have no two-factor sign-in:",
          h("ul", {}, ...keys.map(({ name }) => h("li", {}, named(String(name))))),
          "Each works again when its maker turns on two-factor sign-in.",
        ],
        "Save the rule and stop these keys",
        () => save(rule, true),
        here,
      );
      return undefined;
    }
    return refusal(answer, {
      TWO_FACTOR_SETUP_REQUIRED: "Turn on two-factor sign-in for your own account first, on the page “Two-factor sign-in”. Nothing was changed.",
      NOT_SUPPORTED: "This app cannot keep such a rule. Nothing was changed.",
      NO_ANSWER: "No clear answer came, so the rule may be saved or not. You can safely save it again.",
      CONFLICT: "The workspace was changed meanwhile. Load the page again.",
    });
  };
  const rule = choice("Who has to use two-factor sign-in here?", RULES, now.rule);
  page.add(
    withChoices(
      form([], "Save the rule", () => {
        say("");
        return save(rule.value(), false);
      }),
      rule.box,
      text("Whoever has to and has it not turned on cannot open the workspace until they do. This starts at once."),
    ),
  );
}
