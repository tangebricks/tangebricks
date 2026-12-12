import type { DiffChange } from "../../ui/diff-row.tsx";

// Story 12.4: a suggested change's changes on the phone, as plain rows grouped by the object they touch. What changed,
// its kind as a word (Added, Changed, Removed), and the values before and after, wrapped in full. No checkboxes and no
// disclosure buttons: the phone reads the change; choosing among them is desktop work (and 12.5's accept takes them all).

const KIND_WORD: Record<DiffChange["kind"], string> = { added: "Added", changed: "Changed", removed: "Removed" };

function groups(changes: readonly DiffChange[]): Array<{ key: string; object: DiffChange["object"]; changes: DiffChange[] }> {
  const byObject = new Map<string, { key: string; object: DiffChange["object"]; changes: DiffChange[] }>();
  for (const change of changes) {
    const key = `${change.object.type}\u0000${change.object.name}`;
    const group = byObject.get(key) ?? { key, object: change.object, changes: [] };
    group.changes.push(change);
    byObject.set(key, group);
  }
  return [...byObject.values()];
}

function Value({ label, value }: { label: string; value: string }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="type-caption text-text-muted">{label}</span>
      <span className="line-clamp-4 min-w-0 type-mono break-all whitespace-pre-wrap text-text-primary">{value}</span>
    </span>
  );
}

export function PlainChanges({ changes }: { changes: readonly DiffChange[] }) {
  return (
    <div data-testid="phone-inbox-change-groups" className="flex min-w-0 flex-col gap-3">
      {groups(changes).map((group) => (
        <section key={group.key} aria-label={`${group.object.type} ${group.object.name}`} className="flex min-w-0 flex-col rounded-md elev-sunk">
          <p className="border-b border-border-1 px-3 py-2 type-caption break-words text-text-secondary">
            {group.object.type} <span className="text-text-primary">{group.object.name}</span>
          </p>
          <ul className="flex min-w-0 flex-col">
            {group.changes.map((change) => (
              <li key={change.id} data-testid="phone-inbox-change" data-kind={change.kind} className="flex min-w-0 flex-col gap-1 px-3 py-2">
                <span className="min-w-0 type-body break-words text-text-primary">
                  <span className="type-label">{KIND_WORD[change.kind]}</span> <span className="text-text-secondary">{change.type}</span> {change.name}
                </span>
                {change.before !== undefined ? <Value label="Before" value={change.before} /> : null}
                {change.after !== undefined ? <Value label={change.before !== undefined ? "After" : "Value"} value={change.after} /> : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
