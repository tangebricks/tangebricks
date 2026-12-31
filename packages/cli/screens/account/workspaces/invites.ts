import { api, ask, isSignedOut, onlyFor, words } from "../frame/api.ts";
import { go, load, sessionEnded, signInAgain } from "../frame/app.ts";
import type { Page, Screen } from "../frame/app.ts";
import { button, form, h, linkTo, text, when } from "../frame/ui.ts";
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
  isAdmin,
  line,
  uncertain,
  named,
  once,
  refusal,
  sure,
  withChoices,
} from "./parts.ts";
import type { Role } from "./parts.ts";

const DAY = 86_400;
const HOW_LONG = [
  { value: "1", label: "1 day" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
] as const;

/** What follows the # in the link of an invite. */
const LINK = "invite";
/**
 * The invite whose link was opened. Whoever has it can use it, so it is only in memory: the frame takes it out of the
 * address at once, and it is never stored. Loading the page again forgets it, and then the link has to be opened again.
 */
let waiting: string | undefined;
/** Who has seen it here. When that person signs out, the next one on this browser does not get it. */
let seenBy: string | undefined;
/** The invite whose last answer got lost. */
let unsure: string | undefined;
const forget = (token: string | undefined): void => {
  if (waiting === token) waiting = seenBy = undefined;
};

export function arrive(hash: URLSearchParams): string | undefined {
  const token = hash.get(LINK);
  if (!token) return undefined;
  waiting = token;
  seenBy = undefined;
  return "invite";
}

export const invites: Screen = {
  name: "invites",
  title: "Invites",
  for: "signed-in",
  async show(page) {
    const workspace = await inWorkspace(page, "invites");
    if (!workspace) return;
    if (!isAdmin(workspace)) return page.add(text("Only an owner or an admin of this workspace can invite people and see the invites. Ask one of them."));
    const path = { id: workspace.id };
    const list = await load(page, () => api.get("/api/workspaces/{id}/invites", { path }), COMMON);
    if (!list) return;
    const here = (said?: string) => go(`invites/${enc(workspace.id)}`, said);

    if (!workspace.suspended) {
      const role = choice(
        "What may the person do?",
        (["member", "admin", "owner"] as const)
          .filter((value) => RANK[value] <= RANK[workspace.role])
          .map((value) => ({ value, label: ROLE_NAME[value], about: ROLE_MAY[value] })),
        "member",
      );
      const days = choice("How long does the link work?", HOW_LONG, "7");
      page.add(
        h("h2", {}, "Invite somebody"),
        text("You get a link and send it yourself. The first person who uses it comes into this workspace, and then it stops working."),
        withChoices(
          form(
            [
              {
                name: "email",
                label: "Their email address",
                type: "email",
                optional: true,
                hint: "Then only somebody who signs in with this address can use the link. Without it, anybody who gets the link can. An invite for an owner needs it.",
              },
            ],
            "Make the link",
            async ({ email }) => {
              const wanted: Role = role.value();
              // An owner can delete everything, so that link is never good for whoever finds it.
              if (wanted === "owner" && !email) return "Type the email address of the new owner, so that nobody else can use the link.";
              const answer = await ask(
                api.post("/api/workspaces/{id}/invites", {
                  path,
                  body: { role: wanted, expiresInSeconds: Number(days.value()) * DAY, ...(email ? { email } : {}) },
                }),
              );
              if (!page.shown()) return undefined;
              if (uncertain(answer))
                return here(
                  "No clear answer came, so the invite may be made or not. If it is in the list, take it back and make a new one: its link was not shown.",
                );
              if (!answer.ok) return refusal(answer, { VALIDATION_ERROR: "Check the email address." });
              const made = answer.data;
              return once(
                page,
                [
                  line(
                    "Send this link to ",
                    made.email ? bold(made.email) : "the person you invite",
                    ". It is not sent for you, and you cannot see it again here.",
                  ),
                  line(
                    `It makes ${made.email ? "them" : "whoever uses it first"} ${aRole(made.role)} of `,
                    bold(named(workspace.name)),
                    made.expiresAt ? `. It works once, until ${when(made.expiresAt)}.` : ". It works once.",
                  ),
                ],
                `${window.location.origin}/account/#${LINK}=${enc(made.token)}`,
                () => here(),
              );
            },
          ),
          role.box,
          days.box,
        ),
      );
    }

    page.add(h("h2", {}, "Invites that nobody has used"));
    if (list.invites.length === 0) return page.add(text("There are none."));
    page.add(
      h(
        "ul",
        { class: "cards" },
        ...list.invites.map((one) => {
          const whom = one.email ?? "Anybody with the link";
          const until = one.revoked
            ? "Does not work: whoever made it may not invite like this any more"
            : one.expired
              ? "Is over"
              : one.expiresAt
                ? `Works until ${when(one.expiresAt)}`
                : "Works until it is used";
          let asked = false;
          const stop = button("Take back", () =>
            sure(
              page,
              [
                line("The link for ", bold(whom), ` (${ROLE_NAME[one.role].toLowerCase()}), made ${at(one.createdAt)}, stops working.`),
                "You can make a new one at any time.",
              ],
              "Take the invite back",
              async () => {
                const answer = await ask(api.delete("/api/workspaces/{id}/invites/{token}", { path: { id: workspace.id, token: one.id } }));
                if (!page.shown()) return undefined;
                if (answer.ok) return here("The invite is taken back. Its link does not work any more.");
                if (answer.error.code === "NOT_FOUND")
                  return here(
                    asked
                      ? "The invite is not there any more. Look at the people in the workspace, in case it was used."
                      : "The invite was used or taken back before. Look at the people in the workspace.",
                  );
                asked ||= uncertain(answer);
                return refusal(answer, { NO_ANSWER: "No clear answer came, so the link may still work. You can safely try again." });
              },
              here,
            ),
          );
          stop.setAttribute("aria-label", `Take back the invite for ${whom}, made ${at(one.createdAt)}`);
          return h(
            "li",
            {},
            h("div", {}, bold(whom), h("p", { class: "hint" }, `As ${aRole(one.role)}. Made ${at(one.createdAt)}`), h("p", { class: "hint" }, until)),
            !workspace.suspended && stop,
          );
        }),
      ),
    );
  },
};

/** Goes into the workspace of an invite. Answers what went wrong. */
async function accept(page: Page, token: string): Promise<string | undefined> {
  const answer = await ask(api.post("/api/workspaces/invites/{token}/accept", { path: { token } }));
  if (answer.ok) {
    forget(token);
    if (page.shown()) go(`workspace/${enc(answer.data.workspaceId)}`, `You are in. You are ${aRole(answer.data.role as Role)} of this workspace.`, null);
    return undefined;
  }
  if (!page.shown()) return undefined;
  if (isSignedOut(answer.status, answer.error)) {
    sessionEnded();
    return undefined;
  }
  const code = answer.error.code;
  // After a lost answer "used" means: used by this very person, a moment ago.
  if (code === "ALREADY_MEMBER" || (code === "INVITE_ALREADY_USED" && unsure === token)) {
    forget(token);
    go(
      "workspaces",
      unsure === token
        ? "The invite was used, most likely by you just now. Your workspaces are listed here."
        : "You were in this workspace already, so nothing was changed.",
      null,
    );
    return undefined;
  }
  if (uncertain(answer)) {
    unsure = token;
    return "No clear answer came, so you may be in the workspace or not. You can safely try again.";
  }
  return words(answer, {
    NOT_FOUND: "This invite does not exist any more. Ask the person who sent it for a new one.",
    INVITE_ALREADY_USED:
      "This invite was used already, and it works once. If you used it yourself, you are in: look at your workspaces. If not, ask the person who sent it for a new one.",
    INVITE_EXPIRED: "This invite is over. Ask the person who sent it for a new one.",
    INVITE_REVOKED: "The person who sent this may not invite people like this any more. Ask an owner of the workspace.",
    WORKSPACE_SUSPENDED: "This workspace is stopped, so nobody can come in now. Ask the person who invited you.",
    INVITE_EMAIL_MISMATCH:
      "This invite is for another email address, or it is not proven yet that yours belongs to you. Sign in with the address it was sent to. If you did, prove it: choose “Forgotten your password?” or a code by email, whichever this app has. Then open the link of the invite again. If this app sends no emails, ask for an invite without an email address.",
  });
}

/** Where the link of an invite leads: signed in or not, new here or not. */
export const invite: Screen = {
  name: "invite",
  title: "You are invited",
  for: "everyone",
  async show(page) {
    if (seenBy && seenBy !== page.person?.id) forget(waiting);
    const token = waiting;
    if (!token)
      return page.add(
        text("Open the link of the invite again. This page forgets it when it is loaded again, so that nobody else can find it here."),
        h("p", {}, linkTo("", "Go to your account")),
      );
    if (!page.person) {
      const first = (screen: string) => () => go(screen, "Then you can use the invite.", "/account/#/invite");
      return page.add(
        text("Somebody invites you into their workspace: a place in this app that people share. First say who you are."),
        h("div", { class: "row" }, button("Make an account", first("sign-up"), "main"), button("I have an account", first("sign-in"))),
      );
    }
    // The person shown here, and nobody who signs in meanwhile in another tab.
    seenBy = page.person.id;
    onlyFor(seenBy);
    const mine = await load(page, () => api.get("/api/workspaces/invites/mine"));
    if (!mine) return;
    const known = mine.invites.find((one) => one.token === token);
    const other = signInAgain("Sign in with another account. The invite waits for you.");
    other[1]!.textContent = "Use another account";
    // This time the next person is meant to get it.
    other[1]!.addEventListener("click", () => (seenBy = undefined));
    page.add(
      known
        ? h("p", {}, "This invite makes you ", aRole(known.role), " of ", bold(named(known.workspace.name)), ".")
        : text("The link does not say into which workspace; you see it when you are in. Go on only if you know who sent it."),
      text("The people in a workspace see what you do in it. You can leave at any time."),
      form([], `Go in as ${page.person.email ?? page.person.displayName ?? "this user"}`, () => accept(page, token)),
      h("h2", {}, "Is that not you?"),
      ...other,
    );
  },
};

/** The invites sent to this person's own email address. */
export async function forYou(page: Page): Promise<void> {
  const mine = await load(page, () => api.get("/api/workspaces/invites/mine"));
  if (!mine || mine.invites.length === 0) return;
  page.add(
    h("h2", {}, "You are invited"),
    h(
      "ul",
      { class: "cards" },
      ...mine.invites.map((one) =>
        h(
          "li",
          {},
          h(
            "div",
            {},
            bold(named(one.workspace.name)),
            h("p", { class: "hint" }, `As ${aRole(one.role)}${one.expiresAt ? `. Until ${when(one.expiresAt)}` : ""}`),
          ),
          h("div", {}, joining(page, one.token, one.workspace.name)),
        ),
      ),
    ),
  );
}

function joining(page: Page, token: string, name: string): HTMLElement {
  const element = form([], "Go in", () => accept(page, token));
  element.querySelector("button")!.setAttribute("aria-label", `Go in: workspace ${name}`);
  return element;
}
