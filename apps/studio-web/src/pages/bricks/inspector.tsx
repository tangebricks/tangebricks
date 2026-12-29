import { PlusIcon, PowerIcon } from "@phosphor-icons/react";
import { useBlocker, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { BRICKS_COPY, BRICK_CARD_COPY, BRICK_INSPECTOR_COPY, brickCategoryName } from "../../copy/bricks.ts";
import { errorText } from "../../copy/errors.ts";
import { readinessCopy, subjectOfIssue } from "../../copy/readiness.ts";
import { useCan } from "../../data/permissions.ts";
import { sealNewSecret } from "../../data/secrets.ts";
import { canvasLock, canvasLockReason, useStudioStore } from "../../store.ts";
import { computeBrickEnablePreview, computeStudioValidationIssues, hasSchedulingOrQueueTriggers } from "../../types.ts";
import type { AuthorAttribution, CatalogBrickManifest } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ChipList } from "../../ui/chip-list.tsx";
import { ConflictCard } from "../../ui/conflict-card.tsx";
import { ConfirmDialog } from "../../ui/dialog.tsx";
import { Field } from "../../ui/field.tsx";
import { FixIt, highlightField } from "../../ui/fix-it.tsx";
import { Inspector } from "../../ui/inspector.tsx";
import type { InspectorHandle } from "../../ui/inspector.tsx";
import { Input } from "../../ui/input.tsx";
import { SecretField } from "../../ui/secret-field.tsx";
import type { SecretValue } from "../../ui/secret-field.tsx";
import { Select } from "../../ui/select.tsx";
import { Slider } from "../../ui/slider.tsx";
import { Switch } from "../../ui/switch.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";
import type { BrickPanel } from "../../navigation.ts";
import { retiredBrick } from "../../retired-brick.ts";
import { RetiredBrickNotice } from "../_shared/retired-brick.tsx";
import { brickCategory, brickState } from "./brick-face.ts";
import {
  asText,
  blockingNeed,
  boundBrickSecrets,
  brickConfig,
  brickConflictRows,
  brickFieldElementId,
  brickNeeds,
  brickSaveOps,
  brickSecretFields,
  brickSecretHandle,
  brickSettingError,
  brickSettingFields,
  changedBrickKeys,
  currentBrickValue,
  emptyBrickDraft,
  isEmptyBrickDraft,
  needOtherBricks,
  withBrickSecret,
  withBrickSetting,
} from "./brick-settings.ts";
import type { BrickDraft, BrickSecretDraft, BrickSettingField } from "./brick-settings.ts";
import { BrickAbout, BrickUpgrades, InspectorSection as Section } from "./inspector-tabs.tsx";
import { UNKNOWN_PERSON, authorDisplayName, useProjectPeople } from "../../data/people.ts";
import type { People } from "../../data/people.ts";

// Story 10.4 (EXPERIENCE.md Bricks, Inspector, Fix-it pattern; component-specs 3, 4, 11; the epic's R2): the Bricks
// page's inspector, the src/ui Inspector beside the cards (it replaced the legacy RightDock brick inspector). Settings
// shows, in order: the blocking need as a sentence with Fix (which jumps to the field and highlights it for 2s), what the
// brick adds as chips, the settings form generated from the setting types with a secret field per declared secret, and
// what it needs (bricks, with Turn on for a missing one; secrets; scheduling).
//
// Edits stay pending (the footer counts them, with Discard and Save) until Save sends one revision on the revision the
// edits started on. A save that collides with someone else's change to the brick (the server's 409, or their revision
// arriving first) shows the conflict card: Keep mine, or Use latest. Closing, selecting another brick or leaving the
// page with pending edits asks "Discard changes?". Read-only, with the reason: a viewer (AD-13), a comparison, a brick
// that is off.

/** The controls a jump lands on, in order of preference, enabled ones only (a disabled radio would drop the focus). */
const TAKES_FOCUS = [
  'input:not([type="hidden"]):not([type="radio"]):not(:disabled)',
  '[role="combobox"]:not([aria-disabled="true"])',
  '[role="slider"]',
  '[role="switch"]:not(:disabled)',
  "button:not(:disabled)",
];

const STATUS: Record<"on" | "needs-setup" | "off", Status> = { on: "ok", "needs-setup": "warn", off: "neutral" };

/** The brick's card, which focus returns to when the inspector closes. */
function brickCardRef(brickId: string): RefObject<HTMLElement | null> {
  return {
    get current() {
      return document.querySelector<HTMLElement>(`[data-testid$="-brick-card-${CSS.escape(brickId)}"] [data-slot=brick-card-open]`);
    },
  } as RefObject<HTMLElement | null>;
}

/** Who made the conflicting change: you in another tab, or anyone else by the shared author name (story 12.15). */
function authorWord(author: AuthorAttribution, me: string | undefined, people: People): string {
  if (author.type === "human" && author.id.replace(/^user:/, "") === me) return BRICK_INSPECTOR_COPY.conflict.you;
  const name = authorDisplayName(author, me ?? null, people);
  return name === UNKNOWN_PERSON ? BRICK_INSPECTOR_COPY.conflict.someone : name;
}

/** The wrapper a Fix or a jump lands on; the field a jump names carries the highlighted test id. */
function Target({
  id,
  fieldKey,
  highlighted,
  testId,
  children,
}: {
  id: string;
  fieldKey: string;
  highlighted: string | null;
  testId: string;
  children: ReactNode;
}) {
  const on = highlighted === fieldKey;
  return (
    <div
      id={id}
      // A focus fallback for a jump, when the field holds no control that can take focus.
      tabIndex={-1}
      data-testid={on ? "inspector-highlighted-field" : testId}
      data-field-key={on ? fieldKey : undefined}
      className="rounded outline-hidden"
    >
      {children}
    </div>
  );
}

interface BrickInspectorProps {
  manifest: CatalogBrickManifest;
  draft: BrickDraft | null;
  onDraftChange: (update: (draft: BrickDraft) => BrickDraft) => void;
  /** Drops the draft; `bound` are handles it sealed that the commit just bound, kept rather than removed. */
  onDiscard: (bound?: readonly string[]) => void;
  onClose: () => void;
  onTurnOn: (brickId: string) => void;
  /** Story 10.5: the footer's Turn off opens the turn-off sheet. */
  onTurnOff: (brickId: string) => void;
  readOnlyReason: string | null;
  handleRef: RefObject<InspectorHandle | null>;
}

function BrickInspector({ manifest, draft, onDraftChange, onDiscard, onClose, onTurnOn, onTurnOff, readOnlyReason, handleRef }: BrickInspectorProps) {
  const brickId = manifest.id;
  const projectState = useStudioStore((s) => s.projectState);
  const catalog = useStudioStore((s) => s.catalog);
  const readiness = useStudioStore((s) => s.readiness);
  const secrets = useStudioStore((s) => s.secrets);
  const user = useStudioStore((s) => s.user);
  const people = useProjectPeople(useStudioStore((s) => s.activeProjectId));
  const isMutating = useStudioStore((s) => s.isMutating);
  const commitOps = useStudioStore((s) => s.commitOps);
  const removeSecret = useStudioStore((s) => s.removeSecret);
  const selectItem = useStudioStore((s) => s.selectItem);
  const setMutationError = useStudioStore((s) => s.setMutationError);
  const pendingConflict = useStudioStore((s) => s.pendingConflict);
  const resolvePendingConflict = useStudioStore((s) => s.resolvePendingConflict);
  const highlighted = useStudioStore((s) => s.highlightedInspectorField);
  const setHighlighted = useStudioStore((s) => s.setHighlightedInspectorField);
  const loadProjectSecrets = useStudioStore((s) => s.loadProjectSecrets);
  // Story 10.5: the open tab is the URL's `panel`; switching tabs adds a history entry, so Back returns to the last one.
  const panel = useStudioStore((s) => s.view.brickPanel);
  const setView = useStudioStore((s) => s.setView);
  const project = useStudioStore((s) => s.activeProjectId ?? s.projectState?.project ?? null);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const edit = useCan("edit_blueprint");
  const secretGate = useCan("manage_secrets");
  const [saving, setSaving] = useState(false);
  const [resolving, setResolving] = useState(false);
  // This inspector's last failed save: shown here, once (the page banner does not repeat it).
  const [failure, setFailure] = useState<{ title: string; details: string } | null>(null);

  const entry = projectState?.bricks.find((b) => b.id === brickId);
  const config = entry?.config;
  const enabledIds = useMemo(() => new Set((projectState?.bricks ?? []).map((b) => b.id)), [projectState?.bricks]);
  const fields = useMemo(() => brickSettingFields(manifest), [manifest]);
  const secretFields = useMemo(() => brickSecretFields(manifest), [manifest]);
  const secretNames = useMemo(() => secretFields.map((s) => s.name), [secretFields]);
  const bound = useMemo(() => boundBrickSecrets(projectState, brickId), [projectState, brickId]);
  const issues = useMemo(() => computeStudioValidationIssues(projectState, catalog, secrets, readiness), [projectState, catalog, secrets, readiness]);
  const preview = useMemo(() => computeBrickEnablePreview(brickId, projectState, catalog), [brickId, projectState, catalog]);
  const needs = useMemo(() => brickNeeds(manifest, enabledIds, catalog, preview?.missingProviders), [manifest, enabledIds, catalog, preview]);

  const state = brickState(brickId, enabledIds, issues);
  const need = entry ? blockingNeed(issues, brickId) : null;
  const needCopy = need ? readinessCopy(need.code, subjectOfIssue(need, projectState), { withDetails: false }) : null;
  const changed = draft ? changedBrickKeys(draft, config, fields, bound) : [];
  const value = (field: BrickSettingField) => (draft && field.key in draft.config ? draft.config[field.key] : currentBrickValue(field, config));
  const errors = fields
    .map((f) => ({ key: f.key, error: brickSettingError(f.def, value(f)) }))
    .filter((e): e is { key: string; error: string } => Boolean(e.error));
  // The card belongs to pending edits: without a draft (saved or discarded) there is nothing to keep.
  const conflict = draft && pendingConflict && pendingConflict.targetKind === "brick" && pendingConflict.targetId === brickId ? pendingConflict : null;
  const name = manifest.ui?.displayName ?? manifest.id;
  const editable = !readOnlyReason;
  const nameOf = (id: string) => catalog[id]?.ui?.displayName ?? id;

  // A value back at the brick's current one is no edit: the override (or secret choice) is dropped.
  const setData = (field: BrickSettingField, next: unknown) => onDraftChange((d) => withBrickSetting(d, field, next, config));
  const setSecret = (secretName: string, next: BrickSecretDraft) => onDraftChange((d) => withBrickSecret(d, secretName, next, bound[secretName]));
  // Each Fix press jumps again, even to the field already highlighted.
  const [jumps, setJumps] = useState(0);

  // The saved secrets a secret field offers: the vault's list, loaded when a brick with secrets opens.
  const [loadingSecrets, setLoadingSecrets] = useState(false);
  const hasSecrets = secretFields.length > 0;
  useEffect(() => {
    if (!hasSecrets || !secretGate.allowed) return;
    let live = true;
    setLoadingSecrets(true);
    loadProjectSecrets()
      .catch(() => [])
      .finally(() => {
        if (live) setLoadingSecrets(false);
      });
    return () => {
      live = false;
    };
  }, [brickId, hasSecrets, secretGate.allowed, loadProjectSecrets]);

  // Story 10.5: each jump (a new highlighted field, or a Fix press) is handled once: it opens Settings, where the fields
  // are (replacing the entry: the jump is not a tab move), then focuses the field. A highlight already handled never
  // moves the tab again, so a tab the user picks afterwards, or Back to one, stays.
  const pendingJump = useRef(false);
  useEffect(() => {
    if (!highlighted) return;
    pendingJump.current = true;
    if (panel !== "settings") setView({ brickPanel: "settings" }, { replace: true });
    // Runs when a jump arrives only.
  }, [highlighted, jumps]);

  // A jump from elsewhere (Overview's Fix, the issues drawer) or this inspector's Fix: focus and highlight the field.
  useEffect(() => {
    if (!highlighted || panel !== "settings" || !pendingJump.current) return;
    const timer = setTimeout(() => {
      pendingJump.current = false;
      const field = document.getElementById(brickFieldElementId(highlighted, secretNames));
      if (!field) return;
      highlightField(field);
      // The first control that can take focus: a secret field's "Use a saved secret" is off when there is none yet.
      // With none (a read-only field), the field itself.
      const control = TAKES_FOCUS.map((selector) => field.querySelector<HTMLElement>(selector)).find(Boolean) ?? field;
      control.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(timer);
  }, [highlighted, jumps, brickId, secretNames, panel]);

  /**
   * Save, or Keep mine on the conflict card: seal each typed secret value under a new handle of this brick (create-only,
   * after the saved secrets load, so one in use is never overwritten), then one commit of configure_brick and the
   * secret bindings on the given base. A value a failed Save already sealed is bound under the same handle, not sealed
   * again. Keep mine builds it on the latest settings at the conflicting revision, with only the draft's changed
   * settings over them, so the other author's settings the draft did not change stay.
   */
  const commitDraft = async (base: { revision: number; config: Record<string, unknown> | undefined }) => {
    if (!draft) return;
    setFailure(null);
    // A replay, a comparison or a preview opened meanwhile: nothing is sealed or sent.
    if (canvasLock(useStudioStore.getState())) return;
    const sealed: Record<string, string> = {};
    for (const [secretName, secret] of Object.entries(draft.secrets)) {
      if (secret.kind !== "new" || !secret.value.trim()) continue;
      const value = secret.value.trim();
      const prior = draft.sealed[secretName];
      if (prior && prior.value === value) {
        sealed[secretName] = prior.handle;
        continue;
      }
      // The value changed since a failed Save sealed it: that handle was never bound, so it goes.
      if (prior) {
        await removeSecret(prior.handle, false);
        onDraftChange((d) => {
          const { [secretName]: _gone, ...rest } = d.sealed;
          return { ...d, sealed: rest };
        });
      }
      const res = await sealNewSecret(
        (taken) => brickSecretHandle(brickId, secretName, taken),
        { kind: "brick_secret", label: BRICK_INSPECTOR_COPY.secretLabel(name, secretName), appOrBrick: brickId, value },
        Object.values(sealed),
      );
      if (!res.ok) {
        setMutationError(null);
        setFailure({ title: BRICK_INSPECTOR_COPY.sealFailed, details: res.code ? errorText(res.code) : res.error });
        return;
      }
      sealed[secretName] = res.ref;
      onDraftChange((d) => ({ ...d, sealed: { ...d.sealed, [secretName]: { handle: res.ref, value } } }));
    }
    const ops = brickSaveOps(draft, base.config, fields, bound, Date.now(), sealed);
    if (ops.length === 0) {
      onDiscard();
      return;
    }
    const res = await commitOps(ops, BRICK_INSPECTOR_COPY.saveSummary(name), { baseRevision: base.revision });
    if (res.ok) {
      onDiscard(Object.values(sealed));
      return;
    }
    // The conflict card is the message for a collision; anything else is one alert here, not also the page's banner.
    setMutationError(null);
    if (!useStudioStore.getState().pendingConflict) setFailure({ title: BRICK_INSPECTOR_COPY.failed, details: res.error });
  };

  const busy = isMutating && !saving && !resolving;
  const saveReason = conflict
    ? BRICK_INSPECTOR_COPY.saveWhileConflict
    : errors.length > 0
      ? BRICK_INSPECTOR_COPY.saveBlocked(errors.length)
      : busy
        ? BRICK_INSPECTOR_COPY.busy
        : undefined;

  const save = async () => {
    if (!draft || !editable || saving || saveReason) return;
    setSaving(true);
    try {
      await commitDraft({ revision: draft.baseRevision, config });
    } finally {
      setSaving(false);
    }
  };

  const resolve = async (choice: "mine" | "ai") => {
    if (!conflict) return;
    setResolving(true);
    try {
      if (choice === "ai") {
        const res = await resolvePendingConflict("ai");
        if (res.ok) onDiscard();
        return;
      }
      const latest = conflict.aiState.bricks.find((b) => b.id === brickId)?.config;
      useStudioStore.setState({ pendingConflict: null });
      await commitDraft({ revision: conflict.conflictingRevision, config: latest });
    } finally {
      setResolving(false);
    }
  };

  const secretReason = readOnlyReason ?? (secretGate.allowed ? undefined : (secretGate.reason ?? undefined));
  const handles = [...new Set([...secrets.map((s) => s.ref), ...Object.values(bound)])];
  const steps = (preview?.adds.nodes ?? []).map((n) => BRICK_INSPECTOR_COPY.step(n.label, n.role));
  const routes = preview?.adds.routes ?? [];
  const tables = preview?.adds.tables ?? [];
  const scheduling = hasSchedulingOrQueueTriggers(manifest, config ?? {});
  // A conflict-type need names the bricks it is about, each a link to it (an unknown brick has none to name).
  const otherBricks = need ? needOtherBricks(need.code, manifest, enabledIds, catalog) : [];
  // Story 10.5: the footer's Turn off, for a brick that is on. A viewer sees only the reason (AD-13); while edits are
  // pending, another change saves, or the brick is read-only (a replay, a comparison, a preview), it is off with the reason.
  const turnOffReason = changed.length > 0 && editable ? BRICK_INSPECTOR_COPY.turnOffPending : isMutating ? BRICK_INSPECTOR_COPY.busy : readOnlyReason;
  const footer = !entry ? undefined : edit.allowed ? (
    <Button
      variant="ghost"
      icon={PowerIcon}
      data-testid="brick-inspector-turn-off"
      disabled={Boolean(turnOffReason)}
      disabledReason={turnOffReason ?? ""}
      onClick={turnOffReason ? undefined : () => onTurnOff(brickId)}
    >
      {BRICK_INSPECTOR_COPY.turnOff}
    </Button>
  ) : (
    <span data-testid="brick-inspector-turn-off-reason" className="min-w-0 type-caption text-text-secondary">
      {edit.reason}
    </span>
  );

  const settingControl = (field: BrickSettingField) => {
    const current = value(field);
    const error = errors.find((e) => e.key === field.key)?.error;
    const reason = readOnlyReason ?? undefined;
    let control: ReactNode;
    if (field.kind === "switch") {
      control = (
        <Switch
          label={field.label}
          description={field.helper}
          checked={current === true}
          onCheckedChange={(next) => setData(field, next)}
          {...(reason ? { disabledReason: reason } : {})}
        />
      );
    } else if (field.kind === "slider" && field.def.type === "integer") {
      const n = typeof current === "number" ? current : Number(current);
      control = (
        <Slider
          label={field.label}
          min={field.def.min}
          max={field.def.max}
          defaultValue={field.def.default}
          value={Number.isFinite(n) ? n : field.def.default}
          onValueChange={(next) => setData(field, next)}
          error={error}
          {...(reason ? { disabledReason: reason } : {})}
        />
      );
    } else if (field.kind === "choice") {
      control = (
        <Field label={field.label} helper={field.helper} error={error} disabledReason={reason}>
          <Select options={field.options ?? []} value={asText(current)} onValueChange={(next) => next !== null && setData(field, next)} />
        </Field>
      );
    } else {
      control = (
        <Field label={field.label} helper={field.helper} error={error} disabledReason={reason}>
          <Input
            mono={field.kind === "number"}
            inputMode={field.kind !== "number" ? undefined : field.def.type === "integer" ? "numeric" : "decimal"}
            value={asText(current)}
            onChange={(event) => setData(field, event.target.value)}
          />
        </Field>
      );
    }
    return (
      <Target key={field.key} id={brickFieldElementId(field.key, [])} fieldKey={field.key} highlighted={highlighted} testId={`inspector-setting-${field.key}`}>
        {control}
      </Target>
    );
  };

  const secretControl = (secret: (typeof secretFields)[number]) => {
    const draftSecret = draft?.secrets[secret.name];
    const boundHandle = bound[secret.name] ?? "";
    // Controlled, so saved secrets that load after the inspector opened still offer "Use a saved secret" first.
    const shown: SecretValue = draftSecret
      ? draftSecret.kind === "new"
        ? draftSecret
        : { kind: "saved", handle: draftSecret.handle || boundHandle || null }
      : boundHandle
        ? { kind: "saved", handle: boundHandle }
        : handles.some((h) => h.startsWith("sec_"))
          ? { kind: "saved", handle: null }
          : { kind: "new", value: "" };
    const label = secret.optional ? BRICK_INSPECTOR_COPY.optional(secret.name) : secret.name;
    return (
      <Target
        key={secret.name}
        id={brickFieldElementId(secret.name, secretNames)}
        fieldKey={secret.name}
        highlighted={highlighted}
        testId={`inspector-secret-${secret.name}`}
      >
        <SecretField
          label={<span className="type-mono">{label}</span>}
          handles={handles}
          loading={loadingSecrets}
          value={shown}
          onValueChange={(next) =>
            setSecret(secret.name, next.kind === "new" ? { kind: "new", value: next.value } : { kind: "saved", handle: next.handle || boundHandle })
          }
          helper={
            boundHandle ? (
              <>
                {BRICK_INSPECTOR_COPY.secretBound}
                <span className="type-mono">{boundHandle}</span>
              </>
            ) : secret.generated ? (
              BRICK_INSPECTOR_COPY.secretGenerated
            ) : (
              (BRICK_INSPECTOR_COPY.secretHints[secret.name] ?? BRICK_INSPECTOR_COPY.secretHelper)
            )
          }
          {...(secretReason ? { disabledReason: secretReason } : {})}
        />
      </Target>
    );
  };

  const secretState = (secret: (typeof secretFields)[number]): { status: Status; word: string } =>
    bound[secret.name]
      ? { status: "ok", word: BRICK_INSPECTOR_COPY.secretSet }
      : secret.generated
        ? { status: "info", word: BRICK_INSPECTOR_COPY.secretGeneratedLater }
        : secret.optional
          ? { status: "neutral", word: BRICK_INSPECTOR_COPY.secretMissingOptional }
          : { status: "warn", word: BRICK_INSPECTOR_COPY.secretMissing };

  return (
    <Inspector
      key={brickId}
      handleRef={handleRef}
      type={BRICK_INSPECTOR_COPY.type(brickCategoryName(brickCategory(manifest)))}
      name={name}
      status={{ status: STATUS[state], word: BRICK_CARD_COPY.state[state] }}
      unsavedCount={editable ? changed.length : 0}
      saving={saving}
      saveDisabledReason={saveReason}
      onSave={() => void save()}
      onDiscard={() => onDiscard()}
      showDiscard
      discardLabel={BRICK_INSPECTOR_COPY.discard}
      savingReason={BRICK_INSPECTOR_COPY.saving}
      onClose={onClose}
      returnFocusRef={brickCardRef(brickId)}
      tabs={{
        items: [
          { value: "settings", label: BRICK_INSPECTOR_COPY.tabs.settings },
          { value: "about", label: BRICK_INSPECTOR_COPY.tabs.about },
          { value: "upgrades", label: BRICK_INSPECTOR_COPY.tabs.upgrades },
        ],
        value: panel,
        onValueChange: (next) => setView({ brickPanel: next as BrickPanel }),
      }}
      footer={footer}
    >
      <div data-testid="inspector-brick-detail" data-brick={brickId} data-panel={panel} className="flex min-w-0 flex-col gap-5">
        {failure ? (
          <div data-testid="brick-inspector-error" role="alert">
            <Callout variant="danger" title={failure.title} details={failure.details} />
          </div>
        ) : null}
        {conflict ? (
          <ConflictCard
            title={BRICK_INSPECTOR_COPY.conflict.title(authorWord(conflict.conflictingAuthor, user?.id, people))}
            body={BRICK_INSPECTOR_COPY.conflict.body}
            rows={brickConflictRows(fields, draft!, conflict.aiState.bricks.find((b) => b.id === brickId)?.config)}
            labels={{
              setting: BRICK_INSPECTOR_COPY.conflict.setting,
              mine: BRICK_INSPECTOR_COPY.conflict.mine,
              latest: BRICK_INSPECTOR_COPY.conflict.latest,
              empty: BRICK_INSPECTOR_COPY.conflict.empty,
            }}
            keepMineLabel={BRICK_INSPECTOR_COPY.conflict.keepMine}
            useLatestLabel={BRICK_INSPECTOR_COPY.conflict.useLatest}
            onKeepMine={() => void resolve("mine")}
            onUseLatest={() => void resolve("ai")}
            busy={resolving}
            {...(readOnlyReason ? { disabledReason: readOnlyReason } : {})}
          />
        ) : null}

        {panel === "about" ? <BrickAbout manifest={manifest} /> : null}
        {panel === "upgrades" && project ? <BrickUpgrades project={project} orgId={orgId} brickId={brickId} /> : null}
        {panel === "settings" && need && needCopy ? (
          <Section title={BRICK_INSPECTOR_COPY.sections.need} testId="brick-blocking-need">
            <FixIt
              sentence={needCopy.sentence}
              targetId={brickFieldElementId(need.fieldKey ?? "requires", secretNames)}
              fixLabel={BRICK_INSPECTOR_COPY.fix}
              onFix={() => {
                setHighlighted(need.fieldKey ?? "requires");
                setJumps((n) => n + 1);
              }}
            />
            {needCopy.fix ? <p className="type-caption text-text-secondary">{needCopy.fix}</p> : null}
            {otherBricks.length > 0 ? (
              <ul aria-label={BRICK_INSPECTOR_COPY.needOthers} className="flex min-w-0 flex-wrap items-center gap-2">
                {otherBricks.map((id) => (
                  <li key={id}>
                    <Button size="dense" variant="ghost" data-testid={`brick-need-other-${id}`} onClick={() => selectItem({ kind: "brick", id })}>
                      {BRICK_INSPECTOR_COPY.openOther(nameOf(id))}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </Section>
        ) : null}

        {panel === "settings" ? (
          <>
            <Section title={BRICK_INSPECTOR_COPY.sections.adds} testId="inspector-brick-adds">
              {routes.length === 0 && steps.length === 0 && tables.length === 0 ? (
                <p className="type-body text-text-secondary">{BRICK_INSPECTOR_COPY.addsNothing}</p>
              ) : null}
              {routes.length > 0 ? <ChipList label={BRICK_INSPECTOR_COPY.addsRoutes} items={routes} mono /> : null}
              {steps.length > 0 ? <ChipList label={BRICK_INSPECTOR_COPY.addsSteps} items={steps} /> : null}
              {tables.length > 0 ? <ChipList label={BRICK_INSPECTOR_COPY.addsTables} items={tables} mono /> : null}
            </Section>

            <Section title={BRICK_INSPECTOR_COPY.sections.settings} testId="inspector-brick-settings" id="brick-settings">
              {fields.length === 0 && secretFields.length === 0 ? <p className="type-body text-text-secondary">{BRICK_INSPECTOR_COPY.noSettings}</p> : null}
              {fields.map(settingControl)}
              {secretFields.map(secretControl)}
            </Section>

            <Section title={BRICK_INSPECTOR_COPY.sections.needs}>
              <Target
                id="brick-field-requires"
                fieldKey={highlighted === "conflicts" || highlighted === "secrets" ? highlighted : "requires"}
                highlighted={highlighted}
                testId="brick-needs"
              >
                <div className="flex min-w-0 flex-col gap-3">
                  {needs.length === 0 && secretFields.length === 0 && !scheduling ? (
                    <p className="type-body text-text-secondary">{BRICK_INSPECTOR_COPY.needsNothing}</p>
                  ) : null}
                  {needs.length > 0 ? (
                    <ul aria-label={BRICK_INSPECTOR_COPY.needsBricks} className="flex min-w-0 flex-col gap-2">
                      {needs.map((n) => (
                        <li key={n.capability} data-testid={`brick-needs-cap-${n.capability}`} className="flex min-w-0 items-center justify-between gap-3">
                          <span className="flex min-w-0 flex-col">
                            <span className="type-body text-text-primary">{BRICK_INSPECTOR_COPY.needsCapability(n.capability)}</span>
                            <span className="type-caption text-text-secondary">
                              {n.providers.length > 0
                                ? n.providers.map((id) => BRICK_INSPECTOR_COPY.providedBy(nameOf(id))).join(", ")
                                : n.suggested
                                  ? BRICK_INSPECTOR_COPY.missingProvider
                                  : BRICK_INSPECTOR_COPY.noProvider}
                            </span>
                          </span>
                          {n.providers.length === 0 && n.suggested && edit.allowed ? (
                            <Button
                              size="dense"
                              icon={PlusIcon}
                              data-testid={`brick-needs-turn-on-${n.suggested}`}
                              disabled={isMutating}
                              disabledReason={BRICK_INSPECTOR_COPY.busy}
                              onClick={isMutating ? undefined : () => onTurnOn(n.suggested!)}
                            >
                              {BRICK_INSPECTOR_COPY.turnOnProvider(nameOf(n.suggested))}
                            </Button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {secretFields.length > 0 ? (
                    <ul aria-label={BRICK_INSPECTOR_COPY.needsSecrets} className="flex min-w-0 flex-col gap-2">
                      {secretFields.map((secret) => {
                        const s = secretState(secret);
                        return (
                          <li key={secret.name} className="flex min-w-0 items-center justify-between gap-3">
                            <span className="min-w-0 truncate type-mono text-text-primary">{secret.name}</span>
                            <Tag status={s.status}>{s.word}</Tag>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                  {scheduling ? <p className="type-caption text-text-secondary">{BRICK_INSPECTOR_COPY.scheduling}</p> : null}
                </div>
              </Target>
            </Section>
          </>
        ) : null}
      </div>
    </Inspector>
  );
}

/** Removes the secrets a failed Save sealed for this draft that no binding uses (Discard, Use latest, leaving). */
function removeUnboundSealed(draft: BrickDraft | null, bound: readonly string[] = []): void {
  if (!draft) return;
  const st = useStudioStore.getState();
  const inUse = new Set([...(st.projectState?.secretRefs ?? []).map((r) => r.ref), ...bound]);
  for (const { handle } of Object.values(draft.sealed)) {
    if (!inUse.has(handle)) void st.removeSecret(handle, false);
  }
}

/**
 * The router's side of the leave guard. A sidebar link, Back or a typed URL that leaves the Bricks page while edits are
 * pending waits on "Discard changes?"; moving between bricks (a new `$brickId`) is the selection guard's.
 */
function RouterLeaveBlocker({
  dirtyRef,
  allowRef,
  ask,
}: {
  dirtyRef: RefObject<boolean>;
  allowRef: RefObject<boolean>;
  ask: (proceed: () => void, stay?: () => void) => void;
}) {
  useBlocker({
    shouldBlockFn: ({ current, next }) => {
      if (!dirtyRef.current || allowRef.current) return false;
      const page = (path: string) => path.split("/").slice(0, 4).join("/");
      if (page(current.pathname) === page(next.pathname)) return false;
      return new Promise<boolean>((resolve) =>
        ask(
          () => resolve(false),
          () => resolve(true),
        ),
      );
    },
    enableBeforeUnload: () => dirtyRef.current && !allowRef.current,
  });
  return null;
}

/**
 * The Bricks page's inspector for the selected brick: the panel (or nothing, when no brick is selected) and the
 * "Discard changes?" question asked when the selection or the page moves away from pending edits.
 */
export function useBrickInspector({ onTurnOn, onTurnOff }: { onTurnOn: (brickId: string) => void; onTurnOff: (brickId: string) => void }): {
  inspector: ReactNode;
  guard: ReactNode;
} {
  const selection = useStudioStore((s) => s.selection);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const catalog = useStudioStore((s) => s.catalog);
  const projectState = useStudioStore((s) => s.projectState);
  const dirtyTarget = useStudioStore((s) => s.dirtyTarget);
  const setDirtyTarget = useStudioStore((s) => s.setDirtyTarget);
  const selectItem = useStudioStore((s) => s.selectItem);
  // Stories 9.8, 9.9: while a replay, a comparison or a suggested change's preview is open, nothing is changed (nor
  // sealed): the store refuses it too.
  const lock = useStudioStore((s) => canvasLock(s));
  const edit = useCan("edit_blueprint");
  const [draft, setDraft] = useState<BrickDraft | null>(null);
  // A pending "Discard changes?": where the user was heading (`proceed`), and what keeps them here (`stay`).
  const [leave, setLeave] = useState<{ proceed: () => void; stay?: () => void } | null>(null);
  const allowLeave = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const handleRef = useRef<InspectorHandle | null>(null);

  const brickId = selection?.kind === "brick" ? selection.id : null;
  const manifest = brickId ? catalog[brickId] : undefined;
  const enabled = Boolean(brickId && projectState?.bricks.some((b) => b.id === brickId));
  const draftManifest = draft ? catalog[draft.brickId] : undefined;

  const pending = useCallback(
    (d: BrickDraft | null): number => {
      const m = d ? catalog[d.brickId] : undefined;
      if (!d || !m) return 0;
      const config = projectState?.bricks.find((b) => b.id === d.brickId)?.config;
      return changedBrickKeys(d, config, brickSettingFields(m), boundBrickSecrets(projectState, d.brickId)).length;
    },
    [catalog, projectState],
  );
  const pendingCount = pending(draft);
  const dirty = pendingCount > 0;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const askLeave = useCallback((proceed: () => void, stay?: () => void) => setLeave({ proceed, ...(stay ? { stay } : {}) }), []);

  const name = manifest?.ui?.displayName ?? brickId ?? "";
  const readOnlyReason = !edit.allowed
    ? (edit.reason ?? "")
    : lock === "replay"
      ? BRICK_INSPECTOR_COPY.readOnly.replay
      : lock === "compare"
        ? BRICK_INSPECTOR_COPY.readOnly.compare
        : lock === "proposal"
          ? canvasLockReason(lock)
          : !enabled
            ? BRICK_INSPECTOR_COPY.readOnly.off(name)
            : null;

  // Leaving the page with pending edits asks first: the store's page changes through the leave guard, the router's (a
  // sidebar link, Back) through its blocker below.
  const setLeaveGuard = useStudioStore((s) => s.setLeaveGuard);
  useEffect(() => {
    if (!dirty) return;
    allowLeave.current = false;
    const guard = (proceed: () => void) => {
      if (allowLeave.current || !dirtyRef.current) return false;
      askLeave(proceed);
      return true;
    };
    setLeaveGuard(guard);
    return () => {
      if (useStudioStore.getState().leaveGuard === guard) setLeaveGuard(null);
    };
  }, [dirty, askLeave, setLeaveGuard]);

  // Gone from the page: the edits are gone, so nothing may still treat this brick as dirty.
  useEffect(
    () => () => {
      removeUnboundSealed(draftRef.current);
      const st = useStudioStore.getState();
      if (st.dirtyTarget?.kind === "brick") st.setDirtyTarget(null);
      const id = draftRef.current?.brickId;
      if (id && st.pendingConflict?.targetKind === "brick" && st.pendingConflict.targetId === id) useStudioStore.setState({ pendingConflict: null });
    },
    [],
  );

  // The store's dirty target mirrors the pending edits, so a revision that touches this brick while they are pending
  // (or a 409 on Save) becomes the conflict card. No pending edits: no dirty target.
  useEffect(() => {
    if (draft && draftManifest && pendingCount > 0) {
      const config = projectState?.bricks.find((b) => b.id === draft.brickId)?.config;
      setDirtyTarget({
        kind: "brick",
        id: draft.brickId,
        draftData: brickConfig(draft, config, brickSettingFields(draftManifest)),
        baseRevision: draft.baseRevision,
      });
    } else if (dirtyTarget?.kind === "brick" && (!draft || dirtyTarget.id === draft.brickId)) {
      setDirtyTarget(null);
    }
    // dirtyTarget is written here, so it is not a dependency.
  }, [draft, draftManifest, pendingCount, projectState, setDirtyTarget]);

  // Selecting another brick (or nothing) with pending edits asks first: the selection goes back to the brick and
  // "Discard changes?" opens; Discard changes goes on to where the user was heading.
  useEffect(() => {
    if (!draft) return;
    if (brickId === draft.brickId) return;
    if (pendingCount === 0) {
      discard();
      return;
    }
    const to = selection;
    askLeave(() => selectItem(to));
    selectItem({ kind: "brick", id: draft.brickId }, undefined, { replace: true });
    // Runs on a change of selection only.
  }, [selection]);

  // Discard (and a Save or Use latest that went through): no edits, so no dirty target and no conflict card, and no
  // secret a failed Save sealed that nothing bound.
  const discard = useCallback(
    (bound: readonly string[] = []) => {
      removeUnboundSealed(draftRef.current, bound);
      const id = draftRef.current?.brickId;
      dirtyRef.current = false;
      setDraft(null);
      const st = useStudioStore.getState();
      if (st.dirtyTarget?.kind === "brick") setDirtyTarget(null);
      if (id && st.pendingConflict?.targetKind === "brick" && st.pendingConflict.targetId === id) useStudioStore.setState({ pendingConflict: null });
    },
    [setDirtyTarget],
  );

  const onDraftChange = useCallback(
    (update: (d: BrickDraft) => BrickDraft) => {
      if (!brickId) return;
      setDraft((prev) => {
        const kept = prev && prev.brickId === brickId ? prev : null;
        // A draft with nothing pending starts again on the current revision and settings, so a change seen since is not
        // a conflict.
        const config = projectState?.bricks.find((b) => b.id === brickId)?.config;
        const base = !kept
          ? emptyBrickDraft(brickId, currentRevision, config)
          : pending(kept) === 0
            ? { ...kept, baseRevision: currentRevision, baseConfig: config }
            : kept;
        const next = update(base);
        // Nothing left (every field back at its value): no draft.
        return isEmptyBrickDraft(next) ? null : next;
      });
    },
    [brickId, currentRevision, pending, projectState],
  );

  const close = useCallback(() => selectItem(null), [selectItem]);

  let inspector: ReactNode = null;
  if (brickId && manifest) {
    inspector = (
      <BrickInspector
        key={brickId}
        manifest={manifest}
        draft={draft && draft.brickId === brickId ? draft : null}
        onDraftChange={onDraftChange}
        onDiscard={discard}
        onClose={close}
        onTurnOn={onTurnOn}
        onTurnOff={onTurnOff}
        readOnlyReason={readOnlyReason}
        handleRef={handleRef}
      />
    );
  } else if (brickId && projectState) {
    // A brick the project has whose catalog entry has not loaded: say so, rather than an empty panel.
    inspector = (
      <Inspector type={BRICK_INSPECTOR_COPY.type(brickCategoryName("other"))} name={brickId} onClose={close} returnFocusRef={brickCardRef(brickId)}>
        <div data-testid="inspector-brick-detail" data-brick={brickId}>
          {retiredBrick(brickId) ? (
            <RetiredBrickNotice brickId={brickId} {...(readOnlyReason ? {} : { onTurnOff })} />
          ) : (
            <Callout variant="warn" title={BRICKS_COPY.partialTitle(1)}>
              {BRICKS_COPY.partialBody}
            </Callout>
          )}
        </div>
      </Inspector>
    );
  }

  const leaveName = draftManifest?.ui?.displayName ?? draft?.brickId ?? "";
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  const hasRouter = Boolean(useRouter({ warn: false }));
  const guard = (
    <>
      {hasRouter ? <RouterLeaveBlocker dirtyRef={dirtyRef} allowRef={allowLeave} ask={askLeave} /> : null}
      <ConfirmDialog
        open={leave !== null}
        onOpenChange={(open) => {
          if (open) return;
          const pendingLeave = leaveRef.current;
          setLeave(null);
          pendingLeave?.stay?.();
        }}
        title={BRICK_INSPECTOR_COPY.leave.title}
        consequence={BRICK_INSPECTOR_COPY.leave.consequence(pendingCount, leaveName)}
        confirmLabel={BRICK_INSPECTOR_COPY.leave.confirm}
        cancelLabel={BRICK_INSPECTOR_COPY.leave.cancel}
        tone="danger"
        objectName={leaveName}
        onConfirm={() => {
          const pendingLeave = leaveRef.current;
          leaveRef.current = null;
          setLeave(null);
          allowLeave.current = true;
          discard();
          pendingLeave?.proceed();
        }}
      />
    </>
  );

  return { inspector, guard };
}
