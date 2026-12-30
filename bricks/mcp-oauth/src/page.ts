import { randomToken } from "./crypto.ts";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Markup made by `html`; anything else put into a page is escaped. */
export class Markup {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

export function html(strings: TemplateStringsArray, ...values: Array<string | number | Markup | Markup[]>): Markup {
  const one = (v: string | number | Markup): string => (v instanceof Markup ? v.text : String(v).replace(/[&<>"']/g, (ch) => ENTITIES[ch]!));
  return new Markup(strings.reduce((out, part, i) => out + part + (i < values.length ? [values[i]!].flat().map(one).join("") : ""), ""));
}

const STYLE = `:root{color-scheme:light dark;background:Canvas;color:CanvasText}body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem}
h1{font-size:1.4rem}dt{font-weight:600;margin-top:.8rem}dd{margin:0;overflow-wrap:anywhere}fieldset{margin:1rem 0;border:1px solid;border-radius:.4rem}
label{display:block;padding:.25rem 0}button{font:inherit;padding:.55rem 1.1rem;margin:.5rem .5rem 0 0;border:1px solid;border-radius:.4rem;cursor:pointer}
.note{border-left:.25rem solid;padding-left:.8rem}li{margin:1rem 0;list-style:none}ul{padding:0}
.later{animation:later 0s 5s both}@keyframes later{from{visibility:hidden}to{visibility:visible}}`;

/**
 * A page without a script, that no other site can frame, nothing outside can be loaded into and no other origin can read
 * (`cross-origin-resource-policy` also keeps the app's CORS headers off it). The referrer stays within the app (with
 * `no-referrer` a browser would send `Origin: null` with the form, which is refused).
 *
 * `leaveTo` makes it a page that goes on to that address by itself and sends no referrer there. It stands in for a redirect as
 * the answer to a form: a browser applies form-action to every hop after a form, so with a redirect a client whose callback
 * sends the person on to a third address would be blocked.
 */
export function page(title: string, body: Markup, status = 200, leaveTo?: string): Response {
  const nonce = randomToken();
  return new Response(
    html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          ${leaveTo ? html`<meta http-equiv="refresh" content="0;url=${leaveTo}" />` : ""}
          <title>${title}</title>
          <style nonce="${nonce}">
            ${new Markup(STYLE)}
          </style>
        </head>
        <body>
          <main>
            <h1>${title}</h1>
            ${body}
          </main>
        </body>
      </html>`.text,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "referrer-policy": leaveTo ? "no-referrer" : "same-origin",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-resource-policy": "same-origin",
        "cache-control": "no-store",
      },
    },
  );
}

export const message = (title: string, text: string, status: number) => page(title, html`<p>${text}</p>`, status);
