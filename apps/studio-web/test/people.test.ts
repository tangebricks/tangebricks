import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { UNKNOWN_AGENT, UNKNOWN_PERSON, authorDisplayName, emailLocalPart, peopleFrom, personName } from "../src/data/people.ts";
import type { TimelineApproval, TimelineChange, TimelineDeploy } from "../src/data/timeline.ts";
import { auditActorName, authorKeyName, changeCredit, timelineRow } from "../src/pages/_shared/history-items.ts";
import { activityRow } from "../src/pages/_shared/overview-state.ts";
import { paletteGroups } from "../src/shell/palette-groups.ts";

// Story 12.15 (fix 6): a person is shown by name, else their email's local part, and never by their user id; "You" for
// the signed-in person; an agent by its client's name. One helper (data/people.ts) behind every place a person shows.

const ME = "usr_me";
const RAW = "C5QrNLxUGZ7aQ1"; // an opaque user id, as the owner saw it
const people = peopleFrom(
  [
    { userId: "usr_priya", name: "Priya", email: "priya@example.com" },
    { userId: "usr_noname", name: null, email: "sam.lee@example.com" },
    { userId: "usr_viewer_sees", name: "  ", email: null },
  ],
  { id: ME, name: "Asha", email: "asha@example.com" },
);
const ago = new Date(Date.now() - 60_000).toISOString();
const now = Date.now();

describe("the one author name helper", () => {
  it.each([
    ["the signed-in person", ME, "You"],
    ["with a user: prefix", `user:${ME}`, "You"],
    ["a member by name", "usr_priya", "Priya"],
    ["a member with no name, by email local part", "usr_noname", "sam.lee"],
    ["an email-like id", "sam@example.com", "sam"],
    ["a member with a blank name and no email", "usr_viewer_sees", UNKNOWN_PERSON],
    ["an opaque id nobody names", RAW, UNKNOWN_PERSON],
    ["an MCP token id", "mcp_1234", UNKNOWN_AGENT],
    ["nothing", "", UNKNOWN_PERSON],
  ])("names %s", (_what, id, expected) => {
    expect(personName(id, people, ME)).toBe(expected);
    expect(personName(id, people, ME)).not.toContain(RAW);
  });

  it("names agents by their client, never a token id", () => {
    expect(authorDisplayName({ type: "agent", id: "mcp_1", client: "Claude Desktop" }, ME, people)).toBe("Claude Desktop");
    expect(authorDisplayName({ type: "agent", id: "mcp_1" }, ME, people)).toBe(UNKNOWN_AGENT);
    expect(authorDisplayName("agent:Claude Desktop", ME, people)).toBe("Claude Desktop");
    expect(authorDisplayName(`human:${RAW}`, ME, people)).toBe(UNKNOWN_PERSON);
    expect(authorDisplayName("usr_priya", ME, people)).toBe("Priya");
    expect(emailLocalPart("x@y.z")).toBe("x");
    expect(emailLocalPart("not-an-email")).toBeNull();
  });
});

const change = (actorId: string, acceptedBy?: string): TimelineChange => ({
  kind: "change",
  id: "rev:3",
  at: ago,
  actor: { type: "human", id: actorId },
  authorKey: `user:${actorId}`,
  revision: 3,
  parentRevision: 2,
  summary: "",
  ops: [],
  ...(acceptedBy ? { acceptedBy: { type: "human" as const, id: acceptedBy } } : {}),
});
const deploy: TimelineDeploy = {
  kind: "deploy",
  id: "deploy:d1",
  at: ago,
  actor: { type: "human", id: RAW },
  authorKey: `user:${RAW}`,
  deployId: "d1",
  revision: 3,
  env: "preview",
  status: "succeeded",
  action: "environment.deploy",
};
const approval: TimelineApproval = {
  kind: "approval",
  id: "approval:a1",
  at: ago,
  actor: { type: "human", id: "usr_priya" },
  authorKey: "user:usr_priya",
  approvalId: "a1",
  decision: "rejected",
  action: "deploy",
  env: "production",
  revision: 3,
  requestedBy: "Claude Desktop",
};

// Every place Studio shows a person, and the module that names them through the helper. The pure ones are run; the
// rendered ones (badges, Deploys' By column, inspectors, the legacy conflict card) are checked to name authors through
// data/people.ts and to show no raw actor id.
const RENDERED_PLACES: Array<[place: string, file: string, uses: RegExp]> = [
  ["workflow step cards", "src/components/WorkflowCanvasView.tsx", /authorDisplayName\(effectiveAuthor, userId, people\)/],
  ["brick cards", "src/pages/bricks/index.tsx", /authorDisplayName\(highlight\.author, userId, people\)/],
  ["the Data table list", "src/pages/data/index.tsx", /authorDisplayName\(highlight\.author, userId, people\)/],
  ["Deploys history (desktop)", "src/pages/deploys/deploy-history.tsx", /authorDisplayName\(d\.actorId, props\.userId, props\.people\)/],
  ["Deploys history (phone)", "src/phone/deploys/history.tsx", /authorDisplayName\(d\.actorId, props\.userId, props\.people\)/],
  ["the step inspector's conflict line", "src/pages/workflows/inspector.tsx", /authorDisplayName\(author, me \?\? null, people\)/],
  ["the brick inspector's conflict line", "src/pages/bricks/inspector.tsx", /authorDisplayName\(author, me \?\? null, people\)/],
  ["the legacy conflict card", "src/components/HistoryAndLedgerView.tsx", /authorDisplayName\(pendingConflict\.conflictingAuthor, userId, people\)/],
  ["History's author filter (desktop)", "src/pages/history/index.tsx", /authorName\(a\.actor, userId, people\)/],
  ["History's author filter (phone)", "src/phone/history/index.tsx", /authorName\(a\.actor, userId, people\)/],
  ["the audit log", "src/pages/history/audit.tsx", /auditActorName\(entry, userId, people\)/],
];

describe("every place a person is shown uses the helper", () => {
  it("History rows, details and the author filter", () => {
    expect(timelineRow(change(RAW), ME, now, people).secondary).toBe("Change · Someone · revision 3");
    expect(timelineRow(change("usr_priya"), ME, now, people).secondary).toBe("Change · Priya · revision 3");
    expect(timelineRow(deploy, ME, now, people).secondary).toBe("Deploy · Someone");
    expect(timelineRow(approval, ME, now, people).secondary).toBe("Approval · Priya · asked by Claude Desktop");
    expect(authorKeyName(`user:${RAW}`, ME, people)).toBe("Someone");
    expect(authorKeyName("user:usr_noname", ME, people)).toBe("sam.lee");
  });

  it("an accepted suggestion credits the agent and the person", () => {
    const suggested = { ...change(""), actor: { type: "agent" as const, id: "mcp_1", client: "Claude Desktop" } };
    expect(changeCredit({ ...suggested, acceptedBy: { type: "human", id: ME } }, ME, people)).toBe("Suggested by Claude Desktop, accepted by You");
    expect(changeCredit({ ...suggested, acceptedBy: { type: "human", id: "usr_priya" } }, ME, people)).toBe("Suggested by Claude Desktop, accepted by Priya");
    expect(changeCredit(suggested, ME, people)).toBe("Claude Desktop");
  });

  it("Overview's Recent activity", () => {
    expect(activityRow(change("usr_noname"), ME, now, people).secondary).toBe("sam.lee · revision 3");
    expect(activityRow(deploy, ME, now, people).secondary).toBe("Someone · deploy");
    expect(activityRow(approval, ME, now, people).secondary).toBe("Priya · asked by Claude Desktop");
  });

  it("the audit log", () => {
    expect(auditActorName({ actor: `user:${RAW}`, actorId: RAW, actorType: "human" }, ME, people)).toBe("Someone");
    expect(auditActorName({ actor: "user:usr_priya", actorId: "usr_priya", actorType: "human" }, ME, people)).toBe("Priya");
    expect(auditActorName({ actor: "agent:mcp_9", actorId: "mcp_9", actorType: "agent" }, ME, people)).toBe(UNKNOWN_AGENT);
  });

  it("the command palette's revisions", () => {
    const groups = paletteGroups({
      projectState: null,
      catalog: {},
      revisions: [{ revision: 2, parentRevision: 1, author: { type: "human", id: RAW }, summary: "Edit", semanticHash: "h", createdAt: ago }],
      openPage: () => undefined,
      select: () => undefined,
      toggleOutline: () => undefined,
      userId: ME,
      people,
    });
    const hint = groups.flatMap((g) => g.items).find((i) => i.id === "revision:2")?.hint ?? "";
    expect(hint).toBe("Edit (Someone)");
    expect(hint).not.toContain(RAW);
  });

  it.each(RENDERED_PLACES)("%s names authors through data/people.ts", (_place, file, uses) => {
    const source = readFileSync(resolve(import.meta.dirname, "..", file), "utf8");
    expect(source).toMatch(uses);
    // No author label is the raw actor id or the old "human:<id>" / "agent:<id>" badge.
    expect(source).not.toMatch(/authorLabel/);
    expect(source).not.toMatch(/:\s*d\.actorId,/);
  });
});
