import { api, ask } from "../frame/api.ts";
import { go, load } from "../frame/app.ts";
import type { Screen } from "../frame/app.ts";
import { button, form, h, text, when } from "../frame/ui.ts";
import { COMMON, bold, choice, enc, inWorkspace, isAdmin, line, uncertain, named, once, refusal, sure, withChoices } from "../workspaces/parts.ts";

const DAYS = [
  { value: "30", label: "In 30 days" },
  { value: "90", label: "In 90 days" },
  { value: "365", label: "In a year" },
  { value: "", label: "Never", about: "It works until you end it here." },
] as const;

const STOPPED: Record<string, string> = {
  membership_ended: "Does not work: whoever made it has left the workspace. End it, and make a new one if you need it",
  creator_role: "Does not work: whoever made it may do less now than the key",
  creator_two_factor: "Does not work until whoever made it turns on two-factor sign-in",
};

const ASK = "Only an owner or an admin of this workspace can see, make and end its API keys. Ask one of them.";

export const apiKeys: Screen = {
  name: "api-keys",
  title: "API keys",
  for: "signed-in",
  async show(page) {
    const workspace = await inWorkspace(page, "api-keys");
    if (!workspace) return;
    page.add(text("An API key is a password for a program: with it the program can work in this workspace without a person signing in."));
    if (!isAdmin(workspace)) return page.add(text(ASK));
    const list = await load(page, () => api.get("/api/api-keys"), { ...COMMON, FORBIDDEN_PERMISSION: ASK });
    if (!list) return;
    const here = (said?: string) => go(`api-keys/${enc(workspace.id)}`, said);

    if (!workspace.suspended) {
      const role = choice(
        "What may the key do?",
        [
          { value: "read", label: "Only read", about: "Sees what a member sees, and changes nothing." },
          { value: "member", label: "What a member may do", about: "Reads and changes things, but no settings." },
          { value: "admin", label: "What an admin may do", about: "Also changes settings. Give it only to a program that needs that." },
        ],
        "read",
      );
      const end = choice("When does it stop working?", DAYS, "90");
      // One number for each key that is asked for: when an answer got uncertain, asking again with it makes no second key.
      let request: { what: string; id: string; unsure?: boolean } | undefined;
      page.add(
        h("h2", {}, "Make a key"),
        withChoices(
          form(
            [{ name: "name", label: "Name of the key", maxLength: 100, hint: "What it is for, such as “Website”. So you know later which one to end." }],
            "Make the key",
            async ({ name }) => {
              const [kind, days] = [role.value(), end.value()];
              const body = {
                name: name!,
                role: kind === "admin" ? ("admin" as const) : ("member" as const),
                scopes: [kind === "read" ? "read" : "*"],
                ...(days ? { expiresDays: Number(days) } : {}),
              };
              const what = JSON.stringify(body);
              if (request && request.what !== what)
                return here(
                  "The key you asked for before may be made: no clear answer came. Look at the list. If it is there, end it, because its text was not shown.",
                );
              const answer = await ask(api.post("/api/api-keys", { body, headers: { "Idempotency-Key": (request ??= { what, id: crypto.randomUUID() }).id } }));
              if (!page.shown()) return undefined;
              if (uncertain(answer)) {
                request.unsure = true;
                return "No clear answer came, so the key may be made or not. Try again: that makes no second one.";
              }
              // After an uncertain try, a refusal such as "too often" does not say that the first one made nothing.
              if (answer.ok || !request.unsure || answer.error.code === "IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY") request = undefined;
              if (!answer.ok)
                return refusal(answer, {
                  VALIDATION_ERROR: "Type a name of 1 to 100 letters.",
                  IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY: "The key was made by the try before, and ended since. Press the button again for a new one.",
                });
              const { rawKey, key } = answer.data;
              if (rawKey === null)
                return here(`The key “${key.name}” was made by the try before, but its text got lost on the way. End it in the list and make a new one.`);
              return once(
                page,
                [
                  line(
                    "This is the key ",
                    bold(named(key.name)),
                    " for ",
                    bold(named(workspace.name)),
                    key.expires_at ? `. It works until ${when(key.expires_at)}.` : ". It works until you end it.",
                  ),
                  bold("Save it now in a safe place. You cannot see it again."),
                  "Whoever has it can use this workspace, so do not send it in an email or a chat.",
                ],
                rawKey,
                () => here(),
              );
            },
          ),
          role.box,
          end.box,
        ),
      );
    }

    const over = (key: (typeof list.keys)[number]) => key.revoked || (key.expires_at !== null && Date.parse(key.expires_at) <= Date.now());
    const works = list.keys.filter((key) => !over(key));
    const ended = list.keys.filter(over);
    page.add(h("h2", {}, "Keys"));
    if (works.length === 0) page.add(text("There are no keys that work."));
    else
      page.add(
        h(
          "ul",
          { class: "cards" },
          ...works.map((key) => {
            const may = key.role === "admin" ? "What an admin may do" : "What a member may do";
            const stop = button("End", () =>
              sure(
                page,
                [
                  line("The key ", bold(named(key.name)), ` (${key.key_prefix}…) of `, bold(named(workspace.name)), " stops working at once, and for good."),
                  "Every program that uses it is refused from then on. Give it another key first if it has to go on.",
                ],
                "End this key",
                async () => {
                  const answer = await ask(api.delete("/api/api-keys/{id}", { path: { id: key.id } }));
                  if (!page.shown()) return undefined;
                  if (answer.ok) return here("The key is ended.");
                  if (answer.error.code === "NOT_FOUND") return here("This was changed meanwhile. Here is how it is now.");
                  return refusal(answer, { NO_ANSWER: "No clear answer came, so the key may still work. You can safely try again." });
                },
                here,
              ),
            );
            stop.setAttribute("aria-label", `End the key ${key.name} (${key.key_prefix})`);
            return h(
              "li",
              {},
              h(
                "div",
                {},
                bold(named(key.name)),
                h("p", { class: "hint" }, `Starts with ${key.key_prefix}`),
                h("p", { class: "hint" }, key.scopes.includes("*") ? may : `Only reads: ${may.toLowerCase()}, without changes`),
                h("p", { class: "hint" }, key.last_used_at ? `Last used ${when(key.last_used_at)}` : "Never used"),
                h("p", { class: "hint" }, key.expires_at ? `Works until ${when(key.expires_at)}` : "Has no end date"),
                key.stopped_reason !== null && h("p", { class: "problem" }, STOPPED[key.stopped_reason] ?? "Does not work"),
              ),
              stop,
            );
          }),
        ),
      );
    if (ended.length > 0)
      page.add(
        h("h2", {}, "Keys that are over"),
        h(
          "ul",
          { class: "links" },
          ...ended.map((key) =>
            h("li", {}, named(key.name), h("p", { class: "hint" }, `Started with ${key.key_prefix}. ${key.revoked ? "Ended" : "Its time is over"}`)),
          ),
        ),
      );
  },
};
