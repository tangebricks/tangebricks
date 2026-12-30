// Story 7.10 (AD-13, AD-10): the role helper and the copy module. Every role against every action; an unloaded role;
// a known and an unknown API error; readiness copy with its fix action.
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { describeError, errorCopy, errorText, GENERIC_ERROR, GENERIC_ERROR_PLAIN } from "../src/copy/errors.ts";
import { readinessCopy, subjectFromPath, subjectOfNeed } from "../src/copy/readiness.ts";
import {
  activeRoleOf,
  can,
  NO_ORGANIZATION,
  NOT_A_MEMBER,
  PERMISSIONS,
  ROLE_NOT_LOADED,
  STUDIO_ACTIONS,
  STUDIO_ROLES,
  useCan,
} from "../src/data/permissions.ts";
import { useStudioStore } from "../src/store.ts";
import type { StudioOrgRole } from "../src/types.ts";

// The expected matrix, written out separately from PERMISSIONS so a slip in either shows.
const OWNER_ADMIN_ACTIONS = new Set(["manage_members", "manage_agents", "delete_project"]);
const OWNER_ACTIONS = new Set(["repair_environments"]);
const BUILDER_ACTIONS = new Set(STUDIO_ACTIONS.filter((a) => !OWNER_ADMIN_ACTIONS.has(a) && !OWNER_ACTIONS.has(a)));
function expected(role: StudioOrgRole, action: (typeof STUDIO_ACTIONS)[number]): boolean {
  if (role === "viewer") return false;
  if (OWNER_ACTIONS.has(action)) return role === "owner";
  if (OWNER_ADMIN_ACTIONS.has(action)) return role === "owner" || role === "admin";
  return BUILDER_ACTIONS.has(action);
}

const ROLE_WORD: Record<StudioOrgRole, string> = { owner: "Owners", admin: "Admins", builder: "Builders", viewer: "Viewers" };

describe("Story 7.10: can(action, role)", () => {
  for (const role of STUDIO_ROLES) {
    for (const action of STUDIO_ACTIONS) {
      test(`${role} × ${action}`, () => {
        const result = can(action, role);
        expect(result.allowed).toBe(expected(role, action));
        if (result.allowed) {
          expect(result.reason).toBeNull();
        } else {
          // A denial names the role and who to ask, as a plain sentence.
          expect(result.reason).toMatch(new RegExp(`^${ROLE_WORD[role]} can't .+\\. Ask an .+\\.$`));
          for (const allowedRole of PERMISSIONS[action]) expect(result.reason).toContain(allowedRole);
        }
      });
    }
  }

  test("the viewer's deploy reason reads as the plan says", () => {
    expect(can("deploy", "viewer").reason).toBe("Viewers can't deploy. Ask an owner, admin or builder.");
    expect(can("manage_members", "builder").reason).toBe("Builders can't manage members. Ask an owner or admin.");
    expect(can("manage_agents", "builder").reason).toBe("Builders can't manage agents. Ask an owner or admin.");
  });

  test("an unknown or absent role may do nothing until it loads", () => {
    for (const action of STUDIO_ACTIONS) {
      expect(can(action, undefined)).toEqual({ allowed: false, reason: ROLE_NOT_LOADED });
      expect(can(action, null)).toEqual({ allowed: false, reason: ROLE_NOT_LOADED });
      expect(can(action, "editor" as StudioOrgRole)).toEqual({ allowed: false, reason: ROLE_NOT_LOADED });
    }
    expect(ROLE_NOT_LOADED).toBe("Your role in this organization hasn't loaded yet.");
  });

  test("a user with no organization, or outside the selected one, is told so instead of waiting", () => {
    const user = { id: "u1", email: "u@example.com", name: "U" };
    const org = { id: "o1", slug: "o1", name: "One", role: "builder" as const };
    expect(activeRoleOf({ user: null, orgs: [], activeOrgId: null })).toBe("loading");
    expect(activeRoleOf({ user, orgs: [], activeOrgId: null })).toBe("no-org");
    expect(activeRoleOf({ user, orgs: [org], activeOrgId: "o9" })).toBe("not-member");
    expect(activeRoleOf({ user, orgs: [org], activeOrgId: "o1" })).toBe("builder");
    expect(can("deploy", "no-org")).toEqual({ allowed: false, reason: NO_ORGANIZATION });
    expect(can("deploy", "not-member")).toEqual({ allowed: false, reason: NOT_A_MEMBER });
    expect(can("deploy", "loading")).toEqual({ allowed: false, reason: ROLE_NOT_LOADED });
    expect(NO_ORGANIZATION).toBe("Join or create an organization first.");
    expect(NOT_A_MEMBER).toBe("You're not a member of this organization.");
  });
});

describe("Story 7.10: useCan reads the active org's role", () => {
  afterEach(() => act(() => useStudioStore.setState({ user: null, orgs: [], activeOrgId: null })));

  test("follows the active org and its role", () => {
    const { result } = renderHook(() => useCan("deploy"));
    expect(result.current).toEqual({ allowed: false, reason: ROLE_NOT_LOADED });
    act(() =>
      useStudioStore.setState({
        orgs: [
          { id: "o1", slug: "o1", name: "One", role: "builder" },
          { id: "o2", slug: "o2", name: "Two", role: "viewer" },
        ],
        activeOrgId: "o1",
      }),
    );
    expect(result.current.allowed).toBe(true);
    act(() => useStudioStore.setState({ activeOrgId: "o2" }));
    expect(result.current).toEqual({ allowed: false, reason: "Viewers can't deploy. Ask an owner, admin or builder." });
  });

  test("a signed-in user with no organization is told to join one", () => {
    const { result } = renderHook(() => useCan("create_project"));
    act(() => useStudioStore.setState({ user: { id: "u1", email: "u@example.com", name: "U" }, orgs: [], activeOrgId: null }));
    expect(result.current).toEqual({ allowed: false, reason: NO_ORGANIZATION });
  });
});

describe("Story 7.10: API error copy", () => {
  test("a known code gets its sentence and fix", () => {
    const copy = errorCopy("FORBIDDEN_ROLE");
    expect(copy.known).toBe(true);
    expect(copy.sentence).toBe("Your role can't make this change.");
    expect(errorText("IMPORT_SPEC_TOO_LARGE")).toBe("The spec is larger than 2 MiB. Trim it to the operations you need and upload that.");
  });

  test("an unknown code gets the generic sentence, keeping the code and the server's message for Details", () => {
    const copy = errorCopy("SOMETHING_NEW_42");
    expect(copy).toMatchObject({ ...GENERIC_ERROR, known: false, code: "SOMETHING_NEW_42" });
    expect(describeError({ error: { code: "SOMETHING_NEW_42", message: "boom" } })).toEqual({
      text: errorText("SOMETHING_NEW_42", { withDetails: true }),
      serverMessage: "boom",
      details: "SOMETHING_NEW_42: boom",
    });
    const thrown = Object.assign(new Error("Caller lacks mutate permission"), { code: "FORBIDDEN_ROLE" });
    expect(describeError(thrown)).toEqual({
      text: errorText("FORBIDDEN_ROLE", { withDetails: true }),
      serverMessage: "Caller lacks mutate permission",
      details: "FORBIDDEN_ROLE: Caller lacks mutate permission",
    });
  });

  test("where there is no Details, the unknown-code fallback does not mention it", () => {
    expect(errorText("SOMETHING_NEW_42")).toBe(`${GENERIC_ERROR_PLAIN.sentence} ${GENERIC_ERROR_PLAIN.fix}`);
    expect(errorText("SOMETHING_NEW_42")).not.toMatch(/Details/);
    expect(errorText("SOMETHING_NEW_42", { withDetails: true })).toMatch(/Details/);
  });

  test("an error with no code keeps the client's own sentence", () => {
    expect(describeError(new Error("Name is required."))).toEqual({ text: "Name is required.", serverMessage: null, details: null });
  });
});

describe("Story 7.10: readiness copy", () => {
  test("a missing secret reads as a sentence with the fix that jumps to the field", () => {
    const need = {
      code: "UNBOUND_BRICK_SECRET",
      path: "bricks.checkout-gateway.secrets.STRIPE_SECRET_KEY",
      message: 'brick "checkout-gateway" requires secret',
    };
    const copy = readinessCopy(need.code, subjectOfNeed(need));
    expect(copy.sentence).toBe("The checkout-gateway brick needs the secret STRIPE_SECRET_KEY.");
    expect(copy.fix).toBe("Open the brick to add the key in its settings.");
    expect(copy.action).toBe("Open the brick");
  });

  test("a step's missing secret or connection says to open the step, the action it jumps with", () => {
    const secret = readinessCopy("UNBOUND_NODE_SECRET", { workflow: "wf_1", step: "n_2", secret: "API_KEY" });
    expect(secret.action).toBe("Open the step");
    expect(secret.fix).toBe("Open the step to pick a saved secret or add one.");
    expect(readinessCopy("UNBOUND_CONNECTION", { workflow: "wf_1", step: "n_2" }).fix).toMatch(/^Open the step/);
  });

  test("sentences use the workflow's name and the step's label, and the id only when there is none", () => {
    const named = { workflows: [{ id: "wf_1", name: "Invoice intake", nodes: [{ id: "n_2", label: "Send email" }, { id: "n_3" }] }] };
    expect(subjectOfNeed({ path: "workflows.wf_1.nodes.n_2.data.to" }, named)).toMatchObject({ workflow: "Invoice intake", step: "Send email" });
    expect(subjectOfNeed({ path: "workflows.wf_1.nodes.n_3.data.to" }, named)).toMatchObject({ workflow: "Invoice intake", step: "n_3" });
    expect(subjectOfNeed({ path: "workflows.wf_9.nodes.n_1" }, named)).toMatchObject({ workflow: "wf_9", step: "n_1" });
  });

  test("a generated secret says Studio makes it", () => {
    const need = { code: "UNBOUND_BRICK_SECRET", path: "bricks.core-auth.secrets.JWT_SECRET", message: "Studio generates it on an approved preview deploy" };
    expect(readinessCopy(need.code, subjectOfNeed(need)).sentence).toContain("which Studio makes for you");
  });

  test("paths name the step and field", () => {
    expect(subjectFromPath("workflows.wf_1.nodes.n_2.data.amount")).toEqual({ workflow: "wf_1", step: "n_2", field: "amount" });
  });

  test("an unknown code gets a generic sentence and keeps the code", () => {
    const copy = readinessCopy("BRAND_NEW_NEED");
    expect(copy.known).toBe(false);
    expect(copy.code).toBe("BRAND_NEW_NEED");
    expect(copy.sentence).toBe("Something in the project needs attention.");
    expect(copy.fix).toMatch(/Details/);
    // A menu has no Details: its fallback does not send the reader to one.
    expect(readinessCopy("BRAND_NEW_NEED", {}, { withDetails: false }).fix).not.toMatch(/Details/);
  });
});
