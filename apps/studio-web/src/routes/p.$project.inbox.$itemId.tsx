import { createFileRoute } from "@tanstack/react-router";

// The selected Inbox item. The Inbox page (its parent route) renders it.
export const Route = createFileRoute("/p/$project/inbox/$itemId")({});
