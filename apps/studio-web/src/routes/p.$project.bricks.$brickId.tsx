import { createFileRoute } from "@tanstack/react-router";

// The selected brick. The bricks page (its parent route) renders it.
export const Route = createFileRoute("/p/$project/bricks/$brickId")({});
