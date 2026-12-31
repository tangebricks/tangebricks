// The account screens: one page at /account/, one screen per `#/name`. This folder is yours to change.
//
//   settings.ts   the app's name, and where people go after they sign in
//   groups.ts     which screens there are
//   frame/        what every screen uses: the current screen, the session, forms, words for what went wrong
//
// The colours are in public/account/styles.css. `npm run account` builds this folder into public/account/js/;
// `npm run dev` and `npm run deploy` do that by themselves.
import { start } from "./frame/app.ts";
import { groups } from "./groups.ts";

start(groups);
