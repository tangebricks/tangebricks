import { createFileRoute } from "@tanstack/react-router";
import { NotFoundPage } from "../pages/not-found/index.tsx";

// Every path without a route of its own (AD-1): the not-found page, never another page.
export const Route = createFileRoute("/$")({
  component: () => <NotFoundPage />,
});
