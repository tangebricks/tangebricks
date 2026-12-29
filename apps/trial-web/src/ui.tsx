import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

/** Says something once through the page's one live region. */
export const Announce = createContext<(text: string) => void>(() => {});

let firstScreen = true;

/** A screen's heading and tab title. It takes focus when the screen changes, so nobody is left on a control that is gone. */
export function Heading({ children, tab, lead }: { children: ReactNode; tab: string; lead?: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!firstScreen) ref.current?.focus();
    firstScreen = false;
  }, []);
  useEffect(() => {
    document.title = `${tab} · tangebricks`;
  }, [tab]);
  return (
    <header className="heading">
      <h1 ref={ref} tabIndex={-1}>
        {children}
      </h1>
      {lead && <p className="lead">{lead}</p>}
    </header>
  );
}

/** A link out: the other side learns neither where it came from nor how to reach this page. */
export function Out({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return (
    <a href={href} className={className} target="_blank" rel="noopener noreferrer">
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

export function Copy({ text, what }: { text: string; what: string }) {
  const announce = useContext(Announce);
  const [label, setLabel] = useState("Copy");
  useEffect(() => {
    if (label === "Copy") return;
    const timer = setTimeout(() => setLabel("Copy"), 2_000);
    return () => clearTimeout(timer);
  }, [label]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setLabel("Copied");
      announce(`Copied ${what}`);
    } catch {
      setLabel("Not copied");
      announce("Your browser did not allow copying. Select the text and copy it yourself.");
    }
  };
  return (
    <button type="button" className="button small" onClick={() => void copy()}>
      {label}
      <span className="sr-only"> {what}</span>
    </button>
  );
}

/** A line of text to take away: an address or a command. */
export function Line({ text, what }: { text: string; what: string }) {
  return (
    <div className="line">
      <code>{text}</code>
      <Copy text={text} what={what} />
    </div>
  );
}

/** Trouble that passes by itself. Said when it comes and when it goes. */
export function Warning({ children, over }: { children: string; over?: string }) {
  const announce = useContext(Announce);
  useEffect(() => {
    announce(children);
    return () => {
      if (over) announce(over);
    };
  }, [announce, children, over]);
  return <p className="warning">{children}</p>;
}

export function Notice({ title, children, tone = "warn" }: { title: string; children: ReactNode; tone?: "warn" | "danger" }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div ref={ref} tabIndex={-1} className={`notice ${tone}`}>
      <h2>{title}</h2>
      <p>{children}</p>
    </div>
  );
}
