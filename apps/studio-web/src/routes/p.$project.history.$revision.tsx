import { createFileRoute, redirect } from "@tanstack/react-router";

// The selected revision. The history page (its parent route) renders it. A revision written with leading zeros
// (`/history/007`) is the same revision: the URL is corrected to its plain number, as `?compare=` is.
export const Route = createFileRoute("/p/$project/history/$revision")({
  beforeLoad: ({ params, search }) => {
    const { revision } = params;
    if (!/^\d{1,9}$/.test(revision)) return;
    const plain = String(Number(revision));
    if (plain === revision) return;
    throw redirect({ to: "/p/$project/history/$revision", params: { project: params.project, revision: plain }, search, replace: true });
  },
});
