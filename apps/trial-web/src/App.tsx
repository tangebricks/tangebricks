import { useCallback, useState } from "react";
import { Claimed } from "./Claimed.tsx";
import { Start } from "./Start.tsx";
import { TrialScreen } from "./Trial.tsx";
import { loadSession, saveSession } from "./session.ts";
import type { Session } from "./session.ts";
import { Announce, Out } from "./ui.tsx";

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession);
  const [remembered, setRemembered] = useState(true);
  const [refused, setRefused] = useState<string | undefined>();
  const [said, setSaid] = useState({ text: "", at: 0 });
  const announce = useCallback((text: string) => setSaid((last) => ({ text, at: last.at + 1 })), []);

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
        <a href="https://tangebricks.com" rel="noreferrer">
          <img src="/tangebricks.svg" alt="tangebricks" width="129" height="23" />
        </a>
        <Out href="https://github.com/tangebricks/tangebricks">Source on GitHub</Out>
      </header>
      <main>
        {!remembered && session?.key && (
          <p className="warning">Your browser does not let this page remember the trial. Do not reload or close this tab, or you will lose it.</p>
        )}
        {session?.claimed ? (
          <Claimed appUrl={session.appUrl} onRestart={restart} />
        ) : session?.key ? (
          <TrialScreen key={session.key} session={session} trialKey={session.key} remember={remember} onRestart={restart} />
        ) : (
          <Start refused={refused} onStart={remember} />
        )}
      </main>
      {/* The key makes the same words said twice be read twice. */}
      <div role="status" className="sr-only">
        <span key={said.at}>{said.text}</span>
      </div>
    </Announce>
  );
}
