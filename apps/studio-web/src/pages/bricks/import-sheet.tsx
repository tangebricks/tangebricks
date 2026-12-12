import { useEffect, useRef, useState } from "react";
import { IntegrationImportApiError, acceptProjectProposal, proposeIntegrationImport } from "../../api.ts";
import type { IntegrationImportPreview, IntegrationImportRequest, IntegrationImportSource } from "../../api.ts";
import { IMPORT_API_COPY } from "../../copy/bricks.ts";
import { errorCopy } from "../../copy/errors.ts";
import { nextImportPreviewRun, useImportPreview } from "../../data/import-api.ts";
import type { ImportPreviewRun } from "../../data/import-api.ts";
import { useCan } from "../../data/permissions.ts";
import { canvasLock, canvasLockReason, useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Sheet } from "../../ui/sheet.tsx";
import { toast } from "../../ui/toast.tsx";
import { ChooseStep, ReviewStep, SPEC_MAX_BYTES, SourceStep } from "./import-steps.tsx";
import type { ImportSourceInput } from "./import-steps.tsx";

// Story 10.6 (EXPERIENCE.md Bricks; component-specs 12; R6, R13; AD-7, AD-10, AD-13): the import sheet, replacing story
// 6.13's ImportApiDialog. Three steps: 1 the source (a spec URL or file, the app id and an optional base URL), 2 the
// operations (at most 30; the ones that can't run faithfully are flagged and block going on), 3 the review (what the
// spec maps to, the approximations, the acknowledgement) and Import. The preview is server state (src/data/import-api.ts);
// Import makes the same pending proposal the MCP import_api tool makes and accepts it as this session, exactly as the
// dialog did, so what an import produces is unchanged. Every refusal is the copy module's sentence and fix, with the code
// only under Details. It asks can('import_api') again where it opens and shows nothing to a person who may not import.

/** The app id the server accepts (the same pattern as its IMPORT_APP_INVALID check). */
const APP_ID = /^[a-z][a-z0-9-]{1,39}$/;

/** What the sheet shows for a refusal: the sentence, the fix, and the code with the server's words for Details. */
interface ImportProblem {
  sentence: string;
  fix?: string;
  details?: string;
}

/** A refusal's copy (AD-10): the code's sentence and fix; the code and the server's message only under Details. */
function importProblem(error: unknown): ImportProblem {
  const code = error instanceof IntegrationImportApiError ? error.code : "REQUEST_FAILED";
  return codeProblem(code, error instanceof Error ? error.message : null);
}

/**
 * The copy for a code: a refusal's, or a check the sheet makes before asking the server, worded as the server's refusal
 * of the same thing would be. An unknown code gets the generic sentence; the code waits under Details either way.
 */
function codeProblem(code: string | undefined, message: string | null = null): ImportProblem {
  const copy = errorCopy(code);
  const shown = code ?? "REQUEST_FAILED";
  const extra = message && message !== shown ? message : null;
  return { sentence: copy.sentence, ...(copy.fix ? { fix: copy.fix } : {}), details: extra ? `${shown}: ${extra}` : shown };
}

/** Whether two requests ask about the same spec, app id and base URL (the operations aside). */
function sameSource(a: IntegrationImportRequest, b: IntegrationImportRequest): boolean {
  if (a.app !== b.app || (a.baseUrl ?? "") !== (b.baseUrl ?? "")) return false;
  const x = a.source;
  const y = b.source;
  if (x.kind === "url" || y.kind === "url") return x.kind === y.kind && x.kind === "url" && y.kind === "url" && x.url === y.url;
  return x.filename === y.filename && x.text === y.text;
}

/** Whether a selection holds the same operations as another, in any order. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/** Step 1's request, or the problem that stops it, checked before the server is asked. */
function sourceRequest(source: ImportSourceInput): { request: IntegrationImportRequest } | { problem: ImportProblem } {
  const file = source.file;
  if (source.mode === "file" && file) {
    if (file.size > SPEC_MAX_BYTES) return { problem: codeProblem("IMPORT_SPEC_TOO_LARGE") };
    if (file.status === "unreadable") return { problem: { ...IMPORT_API_COPY.fileUnreadable } };
  }
  const src: IntegrationImportSource | null =
    source.mode === "url"
      ? source.url.trim()
        ? { kind: "url", url: source.url.trim() }
        : null
      : file?.status === "ready" && file.text !== null
        ? { kind: "upload", text: file.text, filename: file.name }
        : null;
  if (!src) return { problem: { ...IMPORT_API_COPY.noSource } };
  const app = source.app.trim();
  if (!APP_ID.test(app)) return { problem: codeProblem("IMPORT_APP_INVALID") };
  const baseUrl = source.baseUrl.trim();
  return { request: { app, source: src, ...(baseUrl ? { baseUrl } : {}) } };
}

function ImportProblemCallout({ problem }: { problem: ImportProblem }) {
  return (
    <div data-testid="import-api-error" role="alert">
      <Callout variant="danger" title={problem.sentence} {...(problem.details ? { details: problem.details } : {})}>
        {problem.fix}
      </Callout>
    </div>
  );
}

export interface ImportApiSheetProps {
  /** The project to import into; the sheet is open while this is set. */
  project: string | null;
  /** Called when the sheet closes; `imported` is the app id when an import was accepted. */
  onClose: (imported: string | null) => void;
}

export function ImportApiSheet({ project, onClose }: ImportApiSheetProps) {
  const gate = useCan("import_api");
  if (!project || !gate.allowed) return null;
  // A sheet opened for one project never carries its inputs to another.
  return <ImportApiSheetBody key={project} project={project} onClose={onClose} />;
}

type Step = 1 | 2 | 3;

function ImportApiSheetBody({ project, onClose }: { project: string; onClose: (imported: string | null) => void }) {
  const isMutating = useStudioStore((s) => s.isMutating);
  const lock = useStudioStore((s) => canvasLock(s));
  const [step, setStep] = useState<Step>(1);
  const [source, setSource] = useState<ImportSourceInput>({ mode: "url", url: "", file: null, app: "", baseUrl: "" });
  const [problem, setProblem] = useState<ImportProblem | null>(null);
  // The run the server is answering, and the step its answer opens.
  const [run, setRun] = useState<ImportPreviewRun | null>(null);
  const [pending, setPending] = useState<{ run: number; step: 2 | 3 } | null>(null);
  const [preview, setPreview] = useState<IntegrationImportPreview | null>(null);
  // The request the shown preview was made from: Import sends the same source, app id and base URL.
  const [previewed, setPreviewed] = useState<IntegrationImportRequest | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [acknowledged, setAcknowledged] = useState(false);
  const [saving, setSaving] = useState(false);
  const query = useImportPreview(project, run);
  const stepHeading = useRef<HTMLHeadingElement | null>(null);

  // An answer for the run in flight opens the step it was asked for, with the server's selection, but only while it
  // still answers what the sheet shows: the same step, spec, app id and base URL, and (for the review) the same
  // selection. Anything else is dropped, never imported.
  useEffect(() => {
    const data = query.data;
    if (!data || !pending || !run || pending.run !== run.run) return;
    const current = sourceRequest(source);
    const fromStep = pending.step === 2 ? 1 : 2;
    const stillAsked =
      step === fromStep &&
      "request" in current &&
      sameSource(current.request, run.request) &&
      (pending.step === 2 || (previewed !== null && sameSource(previewed, run.request) && sameSet(selected, run.request.operations ?? [])));
    if (!stillAsked) {
      setPending(null);
      return;
    }
    setPreview(data);
    setPreviewed(run.request);
    setSelected(data.selection);
    setAcknowledged(false);
    setStep(pending.step);
    setPending(null);
  }, [query.data, pending, run, source, step, previewed, selected]);
  // A refusal stays on the step that asked, as a sentence and a fix.
  useEffect(() => {
    if (query.error && pending && run && pending.run === run.run) {
      setProblem(importProblem(query.error));
      setPending(null);
    }
  }, [query.error, pending, run]);

  // Focus follows the step: its heading, which names it.
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    stepHeading.current?.focus();
  }, [step]);

  const asking = pending !== null;
  // A chosen file is read before it can be previewed.
  const reading = source.mode === "file" && source.file?.status === "reading";
  const ask = (request: IntegrationImportRequest, target: 2 | 3) => {
    setProblem(null);
    const next = nextImportPreviewRun(request);
    setRun(next);
    setPending({ run: next.run, step: target });
  };

  const previewSource = () => {
    if (asking || reading) return;
    const checked = sourceRequest(source);
    if ("problem" in checked) return setProblem(checked.problem);
    ask(checked.request, 2);
  };

  const sameSelection = preview !== null && sameSet(selected, preview.selection);
  const goReview = () => {
    if (!preview || !previewed || asking) return;
    setProblem(null);
    // The report and the approximations follow the selection: a changed selection is previewed again first.
    if (sameSelection) setStep(3);
    else ask({ ...previewed, operations: selected }, 3);
  };

  const back = () => {
    if (asking || saving) return;
    setProblem(null);
    setStep(step === 3 ? 2 : 1);
  };

  const close = (imported: string | null) => {
    // Nothing still asked for is read once the sheet has gone.
    setRun(null);
    onClose(imported);
  };

  const importNow = async () => {
    if (!preview || !previewed || saving || isMutating || lock) return;
    setProblem(null);
    setSaving(true);
    const body: IntegrationImportRequest = { ...previewed, operations: selected, expectedSpecHash: preview.specHash };
    try {
      const proposed = await proposeIntegrationImport(project, body);
      const accepted = await acceptProjectProposal(project, proposed.proposalId);
      if (!accepted.ok) {
        setProblem(codeProblem(accepted.code, accepted.message));
        setSaving(false);
        return;
      }
      useStudioStore.setState({ projectState: accepted.state, readiness: accepted.readiness, currentRevision: accepted.revision });
      toast(IMPORT_API_COPY.done(body.app, selected.length), { testId: "import-api-done" });
      setSaving(false);
      close(body.app);
    } catch (error) {
      setProblem(importProblem(error));
      setSaving(false);
    }
  };

  const max = preview?.cap.max ?? 30;
  const blockingSelected = preview ? preview.operations.filter((o) => o.blocking && selected.includes(o.operationId)).map((o) => o.operationId) : [];
  const needsAck = (preview?.acknowledgements.length ?? 0) > 0;
  const reviewReason =
    selected.length === 0 ? IMPORT_API_COPY.noneSelected : blockingSelected.length > 0 ? IMPORT_API_COPY.blockingSelected(blockingSelected) : null;
  // Another change saving is said once, by the alert in the review; the button's reason is its tooltip only.
  const busy = isMutating && !saving;
  const importReason = lock ? canvasLockReason(lock) : needsAck && !acknowledged ? IMPORT_API_COPY.needsAck : busy ? IMPORT_API_COPY.busy : null;

  const footer =
    step === 1 ? (
      <>
        <Button data-testid="import-api-cancel" onClick={() => close(null)}>
          {IMPORT_API_COPY.cancel}
        </Button>
        {reading ? (
          <Button data-testid="import-api-preview" variant="primary" disabled disabledReason={IMPORT_API_COPY.fileReading}>
            {IMPORT_API_COPY.preview}
          </Button>
        ) : (
          <Button data-testid="import-api-preview" variant="primary" loading={asking} onClick={previewSource}>
            {IMPORT_API_COPY.preview}
          </Button>
        )}
      </>
    ) : (
      <>
        <Button
          data-testid="import-api-back"
          onClick={back}
          disabled={saving || asking}
          disabledReason={asking ? IMPORT_API_COPY.previewing : IMPORT_API_COPY.importing}
          reasonPlacement="tooltip"
        >
          {IMPORT_API_COPY.back}
        </Button>
        {step === 2 ? (
          reviewReason ? (
            <Button data-testid="import-api-review" variant="primary" disabled disabledReason={reviewReason}>
              {IMPORT_API_COPY.review}
            </Button>
          ) : (
            <Button data-testid="import-api-review" variant="primary" loading={asking} onClick={goReview}>
              {IMPORT_API_COPY.review}
            </Button>
          )
        ) : importReason ? (
          <Button
            data-testid="import-api-approve"
            variant="primary"
            disabled
            disabledReason={importReason}
            {...(busy && importReason === IMPORT_API_COPY.busy ? { reasonPlacement: "tooltip" as const } : {})}
          >
            {IMPORT_API_COPY.confirm(selected.length)}
          </Button>
        ) : (
          <Button data-testid="import-api-approve" variant="primary" loading={saving} onClick={() => void importNow()}>
            {IMPORT_API_COPY.confirm(selected.length)}
          </Button>
        )}
      </>
    );

  const stepName = IMPORT_API_COPY.steps[step - 1]!;
  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !saving) close(null);
      }}
      title={IMPORT_API_COPY.title}
      description={IMPORT_API_COPY.description}
      footer={footer}
    >
      <div data-testid="import-api-sheet" data-step={step} className="contents">
        <ol aria-label={IMPORT_API_COPY.stepsLabel} className="flex min-w-0 items-center gap-4">
          {IMPORT_API_COPY.steps.map((name, i) => (
            <li
              key={name}
              aria-current={i + 1 === step ? "step" : undefined}
              className={i + 1 === step ? "type-label text-text-primary" : "type-caption text-text-secondary"}
            >
              {`${i + 1}. ${name}`}
            </li>
          ))}
        </ol>
        <h3 ref={stepHeading} tabIndex={-1} data-testid="import-api-step-heading" className="type-label text-text-primary outline-hidden">
          {IMPORT_API_COPY.stepOf(step, stepName)}
        </h3>
        {problem ? <ImportProblemCallout problem={problem} /> : null}
        {step === 1 ? (
          <SourceStep value={source} onChange={(patch) => setSource((s) => ({ ...s, ...patch }))} busyReason={asking ? IMPORT_API_COPY.previewing : null} />
        ) : null}
        {step === 2 && preview ? (
          <ChooseStep preview={preview} selected={selected} onSelectedChange={setSelected} max={max} busyReason={asking ? IMPORT_API_COPY.previewing : null} />
        ) : null}
        {step === 3 && preview ? (
          <>
            {busy ? (
              <p data-testid="import-api-busy" role="alert" className="type-body text-text-primary">
                {IMPORT_API_COPY.busy}
              </p>
            ) : null}
            <ReviewStep
              app={previewed?.app ?? ""}
              preview={preview}
              selectedCount={selected.length}
              acknowledged={acknowledged}
              onAcknowledgedChange={setAcknowledged}
            />
          </>
        ) : null}
      </div>
    </Sheet>
  );
}
