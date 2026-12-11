// Story 8.9, story 13.7 (audit P2-7): the empty project's template picker, in plain words.

export const TEMPLATE_COPY = {
  title: "What are you building?",
  description: "Start from a template. It adds the bricks, data tables and workflows that kind of app needs, as one change you can undo.",
  heading: "Starter templates",
  /** The line over a card's brick names: what else the template adds ("1 data table and 2 workflows"), then the bricks. */
  includes: (extras: string) => (extras ? `Adds ${extras}, and turns on these bricks:` : "Turns on these bricks:"),
  bricksLabel: (name: string) => `Bricks in ${name}`,
  adding: (name: string) => `Studio is adding ${name}.`,
  cantAdd: "Studio can't add this template yet.",
  added: (name: string) => `Added ${name}`,
  addedBody: "Your app now has its bricks, data tables and workflows.",
};
