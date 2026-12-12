import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { applyTemplate, fetchProjectDetail, fetchProjectRevisions, fetchStarterTemplates } from "../api.ts";
import type { ApplyTemplateResult, StarterTemplate } from "../api.ts";
import { useStudioStore } from "../store.ts";
import { PRESET_BLUEPRINTS } from "../types.ts";
import type { BlueprintState, ReadinessResult } from "../types.ts";
import { refreshAfterOwnRevision } from "./timeline.ts";

// Story 8.9 (AD-7): the starter templates as server state, and applying one to a project. The cards' data (names, the
// one-line summary, the bricks each one turns on) comes only from `GET /api/templates`. Applying goes through the
// existing import endpoint, as the old Overview's preset buttons did: the server makes exactly one revision, which
// Undo reverts through the revert endpoint (src/data/revisions.ts).

/** `['templates']`: the same for every project, and fixed while Studio runs. */
const templatesKey = ["templates"] as const;

/** The starter templates, loaded once. */
export function useTemplates() {
  return useQuery({ queryKey: templatesKey, queryFn: fetchStarterTemplates, staleTime: Number.POSITIVE_INFINITY });
}

/**
 * The blueprint a template's import sends: the one the old preset buttons sent (`PRESET_BLUEPRINTS` in src/types.ts,
 * built from the same preset files as the server's templates), or the server's own blueprint for a template Studio
 * has no preset for. Null when neither exists, so the card can't apply it.
 */
export function templateBlueprint(template: Pick<StarterTemplate, "id" | "blueprint">): BlueprintState | null {
  return PRESET_BLUEPRINTS[template.id] ?? template.blueprint ?? null;
}

/** What `isBlankProject` reads: the parts of a blueprint a template's "replace" import would overwrite. */
export interface BlankCheckState {
  identity?: string;
  bricks?: readonly unknown[];
  entities?: readonly unknown[];
  workflows?: readonly unknown[];
  secretRefs?: readonly unknown[];
  integrations?: Record<string, unknown>;
  assets?: Record<string, unknown>;
  metadata?: { displayName?: string; description?: string };
}

/**
 * Review fix 1: true only for a project with nothing a template could overwrite, so the template picker (whose import
 * replaces the whole blueprint) can never wipe anything. Blank means: the stub identity, and no bricks, data tables,
 * workflows, secret bindings, imported integrations or assets, and no name or description set in the metadata. Layout,
 * viewport and catalog version only describe other content, so they don't count. A project that is empty of bricks,
 * tables and workflows but holds any of the rest gets the normal empty state instead (it leads to Bricks).
 */
export function isBlankProject(state: BlankCheckState | null): boolean {
  if (!state) return false;
  const none = (list?: readonly unknown[]) => (list?.length ?? 0) === 0;
  const noKeys = (record?: Record<string, unknown>) => Object.keys(record ?? {}).length === 0;
  const named = Boolean(state.metadata?.displayName?.trim() || state.metadata?.description?.trim());
  return (
    (state.identity ?? "stub") === "stub" &&
    none(state.bricks) &&
    none(state.entities) &&
    none(state.workflows) &&
    none(state.secretRefs) &&
    noKeys(state.integrations) &&
    noKeys(state.assets) &&
    !named
  );
}

/**
 * After this tab made a revision (a template applied, or undone): the store takes the server's state at once, with the
 * revisions list that holds the new one, so the project WebSocket's frame for it changes nothing (as the old preset
 * buttons did). A newer revision already in the store wins, and when the list can't load, the frame brings the change
 * as it brings anyone's. The caller refreshes the timeline (`refreshAfterOwnRevision`, which the revert hook does).
 */
export async function takeOwnRevision(projectId: string, result: { revision: number; state: BlueprintState; readiness?: ReadinessResult }): Promise<void> {
  // Review fix 2: the change already happened; nothing here may turn it into a failure. Any error leaves it to the frame.
  try {
    const revisions = await fetchProjectRevisions(projectId);
    const store = useStudioStore.getState();
    if (store.activeProjectId !== projectId || store.currentRevision > result.revision) return;
    // Without the new revision in the list, the frame would apply the same ops again on top: leave it to the frame.
    if (!revisions.some((r) => r.revision === result.revision)) return;
    store.setProjectData({
      project: projectId,
      revision: result.revision,
      state: result.state,
      ...(result.readiness ? { readiness: result.readiness } : {}),
      revisions,
    });
  } catch {
    // The project WebSocket's revision frame brings the change, as it brings anyone's.
  }
}

/** The sentence when the project changed between the picker showing and the template going in. */
export const PROJECT_MOVED =
  "Your project changed since this page showed it, so Studio didn't add the template. Look at what changed, then pick again if you still want it.";

/** What applying a template needs: the template, and the revision the picker showed (the project was blank there). */
export interface ApplyTemplateRequest {
  template: StarterTemplate;
  seenRevision: number;
}

/** Applies a starter template to the project: one new revision. */
export function useApplyTemplate(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["p", projectId, "templates", "apply"],
    mutationFn: async ({ template, seenRevision }: ApplyTemplateRequest): Promise<ApplyTemplateResult> => {
      const blueprint = templateBlueprint(template);
      if (!blueprint) throw new Error(`Studio can't add the template ${template.name} yet.`);
      // Review fix 1: the import replaces the whole blueprint and takes no base revision, so the project is read again
      // just before it: if it moved past the revision the picker showed, or holds anything, nothing is sent. A change
      // landing between this read and the import is the race that remains (no server change in this story).
      let current: { revision: number; state: BlueprintState };
      try {
        current = await fetchProjectDetail(projectId);
      } catch {
        throw new Error("Studio couldn't check your project before adding the template. Try again.");
      }
      if (current.revision !== seenRevision || !isBlankProject(current.state)) throw new Error(PROJECT_MOVED);
      return applyTemplate(projectId, blueprint, template.id);
    },
    // One timeline refresh for the new revision, however its frame and this answer interleave; then the store.
    onSuccess: (result) => {
      refreshAfterOwnRevision(client, projectId, result.revision);
      return takeOwnRevision(projectId, result);
    },
  });
}
