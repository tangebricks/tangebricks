import type { Context, Hono } from "hono";
import { secondFactorOf } from "@tangebricks/sdk";
import { isLoopbackRedirect, matchesRedirect, readClient } from "./client.ts";
import type { OAuthClient } from "./client.ts";
import { base64url, mac, macMatches, oauthSecret, randomToken } from "./crypto.ts";
import { createGrant, endOwnGrant, judgeStanding, listWorkspacesOf, newGrantId, readStanding } from "./grants.ts";
import type { GrantScope } from "./grants.ts";
import { fromOwnPage, issuerOf, readForm, resourceOf, signedIn, singleValues } from "./http.ts";
import type { McpOAuthEnv, McpOAuthRouteOptions, SignedIn } from "./http.ts";
import { recordEnding } from "./endings.ts";
import { FORM_TTL_MS, firstAnswer } from "./limits.ts";
import { html, message, page } from "./page.ts";
import type { Markup } from "./page.ts";

const CONSENT_SIGN_IN_SECONDS = 600;
const PARAMETERS = ["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "resource"] as const;

interface AuthorizeRequest {
  client: OAuthClient;
  redirectUri: string;
  challenge: string;
  state: string | undefined;
  /** Whether the client asked to write; without it write access is not offered. */
  mayWrite: boolean;
  given: Record<string, string>;
}

/** Checks every parameter. A refusal is text for a page here: an automatic redirect would make the app an open redirect. */
async function readRequest(secret: string, request: Request, params: Record<string, string> | null): Promise<AuthorizeRequest | string> {
  if (!params) return "A parameter was sent twice.";
  const client = await readClient(secret, params.client_id);
  if (!client) return "This app does not know the client. Remove the connection in the client and add it again.";
  const redirectUri = params.redirect_uri;
  if (!redirectUri || !matchesRedirect(client.redirectUris, redirectUri)) return "The address to return to is not one the client registered.";
  if (params.response_type !== "code") return "Only response_type=code is supported.";
  if (params.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge ?? "")) return "The client must use PKCE with S256.";
  if (params.resource !== resourceOf(request)) return "The client asked for access to something other than this app's MCP address.";
  if ((params.state ?? "").length > 1024 || (params.scope ?? "").length > 500) return "A parameter is too long.";
  const given: Record<string, string> = {};
  for (const name of PARAMETERS) if (params[name] !== undefined) given[name] = params[name];
  return {
    client,
    redirectUri,
    challenge: params.code_challenge!,
    state: params.state,
    mayWrite: (params.scope ?? "").split(" ").includes("write"),
    given,
  };
}

/** One consent page: a random id, so that it can be answered once, and when it was made. */
interface Form {
  id: string;
  madeAt: number;
}

/** Ties the form to this session, this person and exactly these parameters. */
const formParts = (who: SignedIn, form: Form, given: Record<string, string>) => [
  who.sessionId,
  who.userId,
  form.id,
  form.madeAt,
  ...PARAMETERS.map((name) => given[name] ?? null),
];

/** Why this session may not hand out lasting access, or null: a proven email, and a sign-in (with second factor) of the last 10 minutes. */
async function stepUpRefusal(c: Context<McpOAuthEnv>, who: SignedIn): Promise<string | null> {
  if (!who.emailVerified) return "Your email address is not proven yet. Sign in once with an emailed code, then continue.";
  const at = who.signedInAt === undefined ? Number.NaN : new Date(who.signedInAt).getTime();
  const again = "Connecting an app needs a sign-in from the last 10 minutes. Sign out, sign in again, then continue.";
  if (!(Date.now() - at <= CONSENT_SIGN_IN_SECONDS * 1000)) return again;
  const factor = secondFactorOf(c, who.userId);
  if (!factor) return again;
  return (await factor.enabled()) && !(await factor.provenRecently()) ? again : null;
}

/** The page for a person who has to sign in (again) first: the app's own sign-in, then back to this same address. */
function signInFirst(c: Context, text: string, signInPath: string, given: Record<string, string>): Response {
  const back = `${new URL(c.req.url).pathname}?${new URLSearchParams(given)}`;
  return page(
    "Sign in first",
    html`<p>${text}</p>
      <p><a href="${signInPath}" target="_blank" rel="noopener">Open the app to sign in</a> (new tab)</p>
      <p><a href="${back}">Continue</a></p>`,
    403,
  );
}

function consentPage(
  who: SignedIn,
  asked: AuthorizeRequest,
  spaces: Array<{ id: string; name: string }>,
  form: Form & { seal: string },
  action: string,
): Response {
  const url = new URL(asked.redirectUri);
  const local = isLoopbackRedirect(asked.redirectUri);
  const hidden: Markup[] = Object.entries(asked.given).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}" />`);
  return page(
    "Connect an app to your account?",
    html`<dl>
        <dt>The app calls itself</dt>
        <dd><bdi>${asked.client.name}</bdi> <small>(not checked: any app can use any name)</small></dd>
        <dt>Access is sent to</dt>
        <dd><strong>${url.host}</strong>${local ? " (a program on this computer)" : ""}</dd>
        <dt>You are signed in as</dt>
        <dd>${who.email}</dd>
      </dl>
      <p class="note">
        Allow this only if you started it yourself just now${local ? ", in a program on this computer that you trust" : " and you know this address"}. The app
        can then act for you until you end the connection, for at most 90 days.
      </p>
      <form method="post" action="${action}">
        ${hidden}<input type="hidden" name="form" value="${form.id}" /><input type="hidden" name="made" value="${String(form.madeAt)}" />
        <input type="hidden" name="seal" value="${form.seal}" />
        <fieldset>
          <legend>Workspace</legend>
          ${spaces.map((s) => html`<label><input type="radio" name="workspace" value="${s.id}" required${spaces.length === 1 ? html` checked` : ""} /> ${s.name}</label>`)}
        </fieldset>
        <fieldset>
          <legend>What it may do</legend>
          <label><input type="radio" name="access" value="read" checked /> Read only</label>${
            asked.mayWrite ? html`<label><input type="radio" name="access" value="write" /> Read, and make changes as you (never as an owner)</label>` : ""
          }
        </fieldset>
        <button name="decision" value="deny">Do not connect</button><button name="decision" value="allow">Allow</button>
      </form>
      <p><a href="/api/mcp-oauth/connected">Your connected apps</a></p>`,
  );
}

/** Takes the person, and the code, to the client. The registered address stays as it was written; the answer is added to it.
 * The link appears after some seconds: used while the page is already leaving, it would send the code twice, and a code used
 * twice ends the connection. */
function returnPage(asked: AuthorizeRequest, code: string, issuer: string): Response {
  const answer = new URLSearchParams({ code, ...(asked.state === undefined ? {} : { state: asked.state }), iss: issuer });
  const target = `${asked.redirectUri}${asked.redirectUri.includes("?") ? "&" : "?"}${answer}`;
  return page(
    "Going back to the app",
    html`<p>You allowed <bdi>${asked.client.name}</bdi>. Taking you to <strong>${new URL(asked.redirectUri).host}</strong> to finish.</p>
      <p class="later"><a href="${target}" rel="noreferrer">Continue</a> if nothing happens.</p>`,
    200,
    target,
  );
}

export function registerConsentRoutes(router: Hono<McpOAuthEnv>, options: Required<McpOAuthRouteOptions>): void {
  const signInPath = options.signInPath;
  const unavailable = () => message("Not available", "Connecting apps is not set up here: MCP_OAUTH_SECRET is not set.", 503);
  const refused = (text: string, status = 400) => message("This app cannot be connected", text, status);

  router.get("/mcp-oauth/authorize", async (c) => {
    const secret = oauthSecret(c.env);
    if (!secret) return unavailable();
    const asked = await readRequest(secret, c.req.raw, singleValues(new URL(c.req.url).searchParams));
    if (typeof asked === "string") return refused(asked);
    const who = signedIn(c);
    if (!who) return signInFirst(c, "To connect an app, sign in to this app first.", signInPath, asked.given);
    const stepUp = await stepUpRefusal(c, who);
    if (stepUp) return signInFirst(c, stepUp, signInPath, asked.given);
    const spaces = await listWorkspacesOf(c.env.DB, who.userId);
    if (spaces.length === 0) return refused("You are not a member of an active workspace, so there is nothing to connect.", 403);
    const form = { id: randomToken(), madeAt: Date.now() };
    const seal = base64url(await mac(secret, "consent", formParts(who, form, asked.given)));
    return consentPage(who, asked, spaces, { ...form, seal }, new URL(c.req.url).pathname);
  });

  router.post("/mcp-oauth/authorize", async (c) => {
    const secret = oauthSecret(c.env);
    if (!secret) return unavailable();
    if (!fromOwnPage(c.req.raw)) return refused("This answer did not come from the app's own page.", 403);
    const who = signedIn(c);
    if (!who) return refused("You are signed out. Sign in, then start again in the client.", 403);
    const form = await readForm(c, 16_384);
    const asked = await readRequest(secret, c.req.raw, form);
    if (typeof asked === "string" || !form) return refused(typeof asked === "string" ? asked : "The form could not be read.");
    const sent: Form = { id: form.form ?? "", madeAt: Number(form.made) };
    if (!(await macMatches(secret, "consent", formParts(who, sent, asked.given), form.seal ?? "")))
      return refused("This page belongs to another sign-in. Start again in the client.", 403);
    if (form.decision !== "allow") return message("Not connected", "Nothing was connected. You can close this page.", 200);
    if (form.access !== "read" && !(form.access === "write" && asked.mayWrite)) return refused("Choose what the app may do.");
    const stepUp = await stepUpRefusal(c, who);
    if (stepUp) return signInFirst(c, stepUp, signInPath, asked.given);
    if (!(Date.now() - sent.madeAt < FORM_TTL_MS)) return refused("This page was open for too long. Start again in the client.");

    const db = c.env.DB;
    const workspaceId = form.workspace ?? "";
    const standing = workspaceId && workspaceId.length <= 200 ? await readStanding(db, who.userId, workspaceId) : null;
    if (!standing) return refused("Choose a workspace.");
    const judged = judgeStanding(standing);
    if (!judged.ok) return refused(judged.code === "NOT_A_MEMBER" ? "Choose one of your own workspaces." : `${judged.message}.`, 403);
    const scope: GrantScope = form.access === "write" ? "read write" : "read";
    let first: boolean;
    try {
      first = await firstAnswer(db, sent);
    } catch (error) {
      console.error("mcp-oauth: the connection was not made, because its form could not be marked as answered:", error);
      return refused("The connection was not made. Start again in the client.", 503);
    }
    if (!first)
      return message("Sent already", "This page was answered already, and one answer makes one connection. To connect again, start again in the client.", 409);
    const id = newGrantId();
    const code = await createGrant(
      db,
      secret,
      {
        id,
        workspaceId,
        userId: who.userId,
        sessionId: who.sessionId,
        clientId: asked.client.id,
        clientName: asked.client.name,
        redirectUri: asked.redirectUri,
        scope,
        role: judged.role,
        resource: resourceOf(c.req.raw),
        standing,
        challenge: asked.challenge,
      },
      Date.now(),
    );
    if (!code)
      return refused(
        "The connection was not made. Your account changed meanwhile, or you have reached the limit of 50 connected apps: then end one. Start again in the client.",
        409,
      );
    // Recorded once it is there, and before its code leaves: without the code nobody can use it, so none is used unrecorded.
    try {
      await options.audit.record(db, workspaceId, {
        actorId: who.userId,
        action: "mcp.app_connected",
        targetType: "mcp_connection",
        targetId: id,
        metadata: { grantId: id, userId: who.userId, client: asked.client.name, redirectHost: new URL(asked.redirectUri).host, scope },
      });
    } catch (error) {
      console.error("mcp-oauth: the connection was taken back, because it could not be recorded:", error);
      // Should this fail too, the row is over with its code, a minute from now.
      await endOwnGrant(db, who.userId, id).catch(() => null);
      // The record may be there all the same, with only its answer lost: then its end belongs beside it.
      await recordEnding(options.audit, db, { id, workspaceId, userId: who.userId, reason: "not_recorded" });
      return refused("The connection could not be recorded, so it was not made. Start again in the client.", 503);
    }
    return returnPage(asked, code, issuerOf(c.req.raw));
  });
}
