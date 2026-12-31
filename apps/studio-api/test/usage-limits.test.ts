import { runInDurableObject } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "../src/blueprint-do.ts";
import { app as studioApp, ensureStudioD1Schema } from "../src/index.ts";
import { studioLimits } from "../src/usage-limits.ts";

// Story 16.7, part B: usage limits. Without PX_STUDIO_LIMITS nothing is counted; with it, each limit holds on every way in,
// also for requests at the same moment, and nobody loses what they have.

const db = (workerEnv as unknown as { STUDIO_DB: D1Like }).STUDIO_DB;
const OFF = {
  ...(workerEnv as unknown as StudioApiEnv),
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
} as StudioApiEnv;
const NONE = {
  organizationsPerPerson: "none",
  projectsPerPerson: "none",
  projectsPerOrganization: "none",
  sandboxesPerPerson: "none",
  sandboxesPerOrganization: "none",
  sandboxDeploysPerPersonPerDay: "none",
  sandboxDeploysPerOrganizationPerDay: "none",
  newSandboxesPerDay: "none",
  agentTokensPerOrganization: "none",
  invitationsPerPersonPerDay: "none",
  invitationsPerOrganizationPerDay: "none",
};
/** Only these limits, so a test sees the one it is about. */
const only = (limits: Record<string, number>, more: Partial<StudioApiEnv> = {}): StudioApiEnv => ({
  ...OFF,
  PX_STUDIO_LIMITS: JSON.stringify({ ...NONE, ...limits }),
  ...more,
});

let n = 0;
const name = (label: string) => `ul-${label}-${++n}-${crypto.randomUUID().slice(0, 6)}`;
type Answer = { status: number; json: any };

async function send(env: StudioApiEnv, token: string, method: string, path: string, body?: unknown): Promise<Answer> {
  const headers = { authorization: `Bearer ${token}`, "cf-connecting-ip": `203.0.113.${n % 250}`, "content-type": "application/json" };
  const res = await studioApp.fetch(
    new Request(`https://studio.example.com${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }),
    env,
  );
  const text = await res.text();
  return { status: res.status, json: /^[[{]/.test(text) ? JSON.parse(text) : text };
}

class Person {
  id: string;
  token: string;
  email: string;
  env: StudioApiEnv = OFF;
  constructor(id: string, token: string, email: string) {
    [this.id, this.token, this.email] = [id, token, email];
  }
  post = (path: string, body: unknown = {}) => send(this.env, this.token, "POST", path, body);
  del = (path: string, body?: unknown) => send(this.env, this.token, "DELETE", path, body);
  async org(env = OFF): Promise<string> {
    const made = await send(env, this.token, "POST", "/api/orgs", { name: name("org") });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    return made.json.id;
  }
  project = (org: string, slug = name("p"), more = {}) => this.post(`/api/orgs/${org}/projects`, { project: slug, ...more });
  deploy = (project: string, body = {}) => this.post(`/api/projects/${project}/sandbox/deploy`, body);
  async made(org: string): Promise<string> {
    const made = await this.project(org);
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    return made.json.project;
  }
}
async function person(env = OFF): Promise<Person> {
  const email = `${name("person")}@example.com`;
  const res = await send(OFF, "", "POST", "/api/auth/signup", { email, password: "OwnerPassword123!", displayName: "Someone" });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const made = new Person(res.json.user.id, res.json.token, email);
  made.env = env;
  return made;
}
async function join(org: string, who: Person, role = "builder") {
  await db
    .prepare("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
    .bind(org, who.id, role, new Date().toISOString())
    .run();
}
const refused = (answer: Answer, limit: string, status: number) => {
  expect(answer.status, JSON.stringify(answer.json)).toBe(status);
  expect(answer.json.error).toMatchObject({ code: "USAGE_LIMIT_REACHED", limit });
  return answer.json.error.message as string;
};
const split = (answers: Answer[], ok: number) => [
  answers.filter((a) => a.status === ok).length,
  answers.filter((a) => a.json?.error?.code === "USAGE_LIMIT_REACHED").length,
];
const count = async (sql: string, ...binds: unknown[]) =>
  (await db
    .prepare(sql)
    .bind(...binds)
    .first<{ n: number }>())!.n;

await ensureStudioD1Schema(db);
beforeEach(async () => void (await db.prepare("DELETE FROM studio_limit_uses").run()));
afterEach(() => void vi.restoreAllMocks());

describe("the setting", () => {
  const read = (value: unknown) => studioLimits({ PX_STUDIO_LIMITS: value });
  it("is off when unset, empty or off", () => {
    for (const value of [undefined, null, "", "  ", "off", "OFF", "false", "0", false]) expect(read(value)).toBeNull();
  });
  it("uses the suggested numbers for on, and changes only the ones it names", () => {
    const on = read("on")!;
    expect(on.problems).toEqual([]);
    expect(Object.values(on.numbers).every((v) => Number.isSafeInteger(v) && v > 0)).toBe(true);
    for (const value of ['{"projectsPerPerson": 0, "sandboxesPerPerson": "none"}', { projectsPerPerson: 0, sandboxesPerPerson: "none" }]) {
      expect(read(value)).toEqual({ problems: [], numbers: { ...on.numbers, projectsPerPerson: 0, sandboxesPerPerson: Infinity } });
    }
  });
  it("never switches a limit off by mistake, and says what is wrong", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { numbers } = read("on")!;
    for (const value of [
      "onn",
      "null",
      '{"projectsPerPerson": 3',
      "[]",
      "7",
      7,
      '{"projectPerPerson": 1}',
      '{"projectsPerPerson": "3"}',
      '{"projectsPerPerson": -1}',
      '{"projectsPerPerson": null}',
      '{"projectsPerPerson": 2.5}',
      '{"projectsPerPerson": "None"}',
      '{"toString": 1}',
    ]) {
      const got = read(value)!;
      expect(got.numbers, String(value)).toEqual(numbers);
      expect(got.problems, String(value)).toHaveLength(1);
    }
    expect(logged).toHaveBeenCalled();
  });
});

describe("without the setting", () => {
  it("counts nothing and refuses nothing: no statement about limits is sent", async () => {
    const seen: string[] = [];
    const watched = new Proxy(db as object, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "prepare" && String(args[0]).includes("studio_limit_uses") && !String(args[0]).startsWith("CREATE")) seen.push(String(args[0]));
          return value.apply(target, args) as unknown;
        };
      },
    }) as unknown as D1Like;
    const who = await person({ ...OFF, STUDIO_DB: watched });
    const org = await who.org(who.env);
    for (let i = 0; i < 4; i++) await who.org(who.env);
    const projects = await Promise.all(Array.from({ length: 12 }, () => who.made(org)));
    for (const project of projects.slice(0, 3)) expect((await who.deploy(project)).status).toBe(200);
    for (let i = 0; i < 11; i++) {
      expect((await who.post(`/api/orgs/${org}/mcp-tokens`, { projectId: projects[0] })).status).toBe(201);
      expect((await who.post(`/api/orgs/${org}/members`, { email: `${name("x")}@example.com`, role: "viewer" })).status).toBe(202);
    }
    expect(seen).toEqual([]);
    expect(await count("SELECT COUNT(*) AS n FROM studio_limit_uses")).toBe(0);
  });
});

describe("organizations", () => {
  it("allows so many for each person, one place for one of two requests, and room again after a delete", async () => {
    const who = await person(only({ organizationsPerPerson: 2 }));
    const first = await who.org(who.env);
    const both = await Promise.all([1, 2, 3].map(() => who.post("/api/orgs", { name: name("org") })));
    expect(split(both, 201)).toEqual([1, 2]);
    const message = refused(await who.post("/api/orgs", { name: "More" }), "organizationsPerPerson", 403);
    expect(message).toBe(
      "You have 2 organizations, and this Studio allows 2 for each person. Delete one you no longer need, then try again. Your personal organization does not count.",
    );
    expect(await count("SELECT COUNT(*) AS n FROM studio_org_members WHERE user_id = ? AND org_id NOT LIKE 'org_personal%'", who.id)).toBe(2);
    expect((await who.del(`/api/orgs/${first}`)).status).toBe(200);
    await who.org(who.env);
  });

  it("counts those made before the limits, and keeps counting one the person handed over", async () => {
    const [who, friend] = [await person(), await person()];
    const old = await who.org();
    who.env = only({ organizationsPerPerson: 2 });
    const handed = await who.org(who.env);
    refused(await who.post("/api/orgs", { name: "More" }), "organizationsPerPerson", 403);
    await join(handed, friend, "owner");
    expect((await who.del(`/api/orgs/${handed}/members/${who.id}`)).status).toBe(200);
    refused(await who.post("/api/orgs", { name: "More" }), "organizationsPerPerson", 403);
    // It was not made by the friend, who keeps their own places.
    friend.env = only({ organizationsPerPerson: 1 });
    await friend.org(friend.env);
    expect(old).toBeTruthy();
  });

  it("leaves the empty personal organization alone when it refuses", async () => {
    const who = await person(only({ organizationsPerPerson: 0 }));
    await send(who.env, who.token, "GET", "/api/orgs");
    expect(refused(await who.post("/api/orgs", { name: "More" }), "organizationsPerPerson", 403)).toMatch(
      /^This Studio allows no organizations for each person for now/,
    );
    expect(await count("SELECT COUNT(*) AS n FROM studio_org_members WHERE user_id = ?", who.id)).toBe(1);
  });
});

describe("projects", () => {
  it("one organization: its last place goes to one of several people, and everyone keeps what they have", async () => {
    const [a, b] = [await person(), await person()];
    const org = await a.org();
    await join(org, b);
    a.env = b.env = only({ projectsPerOrganization: 2 });
    const kept = await a.made(org);
    const made = await Promise.all([a.project(org), b.project(org), a.project(org, name("t"), { templateId: "invoice-intake" }), b.project(org)]);
    expect(split(made, 201)[0]).toBe(1);
    refused(await b.project(org), "projectsPerOrganization", 403);
    expect(await count("SELECT COUNT(*) AS n FROM projects WHERE org_id = ?", org)).toBe(2);
    // Over a limit that was lowered: what is there still works, also setting it up again.
    a.env = b.env = only({ projectsPerOrganization: 1 });
    expect((await a.project(org, kept)).status).toBe(201);
    expect(refused(await a.project(org), "projectsPerOrganization", 403)).toContain(
      "This organization has 2 projects, and this Studio allows 1 for each organization.",
    );
    a.env = only({ projectsPerOrganization: 2 });
    expect((await a.del(`/api/projects/${kept}`, { confirmProject: kept })).status).toBe(200);
    await a.made(org);
  });

  it("one person: across organizations, by who made it", async () => {
    const [a, b] = [await person(), await person()];
    const [one, two] = [await a.org(), await a.org()];
    await join(two, b);
    a.env = b.env = only({ projectsPerPerson: 2 });
    await a.made(one);
    await b.made(two);
    expect(split(await Promise.all([a.project(one), a.project(two), a.project(one)]), 201)).toEqual([1, 2]);
    await b.made(two);
    refused(await b.project(two), "projectsPerPerson", 403);
  });

  it("every other way to a first project: /api/projects, a secret, a connection, a connection request", async () => {
    const who = await person();
    const org = await who.org();
    who.env = only({ projectsPerOrganization: 1 });
    await who.made(org);
    const more = `orgId=${org}`;
    const at = (path: string) => `/api/projects/${name("w")}/${path}?${more}`;
    refused(await who.post(`/api/projects?${more}`, { project: name("w") }), "projectsPerOrganization", 403);
    const headers = { orgId: org };
    refused(await who.post(at("secrets"), { ...headers, ref: "sec_x", label: "X", appOrBrick: "slack", value: "abc-123456" }), "projectsPerOrganization", 403);
    refused(
      await who.post(at("connections"), { ...headers, ref: "sec_y", app: "slack", authType: "api-key", value: "abc-123456" }),
      "projectsPerOrganization",
      403,
    );
    refused(await who.post(at("connections/requests"), { ...headers, app: "slack", reason: "to post" }), "projectsPerOrganization", 403);
    expect(await count("SELECT COUNT(*) AS n FROM projects WHERE org_id = ?", org)).toBe(1);
  });

  it("the first write through ops, a proposal or an import: the project's own object asks too", async () => {
    const who = await person();
    const org = await who.org();
    const made = await who.made(org);
    const ns = (OFF as unknown as { BLUEPRINT_DO: DurableObjectNamespace }).BLUEPRINT_DO;
    const first = async (route: string, body: object, limits: Record<string, number>) => {
      const project = name("do");
      const stub = ns.get(ns.idFromName(project));
      await runInDurableObject(stub, (object) => {
        const held = object as unknown as { env: StudioApiEnv };
        held.env = { ...held.env, PX_STUDIO_LIMITS: only(limits).PX_STUDIO_LIMITS };
      });
      const author = { type: "agent", id: "mcp_x", onBehalfOf: who.id };
      const res = await stub.fetch(`http://blueprint-do/${route}`, {
        method: "POST",
        body: JSON.stringify({ project, orgId: org, callerRole: "owner", create: true, author, ...body }),
      });
      return { status: res.status, json: await res.json() } as Answer;
    };
    const ops = { ops: [{ opId: "a", type: "enable_brick", brickId: "multi-workspace", config: {} }] };
    const bundle = (await send(OFF, who.token, "GET", `/api/projects/${made}/export`)).json;
    for (const [route, body] of [
      ["ops", ops],
      ["proposals", ops],
      ["import", { bundle }],
    ] as const) {
      refused(await first(route, body, { projectsPerOrganization: 1 }), "projectsPerOrganization", 403);
      const allowed = await first(route, body, { projectsPerOrganization: 100 });
      expect(allowed.status, `${route}: ${JSON.stringify(allowed.json)}`).toBeLessThan(300);
    }
    await db.prepare("DELETE FROM studio_limit_uses").run();
    // The person behind an agent is the one who counts.
    const allowed = await first("ops", ops, { projectsPerPerson: 1 });
    expect(allowed.status, JSON.stringify(allowed.json)).toBe(200);
    refused(await first("ops", ops, { projectsPerPerson: 1 }), "projectsPerPerson", 403);
  });
});

describe("sandboxes", () => {
  async function world(limits: Record<string, number>, projects: number) {
    const who = await person();
    const org = await who.org();
    const made = [];
    for (let i = 0; i < projects; i++) made.push(await who.made(org));
    who.env = only(limits);
    return { who, org, projects: made };
  }

  /** The end of a sandbox, or of a project's sandboxes, has come. */
  const ended = (id: string) =>
    db
      .prepare("UPDATE studio_sandboxes SET expires_at = ?2 WHERE sandbox_id = ?1 OR project_id = ?1")
      .bind(id, new Date(Date.now() - 1000).toISOString())
      .run();

  it.each(["sandboxesPerPerson", "sandboxesPerOrganization"])(
    "%s: one of several first deploys gets the last place; a running one can be deployed again",
    async (limit) => {
      const { who, org, projects } = await world({ [limit]: 2 }, 4);
      expect((await who.deploy(projects[0]!)).status).toBe(200);
      const answers = await Promise.all(projects.slice(1).map((p) => who.deploy(p)));
      expect(split(answers, 200)).toEqual([1, 2]);
      expect((await who.deploy(projects[0]!)).status).toBe(200);
      // A second sandbox of a project that has one, under a name of its own, is one more.
      refused(await who.deploy(projects[0]!, { sandboxId: name("own") }), limit, 403);
      expect(await count("SELECT COUNT(*) AS n FROM studio_sandboxes WHERE org_id = ? AND status = 'active'", org)).toBe(2);
      // One that ended makes room.
      await db
        .prepare("UPDATE studio_sandboxes SET expires_at = ? WHERE project_id = ?")
        .bind(new Date(Date.now() - 1000).toISOString(), projects[0])
        .run();
      const waiting = projects.slice(1).find((_, i) => answers[i]!.status !== 200)!;
      expect((await who.deploy(waiting)).status).toBe(200);
      // And has to find a place itself when it comes back.
      refused(await who.deploy(projects[0]!), limit, 403);
    },
  );

  it("one sandbox id for several projects at once makes one sandbox, and a stranger's try does not free the place of its owner", async () => {
    const { who, projects } = await world({ sandboxesPerPerson: 2 }, 3);
    const sandboxId = name("same");
    const answers = await Promise.all(projects.map((p) => who.deploy(p, { sandboxId })));
    expect(answers.map((a) => a.status).toSorted()).toEqual([200, 409, 409]);
    expect(answers.filter((a) => a.json?.error?.code === "SANDBOX_ID_IN_USE")).toHaveLength(2);
    who.env = only({ sandboxesPerPerson: 1 });
    const other = projects[answers.findIndex((a) => a.status === 409)]!;
    refused(await who.deploy(other), "sandboxesPerPerson", 403);
    const stranger = await world({ sandboxesPerPerson: 1 }, 1);
    expect((await stranger.who.deploy(stranger.projects[0]!, { sandboxId })).json.error.code).toBe("SANDBOX_ID_IN_USE");
    refused(await who.deploy(other), "sandboxesPerPerson", 403);
  });

  it("a deploy that died does not stand in the way of its own next try, and still holds its place against others", async () => {
    const { who, org, projects } = await world({ sandboxesPerPerson: 1 }, 3);
    expect((await who.deploy(projects[0]!)).status).toBe(200);
    await db.prepare("DELETE FROM studio_sandboxes WHERE project_id = ?").bind(projects[0]).run();
    const started = new Date(Date.now() - 180_000).toISOString();
    await db.prepare("UPDATE sandbox_deploys SET status = 'running', started_at = ? WHERE project_id = ?").bind(started, projects[0]).run();
    refused(await who.deploy(projects[1]!), "sandboxesPerPerson", 403);
    // Somebody else has to find a place of their own for it.
    const colleague = await person();
    await join(org, colleague);
    colleague.env = who.env;
    expect((await colleague.deploy(projects[2]!)).status).toBe(200);
    refused(await colleague.deploy(projects[0]!), "sandboxesPerPerson", 403);
    expect((await who.deploy(projects[0]!)).status).toBe(200);
  });

  it("keeps each sandbox of a project in its own namespace, and one from before the limits counts until its end too", async () => {
    const { who, projects } = await world({}, 1);
    who.env = OFF;
    expect((await who.deploy(projects[0]!, { sandboxId: `${projects[0]}-x` })).status).toBe(200);
    who.env = only({});
    expect((await who.deploy(projects[0]!, { sandboxId: `${projects[0]}-y`, dispatchNamespace: "px-other" })).status).toBe(200);
    const again = await who.deploy(projects[0]!, { sandboxId: `${projects[0]}-x` });
    expect(again.json.dispatchNamespace).toBe("px-sandboxes");
    who.env = only({ sandboxesPerOrganization: 2, newSandboxesPerDay: 0 });
    expect((await who.deploy(projects[0]!, { sandboxId: `${projects[0]}-x` })).status).toBe(200);
    await ended(`${projects[0]}-x`);
    who.env = only({ newSandboxesPerDay: 0 });
    refused(await who.deploy(projects[0]!, { sandboxId: `${projects[0]}-x` }), "newSandboxesPerDay", 429);
  });

  it("a sandbox somebody keeps deploying to stays the same one; after its end it is a new one, and so is one in another namespace", async () => {
    const { who, projects } = await world({ newSandboxesPerDay: 2, sandboxesPerPerson: 1 }, 2);
    const newOnes = () => count("SELECT COUNT(*) AS n FROM studio_limit_uses WHERE kind = 'new_sandbox'");
    expect((await who.deploy(projects[0]!)).status).toBe(200);
    // First made more than a week ago: its end is what counts, and the last deploy moved that.
    await db
      .prepare("UPDATE studio_limit_uses SET at = ? WHERE kind = 'sandbox'")
      .bind(new Date(Date.now() - 8 * 86_400_000).toISOString())
      .run();
    expect((await who.deploy(projects[0]!)).status).toBe(200);
    expect(await newOnes()).toBe(1);
    refused(await who.deploy(projects[1]!), "sandboxesPerPerson", 403);
    await ended(projects[0]!);
    // A try that never starts changes nothing about that.
    expect((await who.deploy(projects[0]!, { secrets: { STRIPE_SECRET_KEY: "sk_live_0123456789abcdef" } })).status).toBe(403);
    expect(await newOnes()).toBe(1);
    expect((await who.deploy(projects[0]!)).status).toBe(200);
    expect(await newOnes()).toBe(2);
    expect((await who.deploy(projects[0]!)).status).toBe(200);
    who.env = only({ newSandboxesPerDay: 2 });
    refused(await who.deploy(projects[0]!, { dispatchNamespace: "px-other" }), "newSandboxesPerDay", 429);
    // Such a try, given back before it started, does not free the place of the sandbox that runs.
    who.env = only({ sandboxesPerPerson: 1 });
    const again = { dispatchNamespace: "px-other", secrets: { STRIPE_SECRET_KEY: "sk_live_0123456789abcdef" } };
    expect((await who.deploy(projects[0]!, again)).json.error.code).toBe("SANDBOX_LIVE_PAYMENTS_BLOCKED");
    refused(await who.deploy(projects[1]!), "sandboxesPerPerson", 403);
  });

  it("deploys a day: counted for the person and the organization, not given back by deleting, and again tomorrow", async () => {
    const { who, org, projects } = await world({ sandboxDeploysPerPersonPerDay: 2 }, 2);
    expect((await who.deploy(projects[0]!)).status).toBe(200);
    expect((await who.del(`/api/projects/${projects[0]}`, { confirmProject: projects[0] })).status).toBe(200);
    expect((await who.project(org, projects[0]!)).status).toBe(201);
    expect((await who.deploy(projects[0]!)).status).toBe(200);
    const message = refused(await who.deploy(projects[1]!), "sandboxDeploysPerPersonPerDay", 429);
    expect(message).toBe(
      "You have used 2 sandbox deploys today, and this Studio allows 2 a day for each person. What is running keeps running. The count starts again at 00:00 UTC.",
    );
    who.env = only({ sandboxDeploysPerOrganizationPerDay: 2 });
    refused(await who.deploy(projects[1]!), "sandboxDeploysPerOrganizationPerDay", 429);
    await db
      .prepare("UPDATE studio_limit_uses SET at = ? WHERE kind = 'sandbox_deploy'")
      .bind(new Date(Date.now() - 86_400_000).toISOString())
      .run();
    expect((await who.deploy(projects[1]!)).status).toBe(200);
  });

  it("deploys at the same moment cannot pass the day's number, and one that never starts is not counted", async () => {
    const { who, projects } = await world({ sandboxDeploysPerPersonPerDay: 2 }, 4);
    expect((await who.deploy(projects[0]!, { secrets: { STRIPE_SECRET_KEY: "sk_live_0123456789abcdef" } })).status).toBe(403);
    expect(split(await Promise.all(projects.map((p) => who.deploy(p))), 200)).toEqual([2, 2]);
  });

  it("the whole Studio: so many new sandboxes a day for everyone, while running ones still take deploys", async () => {
    const [a, b] = [await world({ newSandboxesPerDay: 2 }, 2), await world({ newSandboxesPerDay: 2 }, 2)];
    const answers = await Promise.all([...a.projects.map((p) => a.who.deploy(p)), ...b.projects.map((p) => b.who.deploy(p))]);
    expect(split(answers, 200)).toEqual([2, 2]);
    const all = [...a.projects.map((p) => [a.who, p] as const), ...b.projects.map((p) => [b.who, p] as const)];
    const [running, stopped] = [all[answers.findIndex((x) => x.status === 200)]!, all[answers.findIndex((x) => x.status !== 200)]!];
    expect((await running[0].deploy(running[1])).status).toBe(200);
    expect(refused(await stopped[0].deploy(stopped[1]), "newSandboxesPerDay", 429)).toMatch(/^This Studio has used 2 new sandboxes today/);
  });

  it("an agent's deploy is counted for the person it acts for, and refused before anyone is asked to approve it", async () => {
    const { who, org, projects } = await world({ sandboxDeploysPerPersonPerDay: 1 }, 1);
    const made = await who.post(`/api/orgs/${org}/mcp-tokens`, { projectId: projects[0], scopes: ["read", "edit", "deploy"] });
    const agent = made.json.token as string;
    const ask = () => send(who.env, agent, "POST", `/api/projects/${projects[0]}/sandbox/deploy`, {});
    // Asking for the approval is no deploy.
    for (let i = 0; i < 2; i++) expect((await ask()).json?.error?.code).not.toBe("USAGE_LIMIT_REACHED");
    expect((await who.deploy(projects[0]!)).status).toBe(200);
    refused(await ask(), "sandboxDeploysPerPersonPerDay", 429);
  });
});

describe("agent tokens and invitations", () => {
  it("tokens: so many active ones for each organization; a revoked one makes room", async () => {
    const who = await person();
    const org = await who.org();
    const projectId = await who.made(org);
    who.env = only({ agentTokensPerOrganization: 2 });
    const make = () => who.post(`/api/orgs/${org}/mcp-tokens`, { projectId });
    const answers = await Promise.all([make(), make(), make(), make()]);
    expect(split(answers, 201)).toEqual([2, 2]);
    refused(await make(), "agentTokensPerOrganization", 403);
    const id = answers.find((a) => a.status === 201)!.json.id;
    expect((await who.del(`/api/orgs/${org}/mcp-tokens/${id}`)).status).toBe(200);
    expect((await make()).status).toBe(201);
  });

  it("invitations: so many a day; withdrawing gives none back, and asking the same address again takes none", async () => {
    const who = await person();
    const [org, other] = [await who.org(), await who.org()];
    who.env = only({ invitationsPerPersonPerDay: 2 });
    const invite = (email = `${name("guest")}@example.com`, to = org) => who.post(`/api/orgs/${to}/members`, { email, role: "viewer" });
    const answers = await Promise.all([invite(), invite(undefined, other), invite(), invite()]);
    expect(split(answers, 202)).toEqual([2, 2]);
    const sent = answers.find((a) => a.status === 202)!.json.invite;
    const to = (await db.prepare("SELECT org_id FROM studio_org_invites WHERE id = ?").bind(sent.id).first<{ org_id: string }>())!.org_id;
    expect((await invite(sent.email, to)).status).toBe(202);
    expect((await who.del(`/api/orgs/${to}/invites/${sent.id}`)).status).toBe(200);
    refused(await invite(), "invitationsPerPersonPerDay", 429);
    who.env = only({ invitationsPerOrganizationPerDay: 1 });
    refused(await invite(undefined, to), "invitationsPerOrganizationPerDay", 429);
  });
});

describe("for operators", () => {
  it("shows each limit with who uses most of it, what is wrong with the setting, and forgets what is gone", async () => {
    // The list names the 20 who use most. The people of the tests above use as much, so which 20 it names would be chance.
    // An owner and a project of before count without a row of their own in studio_limit_uses.
    for (const table of ["studio_limit_uses", "studio_org_members", "projects"]) await db.prepare(`DELETE FROM ${table}`).run();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const who = await person({ ...OFF, PX_STUDIO_LIMITS: '{"projectsPerOrganization": 7, "projectPerPerson": 1}' });
    who.env.PX_PLATFORM_OPERATORS = who.id;
    const org = await who.org(who.env);
    const [kept, gone] = [await who.made(org), await who.made(org)];
    expect((await who.deploy(kept)).status).toBe(200);
    await who.del(`/api/projects/${gone}`, { confirmProject: gone });
    const { usage } = (await send(who.env, who.token, "GET", "/api/admin/sign-up")).json;
    expect(usage.problems).toEqual(['There is no limit called "projectPerPerson".']);
    const of = (limit: string) => usage.limits.find((l: { name: string }) => l.name === limit);
    expect(of("projectsPerOrganization")).toMatchObject({ per: "organization", max: 7 });
    expect(of("projectsPerOrganization").most).toContainEqual({ who: org, used: 1 });
    for (const limit of ["organizationsPerPerson", "projectsPerPerson", "sandboxesPerPerson", "sandboxDeploysPerPersonPerDay"]) {
      expect(of(limit).most, limit).toContainEqual({ who: who.id, used: 1 });
    }
    expect(of("newSandboxesPerDay").most).toEqual([{ who: "studio", used: 1 }]);
    expect(await count("SELECT COUNT(*) AS n FROM studio_limit_uses WHERE ref = ?", gone)).toBe(0);
    expect((await send({ ...who.env, PX_STUDIO_LIMITS: undefined }, who.token, "GET", "/api/admin/sign-up")).json.usage).toBeNull();
  });
});
