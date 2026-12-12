import { createFileRoute } from "@tanstack/react-router";

// The selected data table. The data page (its parent route) renders it.
export const Route = createFileRoute("/p/$project/data/$table")({});
