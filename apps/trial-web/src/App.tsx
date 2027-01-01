import { useCallback, useState } from "react";
import { Claimed } from "./Claimed.tsx";
import { Start } from "./Start.tsx";
import { TrialScreen } from "./Trial.tsx";
import { loadSession, saveSession } from "./session.ts";
import type { Session } from "./session.ts";
import { SITE } from "./api.ts";
import { contactLink } from "./legal.ts";
import { Announce, Out, Warning } from "./ui.tsx";

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession);
  const [remembered, setRemembered] = useState(true);
  const [refused, setRefused] = useState<string | undefined>();
  const [said, setSaid] = useState<Array<{ text: string; at: number }>>([]);
  const announce = useCallback((text: string) => setSaid((last) => [...last.slice(-2), { text, at: (last.at(-1)?.at ?? 0) + 1 }]), []);

  const remember = useCallback((next: Session | null) => {
    setRemembered(saveSession(next));
    setSession(next);
  }, []);
  const restart = useCallback(
    (reason?: string) => {
      setRefused(reason);
      remember(null);
    },
    [remember],
  );

  return (
    <Announce value={announce}>
      <header className="top">
        <Out href="https://tangebricks.com">
          <img src="/tangebricks.svg" alt="tangebricks" width="129" height="23" />
        </Out>
        <Out href="https://github.com/tangebricks/tangebricks">Source on GitHub</Out>
      </header>
      <main>
        {!remembered && session?.key && (
          <Warning>Your browser does not let this page remember the trial. Do not reload or close this tab, or you will lose it.</Warning>
        )}
        {session?.claimed ? (
          <Claimed appUrl={session.appUrl} aiOff={session.aiOff} onRestart={restart} />
        ) : session?.key ? (
          <TrialScreen key={session.key} session={session} trialKey={session.key} remember={remember} onRestart={restart} />
        ) : (
          <Start refused={refused} onStart={remember} />
        )}
      </main>
      <footer className="foot">
        <p>
          {SITE.operator.name}, {SITE.operator.country}, runs this page. Contact: <a href={contactLink(SITE.operator.contact)}>{SITE.operator.contact}</a>
        </p>
        <p>
          <Out href="/terms">Terms</Out> <Out href="/privacy">Privacy notice</Out>
        </p>
      </footer>
      {/* Added one by one and read one by one: two things said at once must not replace each other. */}
      <div role="status" aria-atomic="false" className="sr-only">
        {said.map(({ text, at }) => (
          <p key={at}>{text}</p>
        ))}
      </div>
    </Announce>
  );
}
