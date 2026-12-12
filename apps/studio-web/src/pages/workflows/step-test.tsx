import { CheckCircleIcon, PlayIcon, PushPinIcon, PushPinSlashIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { ReactNode } from "react";
import type { TestStepStructuredError } from "../../api.ts";
import { errorText } from "../../copy/errors.ts";
import { STEP_TEST_COPY } from "../../copy/workflows.ts";
import { useCan } from "../../data/permissions.ts";
import { useStudioStore } from "../../store.ts";
import type { WorkflowDefinition, WorkflowNode } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { CodeBlock } from "../../ui/code-block.tsx";
import { Field } from "../../ui/field.tsx";
import { RadioGroup } from "../../ui/radio-group.tsx";
import { Table } from "../../ui/table.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";
import { Textarea } from "../../ui/textarea.tsx";
import {
  DEFAULT_SAMPLE,
  defaultInputSource,
  dryPreviewOf,
  flattenRows,
  inputChoices,
  isDryOutput,
  parsePreview,
  pinnedOutputOf,
  prettyPreview,
  reachesOutside,
  readJson,
  settingsChanged,
  stepResultView,
  withPathFix,
} from "./test-run.ts";
import { RerunFromStep } from "./rerun.tsx";
import type { InputSource, ResultRow, StepResultView } from "./test-run.ts";

// Story 9.7 (R6, R7; EXPERIENCE.md Workflows, J2 steps 4-5): the inspector's Test tab. The input comes from a sample,
// the step before's pinned data or its last output; Test step runs this step alone; the result shows as a table or as
// JSON. A brick step is checked and described, never sent: its result says "Not sent" and shows what it would do. A
// failure says what happened, why and what to do, and jumps to the setting it names. While a run is replayed, the tab
// first shows this step in that run, with Pin and Rerun from this step. A dry output is never offered to pin, and a
// test run is never rerun (story 9.2's server refuses both). AD-13: testing, pinning and rerunning need `run_tests`.

/** A refusal as the screen says it: the copy for its code (AD-10), else the client's own sentence. */
function refusal(res: { error: string; code?: string }): { text: string; details?: string } {
  return res.code ? { text: errorText(res.code), details: `${res.code}: ${res.error}` } : { text: res.error };
}

/** `focusable`: a tab stop of its own, so a result with no control in it is still reached by keyboard. */
function Section({ title, children, testId, focusable = false }: { title: string; children: ReactNode; testId?: string; focusable?: boolean }) {
  return (
    <section
      data-testid={testId}
      aria-label={title}
      {...(focusable ? { tabIndex: 0 } : {})}
      className="flex min-w-0 flex-col gap-3 border-t border-border-1 pt-4 first:border-t-0 first:pt-0"
    >
      <h3 className="type-caption text-text-muted">{title}</h3>
      {children}
    </section>
  );
}

const RESULT_STATUS: Record<StepResultView["status"], Status> = { succeeded: "ok", failed: "danger", skipped: "neutral" };

function ErrorCard({ error, onShowField }: { error: TestStepStructuredError; onShowField?: (field: string) => void }) {
  const field = error.field ?? null;
  return (
    <div data-testid="test-step-error-card" tabIndex={-1}>
      <Callout variant="danger" title={STEP_TEST_COPY.status.failed}>
        <dl className="grid min-w-0 grid-cols-1 gap-1">
          <dt className="type-caption text-text-muted">{STEP_TEST_COPY.error.what}</dt>
          <dd data-testid="test-step-error-what" className="min-w-0 break-words text-text-primary">
            {error.whatHappened || error.message}
          </dd>
          <dt className="type-caption text-text-muted">{STEP_TEST_COPY.error.why}</dt>
          <dd data-testid="test-step-error-why" className="min-w-0 break-words">
            {error.why || STEP_TEST_COPY.error.noWhy}
          </dd>
          <dt className="type-caption text-text-muted">{STEP_TEST_COPY.error.fix}</dt>
          <dd data-testid="test-step-error-todo" className="min-w-0 break-words">
            {error.whatToDo || STEP_TEST_COPY.error.noFix}
          </dd>
        </dl>
        {field && onShowField ? (
          <Button size="dense" className="mt-2" data-testid="test-step-error-focus-field" onClick={() => onShowField(field)}>
            {STEP_TEST_COPY.error.showField(field)}
          </Button>
        ) : null}
      </Callout>
    </div>
  );
}

function ResultTable({ label, rows }: { label: string; rows: ResultRow[] }) {
  return (
    <div data-testid="test-step-output-table" className="min-w-0">
      <Table<ResultRow>
        label={label}
        columns={[
          { id: "path", header: STEP_TEST_COPY.table.field, value: (r) => r.path, kind: "mono" },
          { id: "type", header: STEP_TEST_COPY.table.type, value: (r) => r.type, kind: "mono", sortable: false },
          { id: "value", header: STEP_TEST_COPY.table.value, value: (r) => r.value, sortable: false },
        ]}
        rows={rows}
        rowId={(r) => r.path}
        rowLabel={(r) => r.path}
        empty={{
          title: STEP_TEST_COPY.table.emptyTitle,
          body: STEP_TEST_COPY.table.emptyBody,
          action: { label: STEP_TEST_COPY.run, onClick: () => undefined },
        }}
      />
    </div>
  );
}

/** A step's latest result: its status, what it would do (a brick step), what failed, and the output as a table or JSON. */
function StepResult({
  result,
  stale,
  stepName,
  onShowField,
}: {
  result: StepResultView;
  /** A last-run result whose step settings changed since. */
  stale: boolean;
  stepName: string;
  onShowField: (field: string) => void;
}) {
  const [view, setView] = useState<"table" | "json">("table");
  const dry = result.dry ? dryPreviewOf(result.output) : null;
  const rows = flattenRows(dry ? dry.wouldDo : result.output);
  return (
    <Section title={STEP_TEST_COPY.table.label(stepName)} testId="test-step-result-container" focusable>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span data-testid="test-step-status-badge" data-status={result.status} className="inline-flex">
          <Tag status={RESULT_STATUS[result.status]}>{STEP_TEST_COPY.status[result.status]}</Tag>
        </span>
        {result.dry ? (
          <span data-testid="test-step-not-sent" className="inline-flex">
            <Tag status="neutral">{STEP_TEST_COPY.notSent}</Tag>
          </span>
        ) : null}
        {result.sentForReal ? (
          <span data-testid="test-step-sent-for-real" className="inline-flex">
            <Tag status="warn">{STEP_TEST_COPY.sentForReal}</Tag>
          </span>
        ) : null}
        {result.durationMs !== null ? (
          <span data-testid="test-step-duration-badge" className="type-mono text-text-muted tabular-nums">
            {STEP_TEST_COPY.duration(result.durationMs)}
          </span>
        ) : null}
      </div>
      {result.origin === "run" ? <p className="type-caption text-text-secondary">{STEP_TEST_COPY.fromRun}</p> : null}
      {stale ? (
        <p data-testid="test-step-stale" className="type-caption text-text-secondary">
          {STEP_TEST_COPY.stale}
        </p>
      ) : null}

      {dry ? (
        <div data-testid="test-step-would-do">
          <Callout variant="info" title={dry.summary || STEP_TEST_COPY.notSent}>
            {STEP_TEST_COPY.notSentNote}
          </Callout>
        </div>
      ) : null}
      {result.sentForReal ? <Callout variant="warn" title={STEP_TEST_COPY.sentForRealNote} /> : null}
      {result.notRun ? <p className="type-body text-text-secondary">{STEP_TEST_COPY.notRunNote}</p> : null}
      {result.error ? <ErrorCard error={result.error} onShowField={onShowField} /> : null}

      {result.status === "succeeded" ? (
        <>
          <RadioGroup
            label={STEP_TEST_COPY.view.label}
            orientation="horizontal"
            value={view}
            onValueChange={(value) => setView(value === "json" ? "json" : "table")}
            options={[
              { value: "table", label: STEP_TEST_COPY.view.table },
              { value: "json", label: STEP_TEST_COPY.view.json },
            ]}
          />
          {view === "table" ? (
            <ResultTable label={dry ? STEP_TEST_COPY.table.wouldDo(stepName) : STEP_TEST_COPY.table.label(stepName)} rows={rows} />
          ) : (
            <div data-testid="test-step-output-json" className="min-w-0">
              <CodeBlock label={STEP_TEST_COPY.json(stepName)} code={JSON.stringify(result.output ?? {}, null, 2)} />
            </div>
          )}
        </>
      ) : null}
    </Section>
  );
}

/** This step in the replayed run: what was recorded, Pin (a real output only) and Rerun from this step (a real run only). */
function ReplayStep({ workflow, node }: { workflow: WorkflowDefinition; node: WorkflowNode }) {
  const replay = useStudioStore((s) => s.activeReplayRun);
  const pinnedStepOutputs = useStudioStore((s) => s.pinnedStepOutputs);
  const pinnedOutputsByWorkflow = useStudioStore((s) => s.pinnedOutputsByWorkflow);
  const pinNodeOutput = useStudioStore((s) => s.pinNodeOutput);
  const unpinNodeOutput = useStudioStore((s) => s.unpinNodeOutput);
  const startRunReplay = useStudioStore((s) => s.startRunReplay);
  const runGate = useCan("run_tests");
  const [problem, setProblem] = useState<{ text: string; details?: string } | null>(null);
  if (!replay) return null;
  const step = replay.nodeMap[node.id] ?? null;
  const output = parsePreview(step?.outputPreview);
  const recordedDry = isDryOutput(output);
  const truncated = (step?.inputPreview ?? "").includes('"__truncated":true') || (step?.outputPreview ?? "").includes('"__truncated":true');
  const pinned = pinnedOutputOf({ pinnedStepOutputs, pinnedOutputsByWorkflow }, workflow.id, node.id).pinned;
  const status: Status = step?.status === "succeeded" ? "ok" : step?.status === "failed" ? "danger" : "neutral";
  const statusWord =
    step?.status === "succeeded" || step?.status === "failed" || step?.status === "skipped"
      ? STEP_TEST_COPY.status[step.status]
      : STEP_TEST_COPY.replay.notExecuted;

  return (
    <Section title={STEP_TEST_COPY.replay.heading(replay.run.revision)} testId="inspector-run-replay-panel">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span data-testid="replay-node-status" data-status={step?.status ?? "none"} className="inline-flex">
          <Tag status={status}>{statusWord}</Tag>
        </span>
        {recordedDry ? (
          <span data-testid="replay-node-not-sent" className="inline-flex">
            <Tag status="neutral">{STEP_TEST_COPY.notSent}</Tag>
          </span>
        ) : null}
        <span data-testid="replay-node-duration" className="type-mono text-text-muted tabular-nums">
          {STEP_TEST_COPY.duration(step?.durationMs ?? 0)}
        </span>
        <span data-testid="replay-node-retries" className="type-caption text-text-secondary">
          {STEP_TEST_COPY.replay.retries(step?.retries ?? 0)}
        </span>
      </div>
      {truncated ? (
        <div data-testid="replay-preview-truncated-notice">
          <Callout variant="warn" title={STEP_TEST_COPY.replay.truncated} />
        </div>
      ) : null}
      {step?.status === "failed" ? (
        <div data-testid="replay-node-error-card" className="flex min-w-0 flex-col gap-2">
          {/* The message is copy; the raw stack sits under Details, collapsed. */}
          <div data-testid="replay-node-error-stack" className="min-w-0">
            <Callout variant="danger" title={STEP_TEST_COPY.replay.failed} {...(step.errorStack ? { details: step.errorStack } : {})}>
              <span data-testid="replay-node-error-message">{STEP_TEST_COPY.replay.failedBody}</span>
            </Callout>
          </div>
        </div>
      ) : null}
      {recordedDry ? <p className="type-body text-text-secondary">{STEP_TEST_COPY.notSentNote}</p> : null}
      <div data-testid="replay-node-input-preview" className="flex min-w-0 flex-col gap-1">
        <span className="type-caption text-text-muted">{STEP_TEST_COPY.replay.input}</span>
        <CodeBlock label={STEP_TEST_COPY.replay.input} code={prettyPreview(step?.inputPreview)} />
      </div>
      <div data-testid="replay-node-output-preview" className="flex min-w-0 flex-col gap-1">
        <span className="type-caption text-text-muted">{STEP_TEST_COPY.replay.output}</span>
        <CodeBlock label={STEP_TEST_COPY.replay.output} code={prettyPreview(step?.outputPreview)} />
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {/* A dry recorded output was never sent: it is not real data, so it is never offered to pin. */}
        {step?.status === "succeeded" && !recordedDry ? (
          <Button
            size="dense"
            icon={PushPinIcon}
            data-testid="pin-node-output-button"
            disabled={!runGate.allowed}
            disabledReason={runGate.reason ?? ""}
            tooltip={STEP_TEST_COPY.pinHelp}
            onClick={async () => {
              setProblem(null);
              const res = await pinNodeOutput(workflow.id, node.id, output, replay.run.runId);
              if (!res.ok) setProblem(refusal(res));
            }}
          >
            {STEP_TEST_COPY.pin}
          </Button>
        ) : null}
        {pinned ? (
          <Button
            size="dense"
            variant="ghost"
            icon={PushPinSlashIcon}
            data-testid="unpin-node-output-button"
            disabled={!runGate.allowed}
            disabledReason={runGate.reason ?? ""}
            onClick={() => void unpinNodeOutput(workflow.id, node.id)}
          >
            {STEP_TEST_COPY.unpin}
          </Button>
        ) : null}
        {replay.run.resolvedByRunId ? (
          <Button
            size="dense"
            variant="ghost"
            icon={CheckCircleIcon}
            data-testid={`run-resolved-by-retry-badge-${replay.run.runId}`}
            onClick={() => void startRunReplay(replay.run.resolvedByRunId!)}
          >
            {STEP_TEST_COPY.replay.resolvedBy(replay.run.resolvedByRunId)}
          </Button>
        ) : null}
      </div>
      {problem ? (
        <div data-testid="pin-node-output-error">
          <Callout variant="danger" title={problem.text} {...(problem.details ? { details: problem.details } : {})} />
        </div>
      ) : null}
      <RerunFromStep stepId={node.id} testId="rerun-from-node-button" errorTestId="rerun-from-node-error" reasonPlacement="inline" />
    </Section>
  );
}

export interface StepTestProps {
  workflow: WorkflowDefinition;
  node: WorkflowNode;
  /** The step's settings with the unsaved edits on top: what a test runs with. */
  config: Record<string, unknown>;
  /** A step's name, for "Last output of Check balance". */
  stepName: (nodeId: string) => string;
  /** Opens Settings on the field a failed test names. */
  onShowField: (field: string) => void;
}

export function StepTest({ workflow, node, config, stepName, onShowField }: StepTestProps) {
  const stepTestResults = useStudioStore((s) => s.stepTestResults);
  const pinnedStepOutputs = useStudioStore((s) => s.pinnedStepOutputs);
  const pinnedOutputsByWorkflow = useStudioStore((s) => s.pinnedOutputsByWorkflow);
  const lastRun = useStudioStore((s) => s.lastTestRunByWorkflow[workflow.id] ?? null);
  const workflowSample = useStudioStore((s) => s.testPayloadByWorkflow[workflow.id]);
  const replaying = useStudioStore((s) => Boolean(s.activeReplayRun));
  const isRunningTestStep = useStudioStore((s) => s.isRunningTestStep);
  const runTestStep = useStudioStore((s) => s.runTestStep);
  const pinNodeOutput = useStudioStore((s) => s.pinNodeOutput);
  const unpinNodeOutput = useStudioStore((s) => s.unpinNodeOutput);
  const setTestPayload = useStudioStore((s) => s.setTestPayload);
  const catalog = useStudioStore((s) => s.catalog);
  const integrations = useStudioStore((s) => s.projectState?.integrations);
  const runSettings = useStudioStore((s) => s.testRunSettingsByWorkflow[workflow.id]?.[node.id]);
  const runGate = useCan("run_tests");
  // HTTP and app steps really send when tested; a brick step is tested without sending.
  const external = reachesOutside(node.type, catalog, integrations);

  const pins = { pinnedStepOutputs, pinnedOutputsByWorkflow };
  const choices = inputChoices(workflow, node.id, pins, stepTestResults, lastRun);
  const [picked, setPicked] = useState<InputSource>(() => defaultInputSource(choices));
  // A source that is no longer there (its pin removed) falls back to the sample.
  const source: InputSource = (picked === "pinned" && !choices.hasPinned) || (picked === "earlier" && !choices.hasEarlier) ? "sample" : picked;
  // A trigger step's sample is the workflow's sample payload, the one the header's Test sends: edits here write it back.
  const [ownSample, setOwnSample] = useState(DEFAULT_SAMPLE);
  const sample = choices.upstreamId ? ownSample : (workflowSample ?? DEFAULT_SAMPLE);
  const setSample = (text: string) => {
    if (choices.upstreamId) setOwnSample(text);
    else setTestPayload(workflow.id, text);
  };
  const parsed = readJson(sample);
  const [problem, setProblem] = useState<{ text: string; details?: string } | null>(null);

  const ownResult = stepTestResults[`${workflow.id}:${node.id}`] ?? null;
  const view = stepResultView(ownResult, lastRun, node.id, external);
  // Story 9.13: a setting that names a field where its earlier step doesn't put it says where the field is.
  const result = view?.error ? { ...view, error: withPathFix(view.error, workflow) } : view;
  const stale = result?.origin === "run" && settingsChanged(config, runSettings);
  const pinned = pinnedOutputOf(pins, workflow.id, node.id).pinned;
  const upstreamName = choices.upstreamId ? stepName(choices.upstreamId) : "";

  const runReason = !runGate.allowed
    ? (runGate.reason ?? "")
    : isRunningTestStep
      ? STEP_TEST_COPY.busy
      : source === "sample" && !parsed.ok
        ? STEP_TEST_COPY.fixJson
        : null;
  const input = source === "pinned" ? choices.pinned : source === "earlier" ? choices.earlier : parsed.ok ? parsed.value : {};

  const run = async () => {
    if (runReason !== null) return;
    setProblem(null);
    const res = await runTestStep(workflow.id, node.id, { nodeType: node.type, config, input });
    if (!res.ok) setProblem(refusal(res));
  };

  const options = [
    { value: "sample", label: STEP_TEST_COPY.input.sample, description: STEP_TEST_COPY.input.sampleHelp },
    ...(choices.hasPinned ? [{ value: "pinned", label: STEP_TEST_COPY.input.pinned(upstreamName) }] : []),
    ...(choices.hasEarlier ? [{ value: "earlier", label: STEP_TEST_COPY.input.earlier(upstreamName) }] : []),
  ];

  return (
    <div
      data-testid="inspector-test-step-panel"
      className="flex min-w-0 flex-col gap-5"
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
          event.preventDefault();
          void run();
        }
      }}
    >
      {replaying ? <ReplayStep workflow={workflow} node={node} /> : null}

      <Section title={STEP_TEST_COPY.heading} testId="test-step-input">
        <p className="type-body text-text-secondary">{STEP_TEST_COPY.intro}</p>
        {external ? (
          <div data-testid="test-step-sends-for-real">
            <Callout variant="warn" title={STEP_TEST_COPY.sendsForReal} />
          </div>
        ) : null}
        {options.length > 1 ? (
          <RadioGroup
            label={STEP_TEST_COPY.input.label}
            value={source}
            onValueChange={(value) => {
              // Switching to the sample starts it from the input that was shown, so it can be edited.
              if (value === "sample" && source !== "sample" && sample === DEFAULT_SAMPLE) setSample(JSON.stringify(input ?? {}, null, 2));
              setPicked(value as InputSource);
            }}
            options={options}
          />
        ) : null}
        {source === "sample" ? (
          <Field
            label={STEP_TEST_COPY.input.field}
            error={parsed.ok ? undefined : STEP_TEST_COPY.input.invalid(parsed.reason)}
            showError={!parsed.ok}
            {...(!runGate.allowed ? { disabledReason: runGate.reason ?? "" } : {})}
          >
            <Textarea
              mono
              rows={6}
              data-testid="test-step-input-editor"
              value={sample}
              onChange={(event) => setSample(event.target.value)}
              spellCheck={false}
            />
          </Field>
        ) : (
          <div data-testid="test-step-input-preview" className="min-w-0">
            <CodeBlock label={STEP_TEST_COPY.input.preview(upstreamName)} code={JSON.stringify(input ?? {}, null, 2)} />
          </div>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            variant="primary"
            icon={PlayIcon}
            kbd="Ctrl+Enter"
            data-testid="run-test-step-button"
            loading={isRunningTestStep}
            disabled={runReason !== null}
            disabledReason={runReason ?? ""}
            onClick={() => void run()}
          >
            {external ? STEP_TEST_COPY.sendRequest : STEP_TEST_COPY.run}
          </Button>
          {/* Only a real output can be pinned: a dry one was never sent (DRY_OUTPUT_NOT_PINNABLE). */}
          {!replaying && result && result.status === "succeeded" && !result.dry ? (
            <Button
              size="default"
              icon={PushPinIcon}
              data-testid="pin-node-output-button"
              disabled={!runGate.allowed}
              disabledReason={runGate.reason ?? ""}
              tooltip={STEP_TEST_COPY.pinHelp}
              onClick={async () => {
                setProblem(null);
                const res = await pinNodeOutput(workflow.id, node.id, result.output);
                if (!res.ok) setProblem(refusal(res));
              }}
            >
              {STEP_TEST_COPY.pin}
            </Button>
          ) : null}
          {!replaying && pinned ? (
            <Button
              variant="ghost"
              icon={PushPinSlashIcon}
              data-testid="unpin-node-output-button"
              disabled={!runGate.allowed}
              disabledReason={runGate.reason ?? ""}
              onClick={() => void unpinNodeOutput(workflow.id, node.id)}
            >
              {STEP_TEST_COPY.unpin}
            </Button>
          ) : null}
        </div>
        {!replaying && pinned ? (
          <p data-testid="node-pinned-output-banner" className="type-caption text-text-secondary">
            {STEP_TEST_COPY.pinned}
          </p>
        ) : null}
        {problem ? (
          <div data-testid="test-step-request-error">
            <Callout variant="danger" title={problem.text} {...(problem.details ? { details: problem.details } : {})} />
          </div>
        ) : null}
      </Section>

      {result ? (
        <StepResult key={`${result.origin}-${result.status}`} result={result} stale={stale} stepName={stepName(node.id)} onShowField={onShowField} />
      ) : null}
    </div>
  );
}
