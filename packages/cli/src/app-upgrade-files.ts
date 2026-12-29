// Story 14.18: the files an upgrade writes, and the way back. What was there is kept in a folder of the app first, so a
// write that fails, a step that fails and Ctrl+C all put every file back, and a run that was killed is found by the next
// one. The folder goes away when the upgrade is through or everything is back.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const BACKUP = ".tangebricks-upgrade";
const MANIFEST = "manifest.json";

/** One file: its name in the backup (null when the app did not have it), and what the upgrade wrote (null: npm did). */
interface Kept {
  path: string;
  was: string | null;
  wrote: string | null;
}

const bytes = (path: string): Buffer | null => (existsSync(path) ? readFileSync(path) : null);
const same = (a: Buffer | null, b: Buffer | null) => (a === null || b === null ? a === b : a.equals(b));

/** Puts the files back; the ones that could not be, each with the reason. The backup goes when all are. */
function putBack(folder: string, kept: readonly Kept[]): string[] {
  const failed: string[] = [];
  for (const { path, was } of kept) {
    try {
      const data = was === null ? null : readFileSync(join(folder, BACKUP, was));
      if (same(bytes(join(folder, path)), data)) continue;
      if (data === null) rmSync(join(folder, path), { force: true });
      else writeFileSync(join(folder, path), data);
    } catch (error) {
      failed.push(`${path} (${(error as Error).message})`);
    }
  }
  if (failed.length === 0) rmSync(join(folder, BACKUP), { recursive: true, force: true });
  return failed;
}

/** Keeps what is there of `files` and `also` (what npm writes), then writes `files`. A write that fails throws. */
export function writeUpgrade(folder: string, files: Readonly<Record<string, string>>, also: readonly string[]) {
  const dir = join(folder, BACKUP);
  mkdirSync(dir, { recursive: true });
  const kept = [...Object.keys(files), ...also].map((path, i): Kept => {
    const data = bytes(join(folder, path));
    if (data !== null) writeFileSync(join(dir, String(i)), data);
    return { path, was: data === null ? null : String(i), wrote: files[path] ?? null };
  });
  // The list comes last and whole: with it the backup is complete, without it nothing in the app was touched.
  writeFileSync(join(dir, `${MANIFEST}.part`), JSON.stringify(kept));
  renameSync(join(dir, `${MANIFEST}.part`), join(dir, MANIFEST));
  return {
    write: () => {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(folder, path)), { recursive: true });
        writeFileSync(join(folder, path), text);
      }
    },
    restore: () => putBack(folder, kept),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** The upgrade an earlier run left half done: undefined when there is none. */
export function brokenOff(folder: string): { restore: () => string[] } | undefined {
  const dir = join(folder, BACKUP);
  if (!existsSync(dir)) return undefined;
  if (!existsSync(join(dir, MANIFEST))) return { restore: () => putBack(folder, []) };
  return {
    restore: () => {
      const kept = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Kept[];
      // A file that is neither as it was nor as the upgrade wrote it has work of the user's in it.
      const changed = kept.filter(({ path, was, wrote }) => {
        const now = bytes(join(folder, path));
        return wrote !== null && !same(now, Buffer.from(wrote)) && !same(now, was === null ? null : readFileSync(join(dir, was)));
      });
      if (changed.length > 0)
        return changed.map(({ path, was }) => `${path} was changed since; ${was === null ? "the app did not have it before" : `as it was: ${BACKUP}/${was}`}`);
      return putBack(folder, kept);
    },
  };
}
