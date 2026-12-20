/**
 * Story 4.27: the note .dev.vars.example carries when a brick of the app declares PX_EMAIL_PROVIDER, so the
 * choice between the outbox, Cloudflare Email Sending and ZeptoMail is in the file a developer copies, not only in docs.
 */
const EMAIL_DOC = "https://github.com/tangebricks/tangebricks/blob/main/docs/email.md";

export function emailProviderNote(secretNames: ReadonlySet<string>): string[] {
  if (!secretNames.has("PX_EMAIL_PROVIDER")) return [];
  return [
    "",
    "# Sign-in and password-reset email (PX_EMAIL_PROVIDER), see " + EMAIL_DOC + ":",
    "# - unset or outbox: mail is stored in the app's database and delivered to nobody (fine locally; /readyz warns).",
    "# - cloudflare: Cloudflare Email Sending. Set PX_EMAIL_FROM to an address on a domain onboarded to Email Sending",
    '#   and add the binding to wrangler.jsonc: "send_email": [{ "name": "EMAIL" }]. No PX_EMAIL_CREDENTIALS needed.',
    '# - zeptomail: ZeptoMail. Set PX_EMAIL_FROM, PX_EMAIL_CONFIG={"region":"com"} and PX_EMAIL_CREDENTIALS={"apiKey":"..."}.',
  ];
}
