import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { getConfig, httpsUrl, startTrial } from "./api.ts";
import type { Config } from "./api.ts";
import { BotCheck } from "./BotCheck.tsx";
import { PRIVACY, PRIVACY_APP, PRIVACY_INTRO, REFUSED, TEMPLATE } from "./copy.ts";
import { CannotDo, Locally, Steps } from "./parts.tsx";
import { newKey, saveSession } from "./session.ts";
import type { Session } from "./session.ts";
import { Announce, Heading, Notice, Out } from "./ui.tsx";

export function Start({ refused, onStart }: { refused?: string | undefined; onStart(session: Session | null): void }) {
  const [config, setConfig] = useState<Config | "loading" | "off" | "unreachable">("loading");
  const load = useCallback(async () => {
    const answer = await getConfig();
    if (!answer.ok) {
      setConfig("unreachable");
      return false;
    }
    const { enabled, templates, turnstile, cloudflareTerms: terms } = answer.data;
    const usable = enabled && templates?.includes(TEMPLATE) && turnstile?.siteKey && httpsUrl(terms?.termsOfService) && httpsUrl(terms?.privacyPolicy);
    setConfig(usable ? answer.data : "off");
    return true;
  }, []);
  useEffect(() => void load(), [load]);

  if (config === "loading") return <p className="lead waiting">Loading…</p>;
  if (config === "off") return <Off />;
  if (config === "unreachable") return <Unreachable onRetry={load} />;
  return <Form config={config} refused={refused} onStart={onStart} onOff={() => setConfig("off")} />;
}

function Off() {
  return (
    <>
      <Heading tab="Trials are off" lead="Please come back later, or make an app on your own computer now.">
        Trials are switched off right now
      </Heading>
      <div className="narrow panel">
        <Locally />
      </div>
    </>
  );
}

export function Unreachable({ onRetry, trial }: { onRetry(): Promise<boolean>; trial?: "known" | "unsure" }) {
  const announce = useContext(Announce);
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    const answered = await onRetry();
    if (answered) return;
    setBusy(false);
    announce("Still no answer from the trial service");
  };
  return (
    <>
      <Heading
        tab="No connection"
        lead={
          trial === "known"
            ? "Your trial is not lost. This tab still has its key, and the trial carries on without this page."
            : trial === "unsure"
              ? "We do not know yet whether your trial started. If it did, this tab finds it again."
              : "Check your internet connection. If it works, the trouble is on our side."
        }
      >
        We cannot reach the trial service
      </Heading>
      <button type="button" className="button primary" aria-disabled={busy} onClick={() => !busy && void retry()}>
        {busy ? "Trying…" : "Try again"}
      </button>
      {!trial && (
        <div className="narrow panel gap-above">
          <Locally />
        </div>
      )}
    </>
  );
}

function Form(props: { config: Config; refused?: string | undefined; onStart(session: Session | null): void; onOff(): void }) {
  const { config, onStart, onOff } = props;
  const announce = useContext(Announce);
  const [accepted, setAccepted] = useState(false);
  const [wanted, setWanted] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [missing, setMissing] = useState<"terms" | "bot" | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(props.refused);
  const box = useRef<HTMLInputElement>(null);

  const start = async () => {
    if (busy) return;
    if (!accepted) {
      setMissing("terms");
      box.current?.focus();
      return;
    }
    if (!token) {
      setMissing("bot");
      return;
    }
    setMissing(null);
    setRefused(undefined);
    setBusy(true);
    announce("Starting");
    const session: Session = { key: newKey(), sentAt: Date.now() };
    // Kept before it is sent: a reload during the request finds the trial again.
    saveSession(session);
    const answer = await startTrial(session.key!, TEMPLATE, token);
    // With no clear answer the trial may have started all the same: the trial screen asks with this key.
    if (answer.ok || ["unreachable", "unavailable"].includes(answer.code)) return onStart(answer.ok ? { ...session, known: true } : session);
    saveSession(null);
    setBusy(false);
    if (answer.code === "trials_off") return onOff();
    setToken(null);
    setRound(round + 1);
    setRefused(answer.code);
  };

  const reason = refused ? (REFUSED[refused] ?? REFUSED.other!) : null;
  return (
    <>
      <Heading
        tab="Try a real app"
        lead="We set up a working app for you in a temporary Cloudflare account. It usually takes one to two minutes. The app is yours for up to 60 minutes, and you can keep it if you like it."
      >
        Try a real app, no account needed
      </Heading>
      {reason && (
        <Notice key={round} title={reason.title}>
          {reason.text}
        </Notice>
      )}
      <div className="columns">
        <div className="main">
          <section className="panel">
            <h2>Start your app</h2>
            <p>
              You get a starter for an AI product. People sign in with a code and create workspaces, and credits, plans and usage records are built in behind
              it.
            </p>
            <div className="well form">
              <label className="accept">
                <input
                  ref={box}
                  type="checkbox"
                  checked={accepted}
                  aria-invalid={missing === "terms"}
                  aria-describedby={missing === "terms" ? "why-not" : undefined}
                  onChange={(event) => {
                    setAccepted(event.target.checked);
                    if (event.target.checked) setWanted(true);
                    setMissing(null);
                  }}
                />
                <span>
                  I have read and accept the <Out href="/terms">trial terms</Out> of this page, and Cloudflare's{" "}
                  <Out href={config.cloudflareTerms.termsOfService}>terms of service</Out> and{" "}
                  <Out href={config.cloudflareTerms.privacyPolicy}>privacy policy</Out>.
                </span>
              </label>
              {wanted ? (
                <BotCheck key={round} siteKey={config.turnstile.siteKey} action={config.turnstile.action} onToken={setToken} />
              ) : (
                <p className="bot-check note">Cloudflare's bot check loads here once you accept.</p>
              )}
            </div>
            <div className="actions">
              <button
                type="button"
                className="button primary"
                aria-disabled={busy}
                aria-describedby={missing && !token ? "why-not" : undefined}
                onClick={() => void start()}
              >
                {busy ? "Starting…" : "Start my app"}
              </button>
              <p id="why-not" className="why-not" role="alert">
                {missing === "terms" && "Tick the box to accept our terms and Cloudflare's documents first."}
                {missing === "bot" && !token && "Wait for the bot check to finish, then press this again."}
              </p>
            </div>
            <p className="note">
              Before you start, see <a href="#privacy">what we keep, and for how long</a>.
            </p>
          </section>
          <section className="privacy" aria-labelledby="privacy">
            <h2 id="privacy">What we keep, and for how long</h2>
            <p>{PRIVACY_INTRO}</p>
            <dl>
              {PRIVACY.map(([what, text]) => (
                <div key={what}>
                  <dt>{what}</dt>
                  <dd>{text}</dd>
                </div>
              ))}
            </dl>
            <p>{PRIVACY_APP}</p>
            <p>
              The full <Out href="/privacy">privacy notice</Out> also says who else gets data and how to reach us.
            </p>
          </section>
        </div>
        <aside>
          <section className="aside-section">
            <h2>What happens when you start</h2>
            <Steps />
          </section>
          <CannotDo />
        </aside>
      </div>
    </>
  );
}
