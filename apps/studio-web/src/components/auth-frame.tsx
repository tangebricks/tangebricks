import type { ReactNode, Ref } from "react";
import { AUTH_COPY } from "../copy/auth.ts";
import { BrandMark } from "./brand-mark.tsx";

/** The page around the sign-in forms (AuthScreen, ForgotPassword): the mark, a heading, a sentence and the e1 panel. */
export function AuthFrame({
  heading,
  headingRef,
  lead,
  announce,
  children,
}: {
  heading: string;
  headingRef?: Ref<HTMLHeadingElement>;
  lead: string;
  /** Reads the sentence out when it changes. */
  announce: boolean;
  children: ReactNode;
}) {
  return (
    <main data-testid="auth-screen" className="flex min-h-screen items-center justify-center bg-surface-0 px-4 py-10 text-text-primary">
      <div className="flex w-full max-w-sm min-w-0 flex-col gap-6">
        <div className="flex flex-col gap-3">
          <span className="flex items-center gap-2">
            <BrandMark data-testid="auth-brand-mark" className="size-6 shrink-0" />
            <span className="type-label text-text-primary">{AUTH_COPY.brand}</span>
          </span>
          <div className="flex flex-col gap-1">
            <h1
              ref={headingRef}
              {...(headingRef ? { tabIndex: -1 } : {})}
              className="type-h1 rounded-xs text-balance text-text-primary outline-hidden focus-visible:focus-ring"
            >
              {heading}
            </h1>
            <p role={announce ? "status" : undefined} data-testid="auth-lead" className="type-body wrap-anywhere text-text-secondary">
              {lead}
            </p>
          </div>
        </div>
        <div className="flex flex-col gap-5 rounded-md p-5 elev-1">{children}</div>
      </div>
    </main>
  );
}
