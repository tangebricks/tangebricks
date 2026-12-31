/**
 * The token of a "are you a person" check, sent when the page asks for an email. Your app needs it only when you set
 * TURNSTILE_SECRET_KEY. This page loads nothing from other sites, so it has no such check: to add it, allow the
 * widget's address in the content security policy of src/ejected-assets.ts, show the widget, and answer its token here.
 */
export async function captchaToken(_siteKey: string | null): Promise<string | undefined> {
  return undefined;
}
