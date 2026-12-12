import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
// Studio's fonts, self-hosted (AD-5): Vite bundles the woff2 files, so no font request leaves Studio's origin. Inter's
// opsz build carries the optical size axis Inter Display uses; the family names are the ones tokens.json names.
import "@fontsource-variable/inter/opsz.css";
import "@fontsource-variable/geist-mono";
import "./styles.css";
import { createStudioRouter } from "./router.tsx";

const router = createStudioRouter();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
}
