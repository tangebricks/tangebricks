import type { ApiAnswer } from "../../client/api.ts";
import { api, ask, isSignedOut, words } from "../frame/api.ts";
import { go, load, sessionEnded, signOut, stillYou } from "../frame/app.ts";
import type { Screen } from "../frame/app.ts";
import { button, h, say, text, when } from "../frame/ui.ts";

/** Ends something, then shows the list again. */
async function end(call: () => Promise<ApiAnswer<unknown>>, done: string): Promise<void> {
  if (!(await stillYou())) return;
  const answer = await ask(call());
  // Not there any more: it ended by itself, which is what the person wanted.
  if (answer.ok || answer.status === 404) go("sessions", done);
  else if (isSignedOut(answer.status, answer.error)) sessionEnded();
  else say(words(answer));
}

export const sessions: Screen = {
  name: "sessions",
  title: "Where you are signed in",
  for: "signed-in",
  async show(page) {
    const answer = await load(page, () => api.get("/api/auth/sessions"));
    if (!answer) return;
    const others = answer.sessions.filter((session) => !session.current);
    page.add(
      h(
        "ul",
        { class: "cards" },
        ...answer.sessions.map((session) => {
          const last = session.current ? "This device, now" : `Last used ${when(session.lastUsedAt)}`;
          const stop = session.current
            ? button("Sign out", signOut)
            : button("Sign out", () => end(() => api.delete("/api/auth/sessions/{id}", { path: { id: session.id } }), `${session.device} is signed out.`));
          stop.setAttribute("aria-label", session.current ? "Sign out this device" : `Sign out ${session.device}, last used ${when(session.lastUsedAt)}`);
          return h(
            "li",
            {},
            h("div", {}, h("strong", {}, session.device), h("p", { class: "hint" }, last), h("p", { class: "hint" }, `Signed in ${when(session.signedInAt)}`)),
            stop,
          );
        }),
      ),
    );
    if (others.length === 0) page.add(text("You are signed in nowhere else."));
    else
      page.add(
        button("Sign out everywhere else", () => end(() => api.post("/api/auth/sessions/revoke-others"), "You are signed out everywhere else."), "main"),
      );
  },
};
