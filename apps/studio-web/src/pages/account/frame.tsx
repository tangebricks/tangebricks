import type { ReactNode, Ref } from "react";
import { useBlocker } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import { ACCOUNT_COPY } from "../../copy/account.ts";
import { useLeaving } from "../../shell/deleted.ts";
import { Link } from "../../ui/link.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { Toaster } from "../../ui/toast.tsx";

// Story 16.8: the frame of the account and organization pages. They stand outside Studio's shell, because somebody without a
// project, with an unconfirmed address, or just deleted has no shell to show them in; the same page fits a phone.

export function OwnFrame({
  title,
  description,
  titleRef,
  back = true,
  testId,
  children,
}: {
  title: string;
  description?: string;
  titleRef?: Ref<HTMLHeadingElement>;
  back?: boolean;
  testId: string;
  children: ReactNode;
}) {
  return (
    <main data-testid={testId} className="h-dvh overflow-x-hidden overflow-y-auto bg-surface-0 px-4 py-6 text-text-primary">
      <div className="mx-auto flex w-full max-w-2xl min-w-0 flex-col gap-6 wrap-anywhere">
        {back ? (
          <nav>
            <Link to="/">{ACCOUNT_COPY.back}</Link>
          </nav>
        ) : null}
        <PageHeader title={title} {...(description ? { description } : {})} {...(titleRef ? { titleRef } : {})} />
        {children}
      </div>
      <Toaster />
    </main>
  );
}

export function OwnSection({ id, heading, headingRef, children }: { id: string; heading: string; headingRef?: Ref<HTMLHeadingElement>; children: ReactNode }) {
  return (
    <section id={id} data-testid={id} aria-labelledby={`${id}-heading`} className="flex min-w-0 flex-col gap-4 rounded-md elev-1 p-5">
      <h2 id={`${id}-heading`} ref={headingRef} tabIndex={-1} className="type-h2 rounded-xs text-text-primary outline-hidden focus-visible:focus-ring">
        {heading}
      </h2>
      {children}
    </section>
  );
}

export function Lines({ title, lines }: { title: string; lines: readonly string[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="type-label text-text-primary">{title}</h3>
      <ul className="flex min-w-0 list-disc flex-col gap-1 pl-5 type-body text-text-secondary">
        {lines.map((line, i) => (
          <li key={`${i}-${line}`}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/** Keeps the person on the page until the answer is there: it is shown nowhere else. Asks the store, which is ahead of the render. */
export function useStayWhile(working: boolean): void {
  useBlocker({ shouldBlockFn: () => (useLeaving.getState().leaving?.step ?? "over") !== "over", enableBeforeUnload: working, disabled: !working });
}

/** Focus goes to what has just appeared, so that a keyboard and a screen reader are where the news is. */
export function useFocusWhen<T extends HTMLElement>(when: unknown) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    if (when) ref.current?.focus();
  }, [when]);
  return ref;
}

/** Words that appear after an action: read out at once, and focused. */
export function Said({ on, testId, children }: { on: unknown; testId: string; children: ReactNode }) {
  const ref = useFocusWhen<HTMLDivElement>(on);
  return (
    <div ref={ref} role="alert" tabIndex={-1} data-testid={testId} className="rounded-md outline-hidden focus-visible:focus-ring">
      {children}
    </div>
  );
}
