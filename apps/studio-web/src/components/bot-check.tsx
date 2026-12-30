import { useEffect, useRef, useState } from "react";
import { SIGN_UP_COPY } from "../copy/auth.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";

// Story 16.7: Cloudflare Turnstile on the sign-up form, only for a Studio that has its keys. The same loader and widget
// options as the Try page (apps/trial-web/src/BotCheck.tsx), in Studio's own parts.

interface Turnstile {
  render(element: HTMLElement, options: Record<string, unknown>): string | undefined;
  remove(id: string): void;
}
const turnstile = () => (globalThis as { turnstile?: Turnstile }).turnstile;

let loading: Promise<void> | undefined;
function load(): Promise<void> {
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.onload = () => (turnstile() ? resolve() : reject(new Error("no bot check")));
    script.onerror = () => {
      script.remove();
      reject(new Error("no bot check"));
    };
    document.head.append(script);
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/** A pass works once: give the component a new `key` to ask for another. */
export function BotCheck({ siteKey, action, onToken }: { siteKey: string; action: string; onToken(token: string | null): void }) {
  const box = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let id: string | undefined;
    let gone = false;
    const fail = () => {
      onToken(null);
      if (!gone) setFailed(true);
    };
    onToken(null);
    load()
      .then(() => {
        if (gone || !box.current) return;
        id = turnstile()!.render(box.current, {
          sitekey: siteKey,
          action,
          theme: "dark",
          // The flexible widget needs 300px.
          size: box.current.clientWidth < 300 ? "compact" : "flexible",
          callback: (token: string) => onToken(token),
          "expired-callback": () => onToken(null),
          "error-callback": () => {
            fail();
            return true;
          },
        });
      })
      .catch(fail);
    return () => {
      gone = true;
      if (id) turnstile()?.remove(id);
    };
  }, [siteKey, action, onToken, attempt]);

  if (!failed) return <div ref={box} data-testid="bot-check" />;
  return (
    <div role="alert" className="flex flex-col items-start gap-3">
      <Callout variant="danger" title={SIGN_UP_COPY.botFailedTitle}>
        {SIGN_UP_COPY.botFailed}
      </Callout>
      <Button
        variant="secondary"
        onClick={() => {
          setFailed(false);
          setAttempt(attempt + 1);
        }}
      >
        {SIGN_UP_COPY.botAgain}
      </Button>
    </div>
  );
}
