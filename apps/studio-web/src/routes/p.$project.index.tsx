import { createFileRoute, redirect } from "@tanstack/react-router";

// `/p/$project` on its own opens the project's Overview.
export const Route = createFileRoute("/p/$project/")({
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/p/$project/overview", params, replace: true });
  },
});
