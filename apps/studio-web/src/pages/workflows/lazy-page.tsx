import { useRouter } from "@tanstack/react-router";
import { Component, Suspense, lazy, type ReactNode } from "react";
import { WORKFLOWS_COPY } from "../../copy/workflows.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";

// Story 12.10: the Workflows page holds the canvas (React Flow), so it loads in its own chunk, the first time a desktop
// Workflows page shows. Every other page, and the whole phone frame (whose workflow pages are read-only step lists,
// src/phone/workflows), never loads React Flow's code. While the chunk loads, the page's own loading state shows.

const WorkflowsPage = lazy(() => import("./index.tsx").then((module) => ({ default: module.WorkflowsPage })));

function WorkflowsChunkLoading() {
  return (
    <div data-testid="workflows-page" data-state="loading" className="flex min-w-0 flex-col gap-4">
      <Loading label={WORKFLOWS_COPY.loading}>
        <Skeleton shape="control" className="w-full" />
        <Skeleton shape="row" className="w-1/2" />
        <Skeleton shape="row" className="w-1/3" />
        <Skeleton shape="row" className="w-1/2" />
      </Loading>
    </div>
  );
}

type ChunkBoundaryState = { error: Error | null };

/**
 * The chunk can fail to load: a deploy replaced it while this tab stayed open, or the connection dropped. React keeps
 * a failed lazy load failed, so the way out is a reload, not a retry. Only the page's area shows the error; the shell
 * stays.
 */
class WorkflowsChunkBoundary extends Component<{ children: ReactNode }, ChunkBoundaryState> {
  override state: ChunkBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ChunkBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return <WorkflowsChunkFailed message={this.state.error.message} />;
  }
}

/** The page couldn't load: say so, and offer a reload (the router's `go(0)` reloads the tab). */
function WorkflowsChunkFailed({ message }: { message: string }) {
  const router = useRouter();
  return (
    <div data-testid="workflows-page" data-state="error" className="rounded-md p-4 elev-1">
      <ErrorState sentence={WORKFLOWS_COPY.chunkFailed} retryLabel={WORKFLOWS_COPY.chunkReload} onRetry={() => router.history.go(0)} details={message} />
    </div>
  );
}

/** The Workflows page, loaded on first use (see above). */
export function LazyWorkflowsPage({ workflowId }: { workflowId: string | null }) {
  return (
    <WorkflowsChunkBoundary>
      <Suspense fallback={<WorkflowsChunkLoading />}>
        <WorkflowsPage workflowId={workflowId} />
      </Suspense>
    </WorkflowsChunkBoundary>
  );
}
