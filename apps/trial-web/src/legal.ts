// Our terms for trials and the full privacy notice, and the two static pages the build makes of them (terms.html and
// privacy.html, which need no script). The privacy notice repeats the list on the start page, so both say the same.
//
// Every sentence states what apps/trial-api and this page really do; test/privacy-notice.node.test.ts checks the facts.
import { AFTER_CLAIM, PRIVACY, PRIVACY_APP, PRIVACY_INTRO } from "./copy.ts";

/**
 * Recorded with each acceptance. The backend's TRIAL_TERMS_VERSION must be the same. Change the terms only together with
 * both, and add the new text's hash to test/legal.node.test.ts.
 */
export const TERMS_VERSION = "2027-01-01";

/** When the privacy notice last changed. Shown in it, and held to its words by the same test. */
export const NOTICE_DATE = "2027-01-01";

/** Who runs the page. Given to the build, never written in the repository. */
export interface Operator {
  name: string;
  /** An email address or an https address. */
  contact: string;
  country: string;
}

/** A heading and its paragraphs. `[words](address)` in a paragraph is a link; nothing else is special. */
export type Section = [heading: string, ...paragraphs: string[]];

export const contactLink = (contact: string): string => (contact.startsWith("https://") ? contact : `mailto:${contact}`);

export const TERMS: Section[] = [
  [
    "What you get",
    "We set up a small example app in a temporary Cloudflare account. It is free. You can use it for up to 60 minutes. Then Cloudflare deletes it, unless you claim it.",
  ],
  [
    "No guarantee",
    "This is a test. It can fail, be slow or be switched off at any time. Do not put anything in the app that you cannot lose, and no real personal data except the email address you sign in with. We limit how many trials can start.",
  ],
  [
    "Cloudflare's rules",
    "The temporary account comes from Cloudflare. Before we make it, you must accept Cloudflare's [terms of service](https://www.cloudflare.com/terms/) and [privacy policy](https://www.cloudflare.com/privacypolicy/). They apply to the app too.",
  ],
  [
    "What you may not do",
    "Do not use the app to break the law, trick people, send spam, spread malware or attack systems. Do not start trials with a script, and do not try to get around the limits. If people do, we can switch the trials off.",
  ],
  ["The claim link", "Whoever has it can take the app. Keep it to yourself."],
  [
    "If you claim the app",
    "It is then in your own Cloudflare account. You are responsible for it and for any costs, under your agreement with Cloudflare. We cannot reach that account, change the app or delete it for you. Until you confirm the claim on this page, or the trial's hour ends, our server can still read the app's sign-in codes.",
    `We made two secret keys during the setup, so replace them after you claim. [This guide](${AFTER_CLAIM}) says how.`,
  ],
  ["Your content", "What you type into the app is yours."],
  [
    "How you accept",
    "You accept these terms with the same box as Cloudflare's documents. We record this version with your acceptance. The [privacy notice](/privacy) says for how long.",
  ],
];

/** The privacy notice, after the line that says who is responsible. */
export const privacySections = (contact: string): Section[] => [
  ...PRIVACY.map(([what, text]): Section => [what, text]),
  [
    "What you type into the app",
    `${PRIVACY_APP} If you use the app's AI feature, Cloudflare runs it. Please do not enter real personal data, except the email address you sign in with.`,
    "If you claim the app, it is in your own Cloudflare account. From then on your agreement with Cloudflare applies, and you are responsible for the data in it.",
  ],
  [
    "Who else gets data",
    "Cloudflare hosts this page and its server, runs the bot check and gives you the temporary account. See its [privacy policy](https://www.cloudflare.com/privacypolicy/) and its [notice for the bot check](https://www.cloudflare.com/turnstile-privacy-policy/). We give your data to nobody else. It can be handled outside your country.",
  ],
  [
    "Your questions and requests",
    `Depending on where you live, you can ask for a copy of your data or its deletion, or object to its use. Write to [${contact}](${contactLink(contact)}) with the time of your trial. We do not know who you are, so we may not be able to find your entries.`,
  ],
];

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const paragraph = (text: string): string =>
  `<p>${text
    .split(/(\[[^\]]+\]\([^)\s]+\))/)
    .map((part) => {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
      return link ? `<a href="${escape(link[2]!)}" rel="noreferrer">${escape(link[1]!)}</a>` : escape(part);
    })
    .join("")}</p>`;

/** The body of one of the two pages. */
export function legalHtml(page: "terms" | "privacy", { name, contact, country }: Operator): string {
  const [title, who, sections] =
    page === "terms"
      ? [
          "Terms for the Try page",
          [`Version ${TERMS_VERSION}.`, `${name}, ${country} (“we”) offers this page. Contact: [${contact}](${contactLink(contact)}).`],
          TERMS,
        ]
      : [
          "Privacy notice for the Try page",
          [
            `Last changed: ${NOTICE_DATE}.`,
            `${name}, ${country}, runs this page. Questions about your data: [${contact}](${contactLink(contact)}).`,
            `This page makes a small app for you in a temporary Cloudflare account. You need no account with us. ${PRIVACY_INTRO}`,
          ],
          privacySections(contact),
        ];
  const other = page === "terms" ? "Read also the [privacy notice](/privacy)." : "Read also the [terms](/terms).";
  const back = "If you have a trial running, it is in the tab you came from.";
  return [
    `<h1>${escape(title)}</h1>`,
    ...who.map(paragraph),
    ...sections.map(([heading, ...paragraphs]) => `<h2>${escape(heading)}</h2>${paragraphs.map(paragraph).join("")}`),
    paragraph(`${other} ${back}`),
  ].join("\n");
}
