import { PlayIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { TestStepStructuredError } from "../../api.ts";
import { errorText } from "../../copy/errors.ts";
import { STEP_TEST_COPY, WORKFLOW_TEST_COPY } from "../../copy/workflows.ts";
import { useTestData } from "../../data/test-data.ts";
import { useStudioStore } from "../../store.ts";
import type { WorkflowDefinition } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Popover } from "../../ui/popover.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";
import { Textarea } from "../../ui/textarea.tsx";
import { DEFAULT_SAMPLE, reachesOutside, readJson, testRunSummary, withPathFix } from "./test-run.ts";

// Story 9.7 (R6, R7; EXPERIENCE.md Workflows header, J2 step 4): the header's Test. It opens a popover with the sample
// payload and Run test, which runs the whole workflow as a test (`mode: "test"`, always in preview: production never
// runs a test). Each step card's dot then shows its result; the popover lists what was not sent (brick steps, checked
// and described), what was sent for real (steps that reached outside Studio), what didn't run, and each failed step's
// what, why and fix with a way to that step's Test tab.
//
// Story 11.25: a test writes to the project's own test data, apart from the preview, so Test works in a brand-new project
// with no preview. The first test makes that store: while it does, the popover says "Preparing a test space". The result
// says it ran on test data.

function StepList({
  testId,
  title,
  body,
  status,
  ids,
  name,
}: {
  testId: string;
  title: string;
  body: string;
  status: Status;
  ids: string[];
  name: (id: string) => string;
}) {
  if (ids.length === 0) return null;
  return (
    <section data-testid={testId} aria-label={title} className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <Tag status={status}>{title}</Tag>
        <span className="type-caption text-text-secondary">{body}</span>
      </div>
      <ul className="flex min-w-0 flex-col gap-0.5 pl-1">
        {ids.map((id) => (
          <li key={id} data-testid={`${testId}-${id}`} className="truncate type-body text-text-primary">
            {name(id)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function StepError({ nodeId, name, error, onShow }: { nodeId: string; name: string; error: TestStepStructuredError; onShow: () => void }) {
  return (
    <li data-testid={`workflow-test-error-${nodeId}`} className="flex min-w-0 flex-col gap-1 rounded elev-sunk p-2">
      <span className="type-label text-text-primary">{name}</span>
      <dl className="grid min-w-0 grid-cols-1 gap-0.5 type-body text-text-secondary">
        <dt className="type-caption text-text-muted">{STEP_TEST_COPY.error.what}</dt>
        <dd data-testid={`workflow-test-error-what-${nodeId}`} className="min-w-0 break-words text-text-primary">
          {error.whatHappened || error.message}
        </dd>
        <dt className="type-caption text-text-muted">{STEP_TEST_COPY.error.why}</dt>
        <dd data-testid={`workflow-test-error-why-${nodeId}`} className="min-w-0 break-words">
          {error.why || STEP_TEST_COPY.error.noWhy}
        </dd>
        <dt className="type-caption text-text-muted">{STEP_TEST_COPY.error.fix}</dt>
        <dd data-testid={`workflow-test-error-fix-${nodeId}`} className="min-w-0 break-words">
          {error.whatToDo || STEP_TEST_COPY.error.noFix}
        </dd>
      </dl>
      <Button size="dense" variant="ghost" className="self-start" data-testid={`workflow-test-show-${nodeId}`} onClick={onShow}>
        {WORKFLOW_TEST_COPY.showStep(name)}
      </Button>
    </li>
  );
}

export interface WorkflowTestProps {
  workflow: WorkflowDefinition;
  /** Why the workflow can't be tested now (a viewer, a replay, compare, no steps), if it can't. */
  disabledReason: string | null;
  /** Selects a step and opens its Test tab. */
  onShowStep: (nodeId: string) => void;
  /** Controlled open state, so the runs drawer's empty state can open the Test popover. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function WorkflowTest({ workflow, disabledReason, onShowStep, open: openProp, onOpenChange }: WorkflowTestProps) {
  const payload = useStudioStore((s) => s.testPayloadByWorkflow[workflow.id]) ?? DEFAULT_SAMPLE;
  const setTestPayload = useStudioStore((s) => s.setTestPayload);
  const executeWorkflowTestRun = useStudioStore((s) => s.executeWorkflowTestRun);
  const isRunningWorkflow = useStudioStore((s) => s.isRunningWorkflow);
  const lastRun = useStudioStore((s) => s.lastTestRunByWorkflow[workflow.id] ?? null);
  const project = useStudioStore((s) => s.activeProjectId);
  const catalog = useStudioStore((s) => s.catalog);
  const integrations = useStudioStore((s) => s.projectState?.integrations);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpen = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };
  const [problem, setProblem] = useState<{ text: string; details?: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const testData = useTestData(project, orgId, open && !disabledReason);
  // The first test of the project makes its test data; until a test has made it, a running test is preparing it.
  const preparing = testing && testData.data?.exists === false;
  const parsed = readJson(payload);
  const runReason = isRunningWorkflow ? WORKFLOW_TEST_COPY.busy : !parsed.ok ? WORKFLOW_TEST_COPY.fixJson : null;
  const name = (id: string) => {
    const step = workflow.nodes.find((n) => n.id === id);
    return step ? (step.label ?? step.id) : id;
  };

  // Story 14.29: named before the test, and the only steps it may use a saved connection for.
  const sending = workflow.nodes.filter((n) => reachesOutside(n.type, catalog, integrations)).map((n) => n.id);

  if (disabledReason) {
    return (
      <Button
        variant="primary"
        size="dense"
        icon={PlayIcon}
        data-testid="workflow-test-button"
        disabled
        disabledReason={disabledReason}
        reasonPlacement="tooltip"
      >
        {WORKFLOW_TEST_COPY.button}
      </Button>
    );
  }

  const run = async () => {
    if (runReason !== null || !parsed.ok) return;
    setProblem(null);
    setTesting(true);
    // A test always runs in preview: the server refuses a test in production (REHEARSAL_FORBIDDEN_IN_PRODUCTION).
    const res = await executeWorkflowTestRun(workflow.id, {
      triggerPayload: parsed.value,
      mode: "test",
      listedWorkflow: { nodes: workflow.nodes, edges: workflow.edges },
      ...(sending.length > 0 ? { connectionSteps: sending } : {}),
    });
    setTesting(false);
    testData.refresh();
    if (!res.ok) setProblem(res.code ? { text: errorText(res.code), details: `${res.code}: ${res.error}` } : { text: res.error });
  };

  const summary = lastRun ? testRunSummary(lastRun) : null;

  return (
    <Popover
      title={WORKFLOW_TEST_COPY.title}
      description={WORKFLOW_TEST_COPY.body}
      side="bottom"
      align="end"
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button variant="primary" size="dense" icon={PlayIcon} data-testid="workflow-test-button" loading={isRunningWorkflow}>
          {WORKFLOW_TEST_COPY.button}
        </Button>
      }
    >
      <div data-testid="workflow-test" className="flex min-w-0 flex-col gap-3">
        <Field
          label={WORKFLOW_TEST_COPY.payload}
          helper={WORKFLOW_TEST_COPY.payloadHelp}
          error={parsed.ok ? undefined : WORKFLOW_TEST_COPY.invalid(parsed.reason)}
          showError={!parsed.ok}
        >
          <Textarea
            mono
            rows={5}
            spellCheck={false}
            data-testid="workflow-test-payload"
            value={payload}
            onChange={(event) => setTestPayload(workflow.id, event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                event.preventDefault();
                void run();
              }
            }}
          />
        </Field>
        {sending.length > 0 ? (
          <div data-testid="workflow-test-will-send">
            <Callout variant="warn" title={WORKFLOW_TEST_COPY.willSend(sending.length)}>
              <p>{WORKFLOW_TEST_COPY.willSendBody}</p>
              <ul className="flex min-w-0 flex-col gap-0.5">
                {sending.map((id) => (
                  <li key={id} data-testid={`workflow-test-will-send-${id}`} className="truncate type-body text-text-primary">
                    {name(id)}
                  </li>
                ))}
              </ul>
            </Callout>
          </div>
        ) : null}
        <Button
          variant="primary"
          icon={PlayIcon}
          kbd="Ctrl+Enter"
          className="self-start"
          data-testid="workflow-test-run"
          loading={isRunningWorkflow}
          disabled={runReason !== null}
          disabledReason={runReason ?? ""}
          onClick={() => void run()}
        >
          {WORKFLOW_TEST_COPY.run}
        </Button>
        {preparing ? (
          <div data-testid="workflow-test-preparing" role="status">
            <Callout variant="info" title={WORKFLOW_TEST_COPY.preparing}>
              {WORKFLOW_TEST_COPY.preparingBody}
            </Callout>
          </div>
        ) : null}
        {problem ? (
          <div data-testid="workflow-test-request-error">
            <Callout variant="danger" title={problem.text} {...(problem.details ? { details: problem.details } : {})} />
          </div>
        ) : null}
        {summary ? (
          <div
            data-testid="workflow-test-result"
            data-passed={summary.passed ? "true" : "false"}
            role="status"
            className="flex min-w-0 flex-col gap-3 border-t border-border-1 pt-3"
          >
            {/* A test that really sent something never reads as a plain pass: it says how many steps were sent. */}
            {!summary.passed ? (
              <Callout variant="danger" title={WORKFLOW_TEST_COPY.failed}>
                {summary.sentForReal.length > 0 ? WORKFLOW_TEST_COPY.sentCount(summary.sentForReal.length) : WORKFLOW_TEST_COPY.nothingLeft}
              </Callout>
            ) : summary.sentForReal.length > 0 ? (
              <div data-testid="workflow-test-sent-headline">
                <Callout variant="warn" title={WORKFLOW_TEST_COPY.sentCount(summary.sentForReal.length)} />
              </div>
            ) : (
              <Callout variant="success" title={WORKFLOW_TEST_COPY.passed}>
                {WORKFLOW_TEST_COPY.nothingLeft}
              </Callout>
            )}
            {lastRun?.dataStore === "test" ? (
              <p data-testid="workflow-test-data-store" className="type-caption text-text-secondary">
                {WORKFLOW_TEST_COPY.ranOnTestData}
              </p>
            ) : null}
            <StepList
              testId="workflow-test-not-sent"
              title={WORKFLOW_TEST_COPY.notSent}
              body={WORKFLOW_TEST_COPY.notSentBody}
              status="neutral"
              ids={summary.notSent}
              name={name}
            />
            <StepList
              testId="workflow-test-sent-for-real"
              title={WORKFLOW_TEST_COPY.sentForReal}
              body={WORKFLOW_TEST_COPY.sentForRealBody}
              status="warn"
              ids={summary.sentForReal}
              name={name}
            />
            <StepList
              testId="workflow-test-not-run"
              title={WORKFLOW_TEST_COPY.notRun}
              body={WORKFLOW_TEST_COPY.notRunBody}
              status="neutral"
              ids={summary.notRun}
              name={name}
            />
            {summary.errors.length > 0 ? (
              <section data-testid="workflow-test-errors" aria-label={WORKFLOW_TEST_COPY.errors} className="flex min-w-0 flex-col gap-1.5">
                <h3 className="type-caption text-text-muted">{WORKFLOW_TEST_COPY.errors}</h3>
                <ul className="flex min-w-0 flex-col gap-2">
                  {summary.errors.map(({ nodeId, error }) => (
                    <StepError
                      key={nodeId}
                      nodeId={nodeId}
                      name={name(nodeId)}
                      error={withPathFix(error, workflow)}
                      onShow={() => {
                        setOpen(false);
                        onShowStep(nodeId);
                      }}
                    />
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
    </Popover>
  );
}
