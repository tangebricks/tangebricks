import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { z } from "zod";
import { NotFoundPage } from "../pages/not-found/index.tsx";

// `/_gallery` (AD-5): the dev-only design gallery. `[_]` escapes the underscore, which would otherwise make a pathless
// layout. In a production build `import.meta.env.DEV` is false, so the lazy import is dropped with the gallery code and
// the path shows what every unknown path shows: the not-found page.
export const Route = createFileRoute("/_gallery")({
  validateSearch: z.object({}),
  component: import.meta.env.DEV ? lazyRouteComponent(() => import("../pages/gallery/index.tsx"), "Gallery") : () => <NotFoundPage />,
});
