// The one Vite env flag studio-web reads. Declared here because pnpm does not expose vite's client types to tsc.
interface ImportMetaEnv {
  readonly DEV: boolean;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

// Stylesheets main.tsx imports for their effect; Vite bundles them. TypeScript 7 wants a declaration for such an import.
// `__esModule` with no default export keeps `import styles from "./x.css"` an error, as it was without this declaration.
declare module "*.css" {
  export const __esModule: true;
}
