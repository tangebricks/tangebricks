import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { forgetTrial, getCodes, getTrial, httpsUrl } from "./api.ts";
import type { Code, Trial } from "./api.ts";
import { AFTER_CLAIM, FAILED, STEP_TEXT } from "./copy.ts";
import { CannotDo, Locally, Steps } from "./parts.tsx";
import type { Session } from "./session.ts";
import { Unreachable } from "./Start.tsx";
import { Announce, Copy, Heading, Line, Notice, Out, Warning } from "./ui.tsx";

/** How long a start that got no answer may still turn up at the backend (its bot check alone may take 10 seconds). */
const LATE_START_MS = 20_000;

interface Props {
  session: Session;
  trialKey: string;
  remember(session: Session | null): void;
  onRestart(reason?: string): void;
}

export function TrialScreen({ session, trialKey, remember, onRestart }: Props) {
  const [trial, setTrial] = useState<Trial | null>(null);
  const [endsAt, setEndsAt] = useState(0);
  const [lost, setLost] = useState(false);
  const latest = useRef({ session, remember, onRestart });
  latest.current = { session, remember, onRestart };
  const poll = useRef<() => Promise<boolean>>(async () => false);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asking: Promise<boolean> | undefined;
    const again = (ms: number) => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(() => void ask(), ms);
    };
    const over = () => {
      stopped = true;
      clearTimeout(timer);
    };
    /** Asks once. True when the backend answered. */
    const once = async (): Promise<boolean> => {
      const answer = await getTrial(trialKey);
      if (stopped) return true;
      const { session, remember, onRestart } = latest.current;
      if (!answer.ok && answer.code !== "not_found") {
        setLost(true);
        again(3_000);
        return false;
      }
      setLost(false);
      if (!answer.ok) {
        // Known before and gone now: the backend forgets a trial an hour after its end.
        if (session.known) {
          over();
          setTrial({ state: "expired", steps: [] });
        } else if (Date.now() - session.sentAt < LATE_START_MS) again(2_000);
        else {
          over();
          onRestart("lost");
        }
        return true;
      }
      const next = answer.data;
      const appUrl = httpsUrl(next.app?.url) ?? undefined;
      if (!session.known || (appUrl && appUrl !== session.appUrl))
        remember({ ...session, known: true, ...(appUrl ? { appUrl } : {}), ...(next.app?.aiAvailable === false ? { aiOff: true } : {}) });
      if (next.secondsLeft !== undefined) setEndsAt(Date.now() + next.secondsLeft * 1000);
      setTrial(next);
      if (next.state === "working") again(1_000);
      else if (next.state === "ready") again(30_000);
      else over();
      return true;
    };
    const ask = () => (asking ??= once().finally(() => (asking = undefined)));
    poll.current = ask;
    // A sleeping tab's timers stop: look again as soon as it is back.
    const back = () => {
      if (document.visibilityState === "visible" && !stopped) void ask();
    };
    document.addEventListener("visibilitychange", back);
    void ask();
    return () => {
      over();
      document.removeEventListener("visibilitychange", back);
    };
  }, [trialKey]);

  const end = useCallback(() => setTrial((now) => (now?.state === "ready" ? { state: "expired", steps: now.steps } : now)), []);
  const claimed = useCallback(() => {
    const { session, remember } = latest.current;
    remember({ sentAt: session.sentAt, claimed: true, ...(session.appUrl ? { appUrl: session.appUrl } : {}), ...(session.aiOff ? { aiOff: true } : {}) });
  }, []);

  if (!trial) {
    if (lost) return <Unreachable trial={session.known ? "known" : "unsure"} onRetry={() => poll.current()} />;
    return (
      <Heading tab="Looking for your trial" lead="This can take a few seconds.">
        Looking for your trial
      </Heading>
    );
  }
  const trouble = lost && (
    <Warning over="The trial service answers again.">
      We lost contact with the trial service. The trial carries on without this page. Trying again every few seconds.
    </Warning>
  );
  if (trial.state === "working") return <Working trial={trial} trouble={trouble} />;
  if (trial.state === "failed") return <Failed trial={trial} onRestart={onRestart} />;
  // `forget` also ends a trial its visitor did not want: only this tab knows whether the app was claimed.
  if (trial.state !== "ready" || !httpsUrl(trial.app?.url) || !httpsUrl(trial.claim?.url)) return <Ended onRestart={onRestart} onClaimed={claimed} />;
  return <Ready trial={trial} trialKey={trialKey} endsAt={endsAt} trouble={trouble} onEnd={end} onClaimed={claimed} />;
}

function Working({ trial, trouble }: { trial: Trial; trouble: ReactNode }) {
  const announce = useContext(Announce);
  const done = trial.steps.filter((step) => step.status === "done").length;
  const running = trial.steps.findIndex((step) => step.status === "running");
  useEffect(() => {
    const step = trial.steps[running];
    if (step) announce(`Step ${running + 1} of ${trial.steps.length}: ${STEP_TEXT[step.id] ?? step.id}`);
    // One announcement a step, not one an answer: `trial` is left out on purpose.
  }, [running, announce]);
  return (
    <>
      <Heading
        tab={`${done} of ${trial.steps.length} done`}
        lead="This usually takes one to two minutes, sometimes a few more. You can look at another tab meanwhile. If you reload this page, the setup carries on."
      >
        Setting up your app
      </Heading>
      {trouble}
      <div className="columns">
        <section className="panel main">
          <div className="row">
            <h2>What is happening now</h2>
            <p className="count">
              {done} of {trial.steps.length} done
            </p>
          </div>
          <Steps steps={trial.steps} />
          <p className="note">
            The last step can take a while. A new address may not answer at all for a minute or more, and then it misses some requests. We wait until it has
            answered for 10 seconds without a miss, and give up after five minutes.
          </p>
        </section>
        <aside>
          <CannotDo />
        </aside>
      </div>
    </>
  );
}

function Failed({ trial, onRestart }: { trial: Trial; onRestart(): void }) {
  const reason = FAILED[trial.error?.code ?? ""] ?? FAILED.deploy_failed!;
  return (
    <>
      <Heading tab="Setup failed" lead={reason.text}>
        {reason.title}
      </Heading>
      <div className="actions above">
        <button type="button" className="button primary" onClick={() => onRestart()}>
          Start again
        </button>
        <p className="note">This try counts towards the trials your network can start in an hour.</p>
      </div>
      <div className="columns">
        <section className="panel main">
          <h2>How far it got</h2>
          <Steps steps={trial.steps} />
        </section>
        <aside>
          <Locally title="Or make one on your computer" />
        </aside>
      </div>
    </>
  );
}

function Ended({ onRestart, onClaimed }: { onRestart(): void; onClaimed(): void }) {
  return (
    <>
      <Heading
        tab="Trial ended"
        lead="If you did not claim the app, Cloudflare deletes it with everything in it. We have deleted our copies of its address, its codes key and the link to keep it."
      >
        This trial has ended
      </Heading>
      <div className="actions above">
        <button type="button" className="button primary" onClick={() => onRestart()}>
          Start another trial
        </button>
        <button type="button" className="button" onClick={onClaimed}>
          I claimed it in time
        </button>
      </div>
      <p>
        The steps for a claimed app are also in <Out href={AFTER_CLAIM}>this guide</Out>.
      </p>
      <div className="narrow panel">
        <Locally tried />
      </div>
    </>
  );
}

const clock = (ms: number) => {
  const all = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(all / 60)}:${String(all % 60).padStart(2, "0")}`;
};

function TimeLeft({ endsAt, onEnd }: { endsAt: number; onEnd(): void }) {
  const announce = useContext(Announce);
  const [now, setNow] = useState(Date.now);
  const left = endsAt - now;
  const minutes = Math.ceil(left / 60_000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (left <= 0) onEnd();
  }, [left, onEnd]);
  useEffect(() => {
    if ([10, 5, 1].includes(minutes)) announce(`${minutes} ${minutes === 1 ? "minute" : "minutes"} left to keep this app`);
  }, [minutes, announce]);
  return (
    <p className="time" data-low={minutes <= 10}>
      <span className="clock" role="timer">
        {clock(left)}
      </span>
      <span>left, until {new Date(endsAt).toLocaleTimeString([], { timeStyle: "short" })}</span>
    </p>
  );
}

function Ready(props: { trial: Trial; trialKey: string; endsAt: number; trouble: ReactNode; onEnd(): void; onClaimed(): void }) {
  const { trial, trialKey, endsAt, trouble, onEnd, onClaimed } = props;
  const appUrl = httpsUrl(trial.app?.url)!;
  return (
    <>
      <Heading tab="Your app is ready" lead="It is a real app on the internet, and it is running now.">
        Your app is ready
      </Heading>
      {trouble}
      <div className="columns ready-screen">
        <div className="main">
          <section className="panel">
            <h2>Open it</h2>
            <Line text={appUrl} what="your app's address" />
            <div className="actions">
              <Out href={appUrl} className="button primary">
                Open your app
              </Out>
            </div>
          </section>
          <Codes trialKey={trialKey} />
          <CannotDo ai={trial.app?.aiAvailable ?? true} />
        </div>
        <aside>
          <Keep trialKey={trialKey} claimUrl={httpsUrl(trial.claim?.url)!} endsAt={endsAt} onEnd={onEnd} onClaimed={onClaimed} />
          <Locally tried />
          <details>
            <summary>How we set it up</summary>
            <Steps steps={trial.steps} />
          </details>
        </aside>
      </div>
    </>
  );
}

function Codes({ trialKey }: { trialKey: string }) {
  const announce = useContext(Announce);
  const [codes, setCodes] = useState<Code[]>([]);
  const [quiet, setQuiet] = useState(false);
  const seen = useRef<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    const ask = async () => {
      clearTimeout(timer);
      if (stopped || document.visibilityState !== "visible") return;
      // The app allows about 30 reads a minute.
      const wait = last + 3_000 - Date.now();
      if (wait > 0) {
        timer = setTimeout(() => void ask(), wait);
        return;
      }
      last = Date.now();
      const answer = await getCodes(trialKey);
      if (stopped) return;
      setQuiet(!answer.ok);
      if (answer.ok) {
        setCodes(answer.data.codes);
        const newest = answer.data.codes[0];
        const mark = newest ? `${newest.sentAt} ${newest.code}` : "";
        if (newest && mark !== seen.current) announce(`Sign-in code for ${newest.email}: ${[...newest.code].join(" ")}`);
        seen.current = mark;
      }
      clearTimeout(timer);
      timer = setTimeout(() => void ask(), 4_000);
    };
    // People come back to this tab to fetch their code.
    const back = () => void ask();
    document.addEventListener("visibilitychange", back);
    void ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, [trialKey, announce]);

  return (
    <section className="panel">
      <h2>Sign in with a code from here</h2>
      <p>
        A trial cannot send email, so your codes appear here. In your app, type an email address and choose “Email me a code”. Then come back to this tab. Use
        your own address if you may keep the app. A code works once, for 5 minutes. The sign-in link does not work in a trial.
      </p>
      <div className="well codes">
        {codes.length === 0 ? (
          <p className="note">No code yet. Ask for one in your app.</p>
        ) : (
          <ul>
            {codes.map((entry, index) => (
              <li key={`${entry.sentAt} ${entry.code} ${index}`} data-newest={index === 0}>
                <code>{entry.code}</code>
                <span className="who">
                  {entry.email}
                  {entry.sentAt && !Number.isNaN(Date.parse(entry.sentAt)) && (
                    <small>{new Date(entry.sentAt).toLocaleTimeString([], { timeStyle: "short" })}</small>
                  )}
                </span>
                {index === 0 && <Copy text={entry.code} what="the newest code" />}
              </li>
            ))}
          </ul>
        )}
      </div>
      {quiet && <Warning over="We can read the codes again.">We cannot read the codes right now. Trying again every few seconds.</Warning>}
    </section>
  );
}

function Keep(props: { trialKey: string; claimUrl: string; endsAt: number; onEnd(): void; onClaimed(): void }) {
  const { trialKey, claimUrl, endsAt, onEnd, onClaimed } = props;
  const announce = useContext(Announce);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const question = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking) question.current?.focus();
    else if (wasAsking.current) opener.current?.focus();
    wasAsking.current = asking;
  }, [asking]);

  const confirm = async (clicks: number) => {
    // The second click of a double click on "I have claimed it" may land on this button: it must not delete.
    if (busy || clicks > 1) return;
    setBusy(true);
    setFailed(false);
    announce("Deleting our copies");
    const answer = await forgetTrial(trialKey);
    // `not_found`: nothing of the trial is left there, so there is nothing to delete either.
    if (answer.ok || answer.code === "not_found") return onClaimed();
    setBusy(false);
    setFailed(true);
  };

  return (
    <section className="panel keep">
      <h2>Keep this app</h2>
      <TimeLeft endsAt={endsAt} onEnd={onEnd} />
      {!asking ? (
        <>
          <p>After that, Cloudflare deletes the app and everything in it. To keep it, move it into your own Cloudflare account.</p>
          <Out href={claimUrl} className="button primary">
            Keep this app
          </Out>
          <p>
            Cloudflare asks you to sign in or make an account. Finish every step there before the time is up. Opening the page is not enough. Then come back to
            this tab: it shows how to sign in from then on. If you lose the tab, the same steps are in <Out href={AFTER_CLAIM}>this guide</Out>. Anyone who has
            this link can take the app, so do not share it.
          </p>
          <button ref={opener} type="button" className="button" onClick={() => setAsking(true)}>
            I have claimed it
          </button>
        </>
      ) : (
        <>
          <h3 ref={question} tabIndex={-1}>
            Is the app in your Cloudflare account now?
          </h3>
          <p>
            We cannot see this ourselves. Check that Cloudflare says it is done. If its dashboard says “No access” at first, wait a minute and refresh. When you
            confirm:
          </p>
          <ul className="plain">
            <li>We delete our copies of the app's address, its codes key and the link to keep it.</li>
            <li>This page stops showing sign-in codes. The next page shows how to read them yourself.</li>
          </ul>
          <p>If the app is not in your account yet, you lose the way to keep it.</p>
          {failed && (
            <Notice title="We got no answer" tone="danger">
              Our copies may still be there. Please try again.
            </Notice>
          )}
          <div className="actions">
            <button type="button" className="button" onClick={() => setAsking(false)}>
              Not yet
            </button>
            <button type="button" className="button primary" aria-disabled={busy} onClick={(event) => void confirm(event.detail)}>
              {busy ? "Deleting…" : "Yes, delete your copies"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
