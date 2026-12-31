// The parts of a screen. Text always goes in as text, never as HTML, so a name with a <script> in it is only a name.

type Child = Node | string | undefined | false;
type Props = Record<string, string | boolean | undefined>;

/** An element: h("p", { class: "hint" }, "Hello"). */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props))
    if (value === true) element.setAttribute(name, "");
    else if (typeof value === "string") element.setAttribute(name, value);
  element.append(...children.filter((child) => child !== undefined && child !== false));
  return element;
}

export const text = (words: string): HTMLParagraphElement => h("p", {}, words);
/** A link to another screen. */
export const linkTo = (screen: string, label: string): HTMLAnchorElement => h("a", { href: `#/${screen}` }, label);

/** A date and time as this person's browser writes them. */
export function when(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Says something to everyone, screen readers included. It stays until the next screen or the next words. */
export function say(words: string): void {
  const place = document.getElementById("status");
  if (place) place.textContent = words;
}

/** A button that does one thing at a time. It keeps the focus while it works, and a second click does nothing. */
export function button(label: string, act: () => Promise<void> | void, kind: "main" | "plain" | "danger" = "plain"): HTMLButtonElement {
  const element = h("button", { type: "button", class: kind }, label);
  element.addEventListener("click", () => void once(element, act));
  return element;
}

async function once(element: HTMLButtonElement, act: () => Promise<void> | void): Promise<void> {
  if (element.getAttribute("aria-disabled") === "true") return;
  element.setAttribute("aria-disabled", "true");
  try {
    await act();
  } finally {
    element.removeAttribute("aria-disabled");
  }
}

export interface Field {
  name: string;
  label: string;
  type?: "text" | "email" | "password";
  hint?: string;
  value?: string;
  autocomplete?: string;
  /** Numbers on a phone's keyboard. */
  digits?: boolean;
  optional?: boolean;
  minLength?: number;
  maxLength?: number;
}

let forms = 0;

/**
 * A form. `submit` gets what was typed and answers what went wrong, or nothing when it worked. What went wrong is shown
 * above the button and read out, and what was typed stays (passwords and codes are cleared).
 */
export function form(
  fields: readonly Field[],
  label: string,
  submit: (typed: Record<string, string>) => Promise<string | undefined | void>,
  kind: "main" | "danger" = "main",
): HTMLFormElement {
  const id = `form${++forms}`;
  const problem = h("p", { class: "problem", role: "alert", id: `${id}-problem` });
  const send = h("button", { type: "submit", class: kind }, label);
  const inputs = fields.map((field) => {
    const input = h("input", {
      id: `${id}-${field.name}`,
      name: field.name,
      type: field.type ?? "text",
      value: field.value,
      autocomplete: field.autocomplete ?? "off",
      inputmode: field.digits ? "numeric" : undefined,
      required: !field.optional,
      minlength: field.minLength?.toString(),
      maxlength: (field.maxLength ?? 255).toString(),
      "aria-describedby": `${field.hint ? `${id}-${field.name}-hint ` : ""}${id}-problem`,
    });
    if (field.type === "email" || field.type === "password" || field.autocomplete === "one-time-code") {
      input.setAttribute("autocapitalize", "none");
      input.setAttribute("spellcheck", "false");
    }
    return { field, input };
  });
  const element = h(
    "form",
    {},
    ...inputs.map(({ field, input }) =>
      h(
        "div",
        { class: "field" },
        h("label", { for: input.id }, field.label, field.optional && " (optional)"),
        input,
        field.hint !== undefined && h("p", { class: "hint", id: `${id}-${field.name}-hint` }, field.hint),
      ),
    ),
    problem,
    send,
  );
  element.addEventListener("submit", (event) => {
    event.preventDefault();
    void once(send, async () => {
      problem.textContent = "";
      say("");
      const typed = Object.fromEntries(inputs.map(({ field, input }) => [field.name, field.type === "password" ? input.value : input.value.trim()]));
      const wrong = await submit(typed);
      const secrets = inputs.filter(({ field }) => field.type === "password" || field.autocomplete === "one-time-code");
      for (const { input } of secrets) input.value = "";
      if (wrong && element.isConnected) {
        problem.textContent = wrong;
        (secrets[0] ?? inputs[0])?.input.focus();
      }
    });
  });
  return element;
}
