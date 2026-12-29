import { useEffect, useRef, useState } from "react";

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

/** Cloudflare Turnstile. A pass works once: give the component a new `key` to ask for another. */
export function BotCheck({ siteKey, action, onToken }: { siteKey: string; action: string; onToken(token: string | null): void }) {
  const box = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState<"load" | "finish" | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let id: string | undefined;
    let gone = false;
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
            onToken(null);
            if (id) turnstile()?.remove(id);
            id = undefined;
            setFailed("finish");
            return true;
          },
        });
      })
      .catch(() => !gone && setFailed("load"));
    return () => {
      gone = true;
      if (id) turnstile()?.remove(id);
    };
  }, [siteKey, action, onToken, attempt]);

  if (!failed) return <div ref={box} className="bot-check" />;
  return (
    <div className="bot-check-failed" role="alert">
      <p>
        {failed === "load"
          ? "The bot check could not load. An ad blocker or your network may be blocking challenges.cloudflare.com."
          : "The bot check did not finish. Please try it again, or use another browser."}
      </p>
      <button
        type="button"
        className="button small"
        onClick={() => {
          setFailed(null);
          setAttempt(attempt + 1);
        }}
      >
        Try the bot check again
      </button>
    </div>
  );
}
