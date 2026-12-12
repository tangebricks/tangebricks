import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { StudioApiError, fetchProjectSecrets, testProjectConnection } from "../api.ts";
import type { ConnectionTestResult, UpsertSecretInput } from "../api.ts";
import { errorText } from "../copy/errors.ts";
import { useStudioStore } from "../store.ts";
import type { StudioSecretMetadata } from "../types.ts";

// Story 10.4 review: a typed secret value is sealed under a new handle, never over one in use. The handles in use are
// the saved secrets (loaded first: a failed load stops here, since a handle can't be checked free without them) and the
// blueprint's bindings. The server seals create-only, so a handle taken meanwhile is refused (409
// SECRET_HANDLE_IN_USE) rather than overwritten; then the next free handle is tried, once.

export type SealResult = { ok: true; ref: string } | { ok: false; code: string | null; error: string };

/** The handles in use now: the saved secrets and the blueprint's bindings. */
function takenHandles(): string[] {
  const st = useStudioStore.getState();
  return [...st.secrets.map((s) => s.ref), ...(st.projectState?.secretRefs ?? []).map((r) => r.ref)];
}

/**
 * Seals `input.value` under the handle `handleFor` picks from the handles in use (plus `alsoTaken`), create-only.
 * A failed load of the saved secrets is shown as the page's error (SECRETS_LIST_FAILED) and nothing is sealed.
 */
export async function sealNewSecret(
  handleFor: (taken: readonly string[]) => string,
  input: Omit<UpsertSecretInput, "ref" | "createOnly">,
  alsoTaken: readonly string[] = [],
): Promise<SealResult> {
  const store = useStudioStore.getState();
  try {
    await store.loadProjectSecrets();
  } catch {
    const error = errorText("SECRETS_LIST_FAILED");
    store.setMutationError(error);
    return { ok: false, code: "SECRETS_LIST_FAILED", error };
  }
  const refused: string[] = [];
  let last: SealResult = { ok: false, code: "SECRET_HANDLE_IN_USE", error: errorText("SECRET_HANDLE_IN_USE") };
  for (let attempt = 0; attempt < 2; attempt++) {
    const ref = handleFor([...takenHandles(), ...alsoTaken, ...refused]);
    const res = await useStudioStore.getState().upsertSecret({ ...input, ref, createOnly: true });
    if (res.ok) return { ok: true, ref };
    last = { ok: false, code: res.code ?? null, error: res.error };
    if (res.code !== "SECRET_HANDLE_IN_USE") return last;
    refused.push(ref);
  }
  return last;
}

// Story 11.10 (AD-7): the project's secrets as server state, for the Connections page: `GET /api/projects/:project/
// secrets` (the saved values, each with its key hint and status, the handles the blueprint binds without a value, and
// the connections an OAuth sign-in made), cached under `['p', projectId, 'secrets']`. The page lists the secrets Studio
// sealed from a typed value; the OAuth connections are the app connections' (`src/data/connections.ts`). No polling: a
// save, a rotate, a delete or a test refreshes both lists.

/** `['p', projectId, 'secrets']`. */
function secretsKey(projectId: string) {
  return ["p", projectId, "secrets"] as const;
}

/** `['p', projectId, 'connections']`: the app connections and the agents' requests (`src/data/connections.ts`). */
export function connectionsKey(projectId: string) {
  return ["p", projectId, "connections"] as const;
}

/** One API lists both, so whatever changes a secret or a connection refreshes the two lists. */
export function invalidateConnectionQueries(client: QueryClient, projectId: string): void {
  void client.invalidateQueries({ queryKey: secretsKey(projectId) });
  void client.invalidateQueries({ queryKey: connectionsKey(projectId) });
}

/** An OAuth sign-in made it: an app connection, not a typed secret. */
export function isAppConnection(entry: Pick<StudioSecretMetadata, "authType" | "kind">): boolean {
  return entry.authType === "oauth2" || entry.kind === "oauth2";
}

/** A failure without a code becomes REQUEST_FAILED, so the copy module words it (AD-10). */
function asApiError(error: unknown, fallback: string): unknown {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

/**
 * The project's secrets, without the OAuth connections. The full answer also reaches the store's `secrets`, which the
 * inspectors' secret fields and the readiness checks read.
 */
export function useSecrets(projectId: string | null) {
  return useQuery({
    queryKey: secretsKey(projectId ?? ""),
    queryFn: async ({ signal }) => {
      let all: StudioSecretMetadata[];
      try {
        all = await fetchProjectSecrets(projectId ?? "", signal);
      } catch (error) {
        if (signal.aborted) throw error;
        throw asApiError(error, "Failed to load the secrets");
      }
      const store = useStudioStore.getState();
      if (store.activeProjectId === projectId) store.setSecrets(all);
      return all;
    },
    select: (all: StudioSecretMetadata[]) => all.filter((entry) => !isAppConnection(entry)),
    enabled: Boolean(projectId),
  });
}

/** Saves a secret (a new one, or a new value for one): through the store, which updates the revision and the readiness. */
export function useSaveSecret(projectId: string | null) {
  const client = useQueryClient();
  return useMutation({
    // The variables hold the typed value: the mutation leaves the cache as soon as nothing observes it, and the page
    // resets it once the sheet closes, so the value is kept no longer than the sheet that shows it.
    gcTime: 0,
    mutationFn: async (input: UpsertSecretInput): Promise<StudioSecretMetadata> => {
      const res = await useStudioStore.getState().upsertSecret(input);
      if (!res.ok) {
        // The sheet shows the refusal; nothing else on the page should.
        useStudioStore.getState().setMutationError(null);
        throw new StudioApiError(0, res.code ?? "REQUEST_FAILED", res.error);
      }
      return res.secret;
    },
    onSettled: () => {
      if (projectId) invalidateConnectionQueries(client, projectId);
    },
  });
}

/** Deletes a secret and unbinds it from the bricks and steps that use it. */
export function useDeleteSecret(projectId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (ref: string): Promise<void> => {
      const res = await useStudioStore.getState().removeSecret(ref, true);
      if (!res.ok) {
        useStudioStore.getState().setMutationError(null);
        // No code comes back from a refused delete: the copy words it, and the server's message goes to Details (AD-10).
        throw new StudioApiError(0, "REQUEST_FAILED", res.error);
      }
    },
    onSettled: () => {
      if (projectId) invalidateConnectionQueries(client, projectId);
    },
  });
}

/**
 * Tests a saved secret or connection (`POST .../connections/:ref/test`: every saved secret is sealed there too). The
 * answer's status and check time land on the cached row at once; both lists load again after.
 */
export function useTestSecret(projectId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (ref: string): Promise<ConnectionTestResult> => {
      try {
        return await testProjectConnection(projectId ?? "", ref);
      } catch (error) {
        throw asApiError(error, "The test didn't finish");
      }
    },
    onSuccess: (result) => {
      if (!projectId) return;
      const patch = (entry: StudioSecretMetadata) =>
        entry.ref === result.ref ? { ...entry, status: result.status, lastCheckedAt: result.lastCheckedAt } : entry;
      client.setQueryData<StudioSecretMetadata[]>(secretsKey(projectId), (old) => old?.map(patch));
      client.setQueryData<{ connections: StudioSecretMetadata[] }>(connectionsKey(projectId), (old) =>
        old ? { ...old, connections: old.connections.map(patch) } : old,
      );
    },
    onSettled: () => {
      if (projectId) invalidateConnectionQueries(client, projectId);
    },
  });
}
