import { ArrowClockwiseIcon, PaperPlaneTiltIcon, PlugsIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { runSandboxSampleRequest } from "../../api.ts";
import { describeError } from "../../copy/errors.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { CodeBlock } from "../../ui/code-block.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { ProgressSteps } from "../../ui/progress-steps.tsx";
import type { ProgressStep } from "../../ui/progress-steps.tsx";
import { failureCopy, tryLine } from "./try-state.ts";
import type { TryView } from "./try-state.ts";

// Story 8.11 (EXPERIENCE.md J1 steps 4-5, component-specs 21; AD-7, AD-10, AD-11, AD-13): Try your app on Overview. The
// sandbox deploy's real steps, as the server reported them (8.10's frames and read), each waiting, running, done or
// failed with one sentence and its time; on success the address of the app's data and a sample request to copy, which
// Send request runs from Studio and answers with the JSON; on failure what happened, why and a fix. The only times are
// measured ones. The Overview's live region (always there, so the first line is announced) says where the try stands.

export interface TryYourAppProps {
  view: TryView;
  /** The previous try's measured total (this tab saw it before starting this one), for "Your last try took". */
  lastTryMs: number | null;
  /** The sample request's path (a data table of the app), or null when the app declares no data table. */
  samplePath: string | null;
  /** The data table the sample request reads, for the sentence. */
  sampleTable: string | null;
  /** Starts a new try; `retryReason` says why it can't (the role helper's reason, or a try already running). */
  onRetry: () => void;
  retryReason: string | null;
  onOpenConnections: () => void;
}

function SendRequest({ path }: { path: string }) {
  const send = useMutation({ mutationFn: () => runSandboxSampleRequest(path) });
  const answer = send.data;
  const failed = send.isError ? describeError(send.error) : null;
  return (
    <div data-testid="try-send" className="flex min-w-0 flex-col items-start gap-3">
      <Button size="dense" icon={PaperPlaneTiltIcon} loading={send.isPending} onClick={() => send.mutate()} data-testid="try-send-request">
        Send request
      </Button>
      {answer ? (
        <div data-testid="try-response" data-status={answer.status} className="flex w-full min-w-0 flex-col gap-2">
          <p className="type-caption text-text-secondary tabular-nums">
            {(answer.body as { truncated?: unknown } | null)?.truncated === true
              ? `Your app answered with status ${answer.status}. The table has more rows; this shows the first 20:`
              : `Your app answered with status ${answer.status}:`}
          </p>
          <CodeBlock label="The app's answer" code={JSON.stringify(answer.body, null, 2)} />
        </div>
      ) : null}
      {failed ? (
        <div data-testid="try-response-error" className="w-full min-w-0">
          <ErrorState sentence={failed.text} onRetry={() => send.mutate()} retrying={send.isPending} {...(failed.details ? { details: failed.details } : {})} />
        </div>
      ) : null}
    </div>
  );
}

export function TryYourApp({ view, lastTryMs, samplePath, sampleTable, onRetry, retryReason, onOpenConnections }: TryYourAppProps) {
  const failure = failureCopy(view.errorCode, view.message);
  const fix =
    failure.fix === "connections"
      ? { label: failure.fixLabel, onClick: onOpenConnections }
      : { label: failure.fixLabel, onClick: onRetry, disabledReason: retryReason };
  const stoppedWhy =
    "The server stopped reporting this step before it finished, so Studio can't say whether it worked. Try again to start a new sandbox deploy.";

  const steps: ProgressStep[] = view.steps.map((step) =>
    step.state === "failed"
      ? {
          id: step.id,
          title: step.title,
          sentence: step.sentence,
          ...(step.elapsedMs !== undefined ? { elapsedMs: step.elapsedMs } : {}),
          state: "failed" as const,
          why: view.phase === "stopped" ? stoppedWhy : failure.why,
          fix: view.phase === "stopped" ? { label: "Try again", onClick: onRetry, disabledReason: retryReason } : fix,
          ...(view.phase !== "stopped" && failure.details ? { details: failure.details } : {}),
        }
      : { id: step.id, title: step.title, sentence: step.sentence, state: step.state, ...(step.elapsedMs !== undefined ? { elapsedMs: step.elapsedMs } : {}) },
  );
  const url = samplePath ? new URL(samplePath, document.baseURI).href : null;
  const line = tryLine(view, lastTryMs);

  return (
    <section
      aria-labelledby="overview-try-title"
      data-testid="overview-try"
      data-phase={view.phase}
      className="flex min-w-0 flex-col gap-4 rounded-md elev-1 p-4"
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-3">
        <h2 id="overview-try-title" tabIndex={-1} className="rounded-xs type-h2 text-text-primary outline-hidden focus-visible:focus-ring">
          Try your app
        </h2>
        {view.phase === "done" ? (
          <Button
            variant="ghost"
            size="dense"
            icon={ArrowClockwiseIcon}
            data-testid="try-again"
            onClick={onRetry}
            disabled={retryReason !== null}
            disabledReason={retryReason ?? ""}
          >
            Try again
          </Button>
        ) : null}
      </div>
      <p data-testid="try-line" className="type-body text-text-secondary">
        {line}
      </p>
      {view.phase === "refused" ? (
        <div data-testid="try-refused">
          <Callout
            variant="danger"
            title="The sandbox deploy didn't start."
            details={failure.details ?? undefined}
            action={
              failure.fix === "connections"
                ? { label: failure.fixLabel, icon: PlugsIcon, onClick: onOpenConnections }
                : { label: failure.fixLabel, icon: ArrowClockwiseIcon, onClick: onRetry }
            }
          >
            {failure.why}
          </Callout>
        </div>
      ) : steps.length > 0 ? (
        <ProgressSteps
          label="Sandbox deploy steps"
          steps={steps}
          {...(view.phase === "done" && url && samplePath
            ? {
                result: {
                  url,
                  lead: `Studio reads your app's ${sampleTable ?? "data"} table at`,
                  sampleRequest: `GET ${url}`,
                  extra: (
                    <>
                      <p className="type-caption text-text-secondary">
                        This is a Studio address: it reads your sandbox app as you, with this browser's sign-in, so it works here and in a new tab of this
                        browser but not from other tools. It shows up to 20 rows of one workspace, without secret columns.
                      </p>
                      <SendRequest path={samplePath} />
                    </>
                  ),
                },
              }
            : {})}
        />
      ) : null}
      {view.phase === "done" && !samplePath ? (
        <p data-testid="try-no-sample" className="type-body text-text-secondary">
          Your app declares no data tables yet, so there is no sample request. Add a data table, then try your app again.
        </p>
      ) : null}
    </section>
  );
}
