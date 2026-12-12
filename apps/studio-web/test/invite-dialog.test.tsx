// Story 11.16 review: an accept names the role the person saw, and an invite that changed to another role while open
// shows the new role with a note instead of joining blind.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StudioApiError, answerMyInvite } from "../src/api.ts";
import { INVITE_COPY } from "../src/copy/settings.ts";
import { InviteDialog } from "../src/shell/invite-dialog.tsx";

const fetchBefore = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

function stubFetch(status: number, body: unknown, seen: Array<{ url: string; init: RequestInit | undefined }>) {
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("answering an invite", () => {
  it("an accept sends the role the person saw; a decline sends no body", async () => {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    stubFetch(200, { member: {} }, seen);
    await answerMyInvite("inv_1", "accept", "builder");
    await answerMyInvite("inv_1", "decline", "builder");
    expect(seen[0]?.url).toContain("/api/me/invites/inv_1/accept");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ expectedRole: "builder" });
    expect(seen[1]?.url).toContain("/api/me/invites/inv_1/decline");
    expect(seen[1]?.init?.body).toBeUndefined();
  });

  it("a changed invite is a coded error", async () => {
    stubFetch(409, { error: { code: "INVITE_CHANGED", message: "changed" } }, []);
    const error = await answerMyInvite("inv_1", "accept", "viewer").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StudioApiError);
    expect((error as StudioApiError).code).toBe("INVITE_CHANGED");
  });

  it("the dialog notes a changed invite and names its new role", () => {
    const noop = () => {};
    render(<InviteDialog orgName="Acme" role="builder" invitedByName="Olivia" answering={null} onAnswer={noop} onClose={noop} changed />);
    expect(screen.getByText(INVITE_COPY.changed("builder"))).toBeTruthy();
    expect(screen.getByText(INVITE_COPY.body("Acme", "builder", "Olivia"))).toBeTruthy();
    cleanup();
    render(<InviteDialog orgName="Acme" role="builder" invitedByName="Olivia" answering={null} onAnswer={noop} onClose={noop} />);
    expect(screen.queryByText(INVITE_COPY.changed("builder"))).toBeNull();
  });
});
