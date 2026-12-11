import { DEPLOYS_COPY } from "../../copy/deploys.ts";
import { PHONE_DEPLOYS_COPY as COPY } from "../../copy/phone-deploys.ts";

// Story 13.5 (audit P2-8, P2-9): a phone card's meta line, from the desktop's. A card that runs nothing already says
// "Not deployed" (its health word), so the line doesn't say it again; the sandbox's "Try your app from Overview" lines,
// which lead nowhere on the phone (its Overview has no Try your app), say it is done on a computer.

const PHONE_LINE: Record<string, string | null> = {
  [DEPLOYS_COPY.notDeployedMeta]: null,
  [DEPLOYS_COPY.sandboxTry]: COPY.sandboxNone,
  [DEPLOYS_COPY.sandboxExpired]: COPY.sandboxExpired,
  [DEPLOYS_COPY.sandboxDeleted]: COPY.sandboxDeleted,
};

export function phoneMeta(lines: readonly string[]): string[] {
  return lines.flatMap((line) => {
    const phone = Object.hasOwn(PHONE_LINE, line) ? PHONE_LINE[line] : line;
    return phone ? [phone] : [];
  });
}
