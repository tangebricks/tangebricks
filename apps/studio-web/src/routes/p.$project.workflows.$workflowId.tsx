import { createFileRoute } from "@tanstack/react-router";

// The selected workflow (and, with `?step=`, its step). The workflows page (its parent route) renders it.
export const Route = createFileRoute("/p/$project/workflows/$workflowId")({});
