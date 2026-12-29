// The reference app's landing page: talks only to its own origin. Sign-up and sign-in go to core-auth
// (/api/auth/*), which sets an HttpOnly session cookie. Story 6.17: the page asks core-auth which methods are on
// (GET /api/auth/methods): an emailed code always (sign-up and sign-in), GitHub, Google, Microsoft and Apple when configured, and the password
// forms only on the "paid" auth profile; story 6.18: passkeys when the browser supports WebAuthn. Every later call sends that cookie (same origin) and
// core-auth's guard reads it. core-auth also returns the session token in the JSON body (for bearer clients): this
// page drops it as soon as the answer is parsed and never keeps or stores it; the cookie is all it relies on.
const $ = (id) => document.getElementById(id);
const status = (text) => {
  $("status").textContent = text;
};

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  // Never keep the bearer token core-auth puts in the body: the HttpOnly cookie carries the session.
  if (data && typeof data === "object") delete data.token;
  if (data && data.code === "TWO_FACTOR_REQUIRED" && data.twoFactor) challenge = data.twoFactor.challenge;
  return { ok: res.ok, status: res.status, data };
}

const fields = (form) => Object.fromEntries(new FormData(form).entries());

// Emailed links land here with the token in the fragment (/#reset-token=... or /#magic-token=...), which the browser
// never sends to the server. The page takes it out of the address bar at once and keeps it only in memory: a reset
// token until the new password is set, a sign-in token until the user confirms (opening a link never signs in alone).
const landing = new URLSearchParams(window.location.hash.slice(1));
let resetToken = landing.get("reset-token");
let magicToken = landing.get("magic-token");
// Story 14.8: the waiting second step of a sign-in, for a user with two-factor on: from a sign-in's answer, or from the
// fragment (/#two-factor=...) after GitHub, Google, Microsoft or Apple.
let challenge = landing.get("two-factor");
if (resetToken || magicToken || challenge) window.history.replaceState(null, "", window.location.pathname);
// Story 14.9: a provider sign-in that was refused comes back as /?error=<code>. The page says one thing for every refusal
// of an address: the code could tell whether it has an account here. A user with two-factor on is told how to link instead.
const refusal = new URLSearchParams(window.location.search).get("error");
if (refusal) {
  window.history.replaceState(null, "", window.location.pathname + window.location.hash);
  status(
    ["access_denied", "user_cancelled_authorize"].includes(refusal)
      ? "The sign-in was cancelled."
      : refusal === "link_while_signed_in"
        ? "This provider is not linked to your account yet. Sign in another way first, then link it from your account."
        : "That sign-in did not work here. The provider may not have confirmed your email address. Sign in another way, for example with an emailed code.",
  );
}
const reason = (res) => (res.data && (res.data.message || (res.data.error && (res.data.error.message || res.data.error)))) || `HTTP ${res.status}`;

async function showWorkspaces() {
  const res = await api("GET", "/api/workspaces");
  const list = $("workspaces");
  list.replaceChildren();
  for (const ws of (res.ok && res.data && res.data.workspaces) || []) {
    const item = document.createElement("li");
    item.textContent = `${ws.name} (${ws.role})`;
    list.append(item);
  }
}

// Story 6.17: what core-auth offers on this app. Until it answers, only the email code form shows.
// This page loads no third-party script (its CSP allows its own origin only), so it renders no Turnstile widget: an app
// that turns Turnstile on (TURNSTILE_SECRET_KEY) adds the widget and sends its token as the x-captcha-response header.
let methods = { passwords: false, emailOtp: true, magicLink: true, passkeys: false, social: [] };
// Story 6.18: passkeys only where the browser has WebAuthn (progressive enhancement: without it the page is as before).
const webauthn = typeof window.PublicKeyCredential === "function" && Boolean(navigator.credentials) && typeof navigator.credentials.create === "function";
const passkeysOn = () => Boolean(methods.passkeys) && webauthn;
let codeEmail = null;
const PROVIDER_NAMES = { github: "GitHub", google: "Google", microsoft: "Microsoft", apple: "Apple" };

async function loadMethods() {
  const res = await api("GET", "/api/auth/methods");
  if (res.ok && res.data) methods = res.data;
  $("password-forms").hidden = !methods.passwords;
  $("email-code").hidden = !methods.emailOtp;
  $("magic-link").hidden = !methods.magicLink;
  const buttons = $("social-buttons");
  buttons.replaceChildren();
  for (const provider of methods.social || []) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = PROVIDER_NAMES[provider] || provider;
    button.addEventListener("click", async () => {
      const started = await api("POST", "/api/auth/sign-in/social", { provider, callbackURL: "/", errorCallbackURL: "/" });
      if (started.ok && started.data && started.data.url) window.location.assign(started.data.url);
      else status(`Could not start the sign-in: ${reason(started)}`);
    });
    buttons.append(button);
  }
  $("social").hidden = (methods.social || []).length === 0;
  $("passkey-sign-in").hidden = !passkeysOn();
}

async function refresh() {
  $("reset-password").hidden = !resetToken;
  $("magic-confirm").hidden = Boolean(resetToken) || !magicToken;
  $("two-factor").hidden = Boolean(resetToken || magicToken) || !challenge;
  if (resetToken || magicToken || challenge) {
    $("signed-out").hidden = true;
    $("signed-in").hidden = true;
    return;
  }
  const me = await api("GET", "/api/auth/me");
  const signedIn = me.ok && me.data && me.data.user;
  $("signed-out").hidden = Boolean(signedIn);
  $("signed-in").hidden = !signedIn;
  if (signedIn) {
    $("who").textContent = me.data.user.email || me.data.user.displayName || me.data.user.id;
    await showWorkspaces();
    await showPasskeys();
  }
}

/** Story 14.8: when a sign-in asks for a second step, shows it. */
async function secondStep() {
  if (!challenge) return false;
  codeEmail = null;
  $("email-code-verify").reset();
  $("email-code-verify").hidden = true;
  $("email-code").hidden = false;
  status("One more step: enter your code.");
  await refresh();
  return true;
}

// Story 6.17: sign-up and sign-in by emailed code. The answer is the same for a new and a known email.
$("email-code").addEventListener("submit", async (event) => {
  event.preventDefault();
  const { email } = fields(event.target);
  const res = await api("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  if (!res.ok) {
    status(`Could not send a code: ${reason(res)}`);
    return;
  }
  codeEmail = email;
  $("code-email").textContent = email;
  $("email-code").hidden = true;
  $("email-code-verify").hidden = false;
  status("Check your email for the code.");
});

$("email-code-verify").addEventListener("submit", async (event) => {
  event.preventDefault();
  const { otp, name } = fields(event.target);
  const res = await api("POST", "/api/auth/sign-in/email-otp", { email: codeEmail, otp, ...(name ? { name } : {}) });
  // Story 6.18: after a code sign-in the page offers a passkey (the signed-in panel's "Add a passkey").
  if (await secondStep()) return;
  status(res.ok ? (passkeysOn() ? "Signed in. Add a passkey below to sign in faster next time." : "Signed in.") : `That code did not work: ${reason(res)}`);
  if (res.ok) {
    event.target.reset();
    codeEmail = null;
    $("email-code-verify").hidden = true;
    $("email-code").hidden = false;
    await refresh();
  }
});

$("code-back").addEventListener("click", () => {
  codeEmail = null;
  $("email-code-verify").hidden = true;
  $("email-code").hidden = false;
  status("");
});

$("sign-up").addEventListener("submit", async (event) => {
  event.preventDefault();
  const res = await api("POST", "/api/auth/sign-up/email", fields(event.target));
  status(res.ok ? "Account created." : `Sign-up failed: ${reason(res)}`);
  if (res.ok) await refresh();
});

$("sign-in").addEventListener("submit", async (event) => {
  event.preventDefault();
  const res = await api("POST", "/api/auth/sign-in/email", fields(event.target));
  if (await secondStep()) return;
  status(res.ok ? "Signed in." : `Sign-in failed: ${reason(res)}`);
  if (res.ok) await refresh();
});

// The answer is the same whether or not the email has an account, so the page says the same thing either way.
$("forgot-password").addEventListener("submit", async (event) => {
  event.preventDefault();
  const res = await api("POST", "/api/auth/request-password-reset", { ...fields(event.target), redirectTo: "/" });
  status(res.ok ? "If that email has an account, a reset link is on its way." : `Could not ask for a reset link: ${reason(res)}`);
});

$("magic-link").addEventListener("submit", async (event) => {
  event.preventDefault();
  const res = await api("POST", "/api/auth/sign-in/magic-link", { ...fields(event.target), callbackURL: "/" });
  status(res.ok ? "If that email has an account, a sign-in link is on its way." : `Could not ask for a sign-in link: ${reason(res)}`);
});

$("new-password").addEventListener("submit", async (event) => {
  event.preventDefault();
  const res = await api("POST", "/api/auth/reset-password", { ...fields(event.target), token: resetToken });
  resetToken = null;
  event.target.reset();
  status(res.ok ? "Password changed. Sign in with the new one." : "That reset link has expired or was already used. Ask for a new one.");
  await refresh();
});

// A sign-in link signs in only when the user confirms here, from this page (the server refuses a cross-site attempt).
$("magic-confirm-button").addEventListener("click", async () => {
  const res = await api("POST", "/api/auth/magic-link/confirm", { token: magicToken });
  magicToken = null;
  if (await secondStep()) return;
  status(res.ok ? "Signed in." : "That sign-in link has expired or was already used. Ask for a new one.");
  await refresh();
});

$("magic-cancel-button").addEventListener("click", async () => {
  magicToken = null;
  status("");
  await refresh();
});

// Story 14.8: the second step, whichever way the sign-in started. A wrong code can be retried until the step expires.
$("two-factor-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const res = await api("POST", "/api/auth/two-factor/verify", { ...fields(event.target), challenge });
  event.target.reset();
  if (res.ok || res.status === 401) challenge = null;
  status(res.ok ? "Signed in." : `That code did not work: ${reason(res)}`);
  if (!challenge) await refresh();
});

$("two-factor-cancel").addEventListener("click", async () => {
  challenge = null;
  status("");
  await refresh();
});

// Story 6.18: passkeys. The server's options are JSON with base64url fields; WebAuthn wants bytes, and the answer goes
// back as JSON with base64url fields again. A passkey is added only while signed in (from a fresh session); signing in
// with one needs no email typed (a discoverable credential).
const fromB64url = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4)), (c) => c.charCodeAt(0));
const toB64url = (buffer) => {
  let binary = "";
  for (const b of new Uint8Array(buffer)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const credentialIds = (list) => (list || []).map((c) => ({ ...c, id: fromB64url(c.id) }));

async function showPasskeys() {
  $("passkeys").hidden = !passkeysOn();
  if (!passkeysOn()) return;
  const res = await api("GET", "/api/auth/passkey/list-user-passkeys");
  const list = $("passkey-list");
  list.replaceChildren();
  for (const key of (res.ok && Array.isArray(res.data) && res.data) || []) {
    const item = document.createElement("li");
    item.textContent = `${key.name || "Passkey"} (added ${String(key.createdAt || "").slice(0, 10)}) `;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      const removed = await api("POST", "/api/auth/passkey/delete-passkey", { id: key.id });
      status(removed.ok ? "Passkey removed." : `Could not remove the passkey: ${reason(removed)}`);
      await showPasskeys();
    });
    item.append(remove);
    list.append(item);
  }
}

$("add-passkey").addEventListener("click", async () => {
  // Story 14.8: with two-factor on, adding a passkey needs a code, since a passkey signs in without one.
  const twoFactor = await api("GET", "/api/auth/two-factor");
  let twoFactorCode;
  if (twoFactor.ok && twoFactor.data.enabled) {
    twoFactorCode = (window.prompt("Enter a code from your authenticator app to add a passkey.") || "").trim();
    if (!twoFactorCode) return;
  }
  const options = await api("GET", "/api/auth/passkey/generate-register-options");
  if (!options.ok || !options.data) {
    status(`Could not start adding a passkey: ${reason(options)}`);
    return;
  }
  let credential;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        ...options.data,
        challenge: fromB64url(options.data.challenge),
        user: { ...options.data.user, id: fromB64url(options.data.user.id) },
        excludeCredentials: credentialIds(options.data.excludeCredentials),
      },
    });
  } catch {
    status("No passkey was added.");
    return;
  }
  const r = credential.response;
  const res = await api("POST", "/api/auth/passkey/verify-registration", {
    response: {
      id: credential.id,
      rawId: toB64url(credential.rawId),
      type: credential.type,
      response: {
        clientDataJSON: toB64url(r.clientDataJSON),
        attestationObject: toB64url(r.attestationObject),
        transports: typeof r.getTransports === "function" ? r.getTransports() : [],
      },
      clientExtensionResults: credential.getClientExtensionResults(),
      authenticatorAttachment: credential.authenticatorAttachment || undefined,
    },
    twoFactorCode,
  });
  status(res.ok ? "Passkey added. Next time, sign in with it." : `Could not add the passkey: ${reason(res)}`);
  await showPasskeys();
});

$("passkey-sign-in-button").addEventListener("click", async () => {
  const options = await api("GET", "/api/auth/passkey/generate-authenticate-options");
  if (!options.ok || !options.data) {
    status(`Could not start a passkey sign-in: ${reason(options)}`);
    return;
  }
  let credential;
  try {
    credential = await navigator.credentials.get({
      publicKey: { ...options.data, challenge: fromB64url(options.data.challenge), allowCredentials: credentialIds(options.data.allowCredentials) },
    });
  } catch {
    status("The passkey sign-in was cancelled.");
    return;
  }
  const r = credential.response;
  const res = await api("POST", "/api/auth/passkey/verify-authentication", {
    response: {
      id: credential.id,
      rawId: toB64url(credential.rawId),
      type: credential.type,
      response: {
        clientDataJSON: toB64url(r.clientDataJSON),
        authenticatorData: toB64url(r.authenticatorData),
        signature: toB64url(r.signature),
        ...(r.userHandle ? { userHandle: toB64url(r.userHandle) } : {}),
      },
      clientExtensionResults: credential.getClientExtensionResults(),
      authenticatorAttachment: credential.authenticatorAttachment || undefined,
    },
  });
  status(res.ok ? "Signed in with your passkey." : "That passkey did not sign you in. Use an emailed code instead.");
  if (res.ok) await refresh();
});

$("create-workspace").addEventListener("submit", async (event) => {
  event.preventDefault();
  const res = await api("POST", "/api/workspaces", fields(event.target));
  status(res.ok ? `Workspace "${res.data.workspace.name}" created.` : `Could not create the workspace: ${reason(res)}`);
  if (res.ok) {
    event.target.reset();
    await showWorkspaces();
  }
});

$("sign-out").addEventListener("click", async () => {
  await api("POST", "/api/auth/sign-out", {});
  status("Signed out.");
  await refresh();
});

loadMethods()
  .catch(() => undefined)
  .then(refresh)
  .catch(() => status("Could not reach the API."));
