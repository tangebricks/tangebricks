import type { AssetsDiff } from "@tangebricks/blueprint";
import { Callout } from "../ui/callout.tsx";
import { CodeBlock } from "../ui/code-block.tsx";

// Story 3.1: the public page files (static assets) a change adds, removes or edits. They are served to anyone, without the
// access key, on the app's own origin, so a reviewer sees every file with its size and hash and the changed lines, under a
// banner asking for a code review. Story 8.5 (review fix 1): shown in the Inbox's suggested-change detail before Accept,
// and in History's revision detail; drawn from src/ui (Callout, CodeBlock), and the change marker is a symbol said in
// words, so colour never carries it alone.

const shortHash = (hash: string) => hash.slice(0, 12);
const bytes = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`);

function FileLine({ symbol, word, path, meta }: { symbol: string; word: string; path: string; meta: string }) {
  return (
    <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 type-body">
      <span aria-hidden="true" className="w-4 shrink-0 type-mono text-text-secondary">
        {symbol}
      </span>
      <span className="sr-only">{word}: </span>
      <span className="min-w-0 type-mono break-all text-text-primary">{path}</span>
      <span className="text-text-secondary tabular-nums">{meta}</span>
    </p>
  );
}

export function AssetsDiffSection({ assets }: { assets: AssetsDiff | undefined }) {
  if (!assets || assets.added.length + assets.removed.length + assets.changed.length === 0) return null;
  return (
    <section aria-label="Public page files" data-testid="diff-section-assets" className="flex min-w-0 flex-col gap-3">
      <p className="type-label text-text-primary">Public page files</p>
      {assets.requiresHumanApproval && (
        <div data-testid="assets-review-banner">
          <Callout variant="warn" title="Public page files change: review the code.">
            They can change what your visitors run. These files are served to anyone, without the access key, on the app&apos;s own address.
          </Callout>
        </div>
      )}
      {assets.added.map((f) => (
        <div key={`asset-add-${f.path}`} data-testid={`asset-added-${f.path}`} className="flex min-w-0 flex-col gap-1">
          <FileLine symbol="+" word="Added" path={f.path} meta={`${bytes(f.size)}, sha256 ${shortHash(f.sha256)}`} />
          <CodeBlock mode="diff" before="" after={f.preview} label={`New file ${f.path}`} />
          {f.truncated && <p className="type-caption text-text-secondary">The file is longer than shown; compare its sha256.</p>}
        </div>
      ))}
      {assets.removed.map((f) => (
        <div key={`asset-rem-${f.path}`} data-testid={`asset-removed-${f.path}`} className="flex min-w-0 flex-col gap-1">
          <FileLine symbol="−" word="Removed" path={f.path} meta={`${bytes(f.size)}, sha256 ${shortHash(f.sha256)}`} />
        </div>
      ))}
      {assets.changed.map((f) => (
        <div key={`asset-chg-${f.path}`} data-testid={`asset-changed-${f.path}`} className="flex min-w-0 flex-col gap-1">
          <FileLine
            symbol="~"
            word="Changed"
            path={f.path}
            meta={`${bytes(f.before.size)} to ${bytes(f.after.size)}, sha256 ${shortHash(f.before.sha256)} to ${shortHash(f.after.sha256)}`}
          />
          <CodeBlock code={f.diff} label={`Changes to ${f.path}`} />
          {f.truncated && <p className="type-caption text-text-secondary">The diff was cut: not every changed line is shown. Compare the sha256 values.</p>}
        </div>
      ))}
    </section>
  );
}
